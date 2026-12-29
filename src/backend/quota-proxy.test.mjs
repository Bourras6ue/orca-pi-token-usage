import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  QuotaProxyConfigError, QUOTA_PROXY_FILE, quotaProxyDirectory, quotaProxyEnvironment, quotaProxyPath, readQuotaProxyEnv,
} from './quota-proxy.mjs'
import { withFixture, withTestEnv } from './test-fixture.mjs'

const PROXY = { HTTPS_PROXY: 'http://127.0.0.1:3128', NO_PROXY: 'localhost,*.local' }
const HTTP_PROXY_AND_HTTPS = { HTTP_PROXY: 'http://127.0.0.1:3128', HTTPS_PROXY: 'http://127.0.0.1:3128' }

async function device(files, use) {
  return withFixture(files, async (directory) => use(directory))
}

test('reports no device proxy when the file is absent', async () => {
  await device({}, async (directory) => {
    assert.equal(await readQuotaProxyEnv(directory), null)
    assert.equal(await readQuotaProxyEnv(join(directory, 'missing-agent-directory')), null)
  })
})

test('returns the explicit device proxy under the documented names only', async () => {
  await device({ [QUOTA_PROXY_FILE]: JSON.stringify(PROXY) }, async (directory) => {
    const env = await readQuotaProxyEnv(directory)
    assert.deepEqual(env, { HTTPS_PROXY: 'http://127.0.0.1:3128/', NO_PROXY: 'localhost,*.local' })
  })
})

test('accepts a SOCKS endpoint for ALL_PROXY beside an http(s) HTTPS_PROXY', async () => {
  const config = { HTTPS_PROXY: 'http://127.0.0.1:3128', ALL_PROXY: 'socks5://127.0.0.1:1080' }
  await device({ [QUOTA_PROXY_FILE]: JSON.stringify(config) }, async (directory) => {
    assert.deepEqual(await readQuotaProxyEnv(directory), {
      HTTPS_PROXY: 'http://127.0.0.1:3128/', ALL_PROXY: 'socks5://127.0.0.1:1080',
    })
  })
})

test('requires an http(s) HTTPS_PROXY so an https quota read cannot go out directly', async () => {
  const cases = [
    // Node cannot route an https request through these, so neither may stand in for HTTPS_PROXY.
    [JSON.stringify({ HTTP_PROXY: 'http://127.0.0.1:3128' }), 'HTTPS_PROXY'],
    [JSON.stringify({ ALL_PROXY: 'socks5://127.0.0.1:1080' }), 'HTTPS_PROXY'],
    [JSON.stringify({ HTTPS_PROXY: 'socks5://127.0.0.1:1080' }), 'HTTPS_PROXY'],
    [JSON.stringify({ HTTPS_PROXY: 'socks5h://127.0.0.1:1080' }), 'HTTPS_PROXY'],
    [JSON.stringify({ HTTP_PROXY: 'socks5://127.0.0.1:1080' }), 'HTTP_PROXY'],
    [JSON.stringify({ HTTPS_PROXY: 'http://127.0.0.1:3128', HTTP_PROXY: 'socks5://127.0.0.1:1080' }), 'HTTP_PROXY'],
  ]
  for (const [content, field] of cases) {
    await device({ [QUOTA_PROXY_FILE]: content }, async (directory) => {
      await assert.rejects(readQuotaProxyEnv(directory), (error) => {
        assert.ok(error instanceof QuotaProxyConfigError, `${content} must be a configuration error`)
        assert.match(error.message, new RegExp(`: ${field}$`, 'u'))
        return true
      })
    })
  }
  await device({ [QUOTA_PROXY_FILE]: JSON.stringify(HTTP_PROXY_AND_HTTPS) }, async (directory) => {
    assert.deepEqual(await readQuotaProxyEnv(directory), {
      HTTP_PROXY: 'http://127.0.0.1:3128/', HTTPS_PROXY: 'http://127.0.0.1:3128/',
    })
  })
})

test('fails visibly on a file that cannot be used, without echoing its values', async () => {
  const cases = [
    ['not json', 'json'],
    ['[]', 'json'],
    [JSON.stringify({ HTTPS_PROXY: 'http://user:secret@127.0.0.1:3128', http_proxy: 'http://127.0.0.1:3128' }), 'keys'],
    [JSON.stringify({ HTTPS_PROXY: 'not a url' }), 'HTTPS_PROXY'],
    [JSON.stringify({ HTTPS_PROXY: 'ftp://127.0.0.1:3128' }), 'HTTPS_PROXY'],
    [JSON.stringify({ HTTPS_PROXY: 'http://127.0.0.1:3128/ignored/path' }), 'HTTPS_PROXY'],
    [JSON.stringify({ HTTPS_PROXY: '' }), 'HTTPS_PROXY'],
    [JSON.stringify({ NO_PROXY: 'localhost' }), 'HTTPS_PROXY'],
    [JSON.stringify({ NO_PROXY: 'http://127.0.0.1:3128' }), 'NO_PROXY'],
    [JSON.stringify({ NO_PROXY: '' }), 'NO_PROXY'],
    [JSON.stringify({ HTTPS_PROXY: 'http://127.0.0.1:3128', EXTRA: 'x' }), 'keys'],
    ['x'.repeat(9 * 1024), 'file'],
  ]
  for (const [content, field] of cases) {
    await device({ [QUOTA_PROXY_FILE]: content }, async (directory) => {
      await assert.rejects(readQuotaProxyEnv(directory), (error) => {
        assert.ok(error instanceof QuotaProxyConfigError, `${content} must be a configuration error`)
        assert.match(error.message, new RegExp(`: ${field}$`, 'u'))
        for (const leaked of ['secret', 'not a url', 'ftp://', '/ignored/path', 'EXTRA', 'x'.repeat(40)]) {
          assert.ok(!error.message.includes(leaked), `the error must not carry ${leaked}`)
        }
        return true
      })
    })
  }
})

test('treats a device path that is not a directory as a broken configuration', async () => {
  await device({ 'not-a-dir': 'x' }, async (directory) => {
    await assert.rejects(readQuotaProxyEnv(join(directory, 'not-a-dir')), QuotaProxyConfigError)
  })
})

test('resolves the device directory from PI_CODING_AGENT_DIR, else the Pi default', async () => {
  await withFixture({}, async (directory) => withTestEnv('PI_CODING_AGENT_DIR', directory, async () => {
    assert.equal(quotaProxyDirectory(), directory)
    assert.equal(quotaProxyPath(), join(directory, QUOTA_PROXY_FILE))
  }))
  await withTestEnv('PI_CODING_AGENT_DIR', '  ', async () => {
    assert.match(quotaProxyDirectory(), /[/\\]\.pi[/\\]agent$/u)
  })
})

test('applies the explicit proxy under both cases and drops every inherited route variable', () => {
  const inherited = {
    PATH: '/usr/bin',
    HTTPS_PROXY: 'http://inherited.invalid:1',
    https_proxy: 'http://inherited.invalid:1',
    ALL_PROXY: 'socks5://inherited.invalid:2',
    NO_PROXY: 'inherited.invalid',
    // The Antigravity companion reads this one instead of HTTPS_PROXY; the file decides the route.
    ANTIGRAVITY_PROXY: 'http://inherited.invalid:3',
    NODE_EXTRA_CA_CERTS: '/fixture/ca.pem',
  }
  const env = quotaProxyEnvironment(inherited, { HTTPS_PROXY: 'http://127.0.0.1:3128', NO_PROXY: 'localhost' })
  assert.deepEqual(env, {
    PATH: '/usr/bin',
    NODE_EXTRA_CA_CERTS: '/fixture/ca.pem',
    HTTPS_PROXY: 'http://127.0.0.1:3128',
    https_proxy: 'http://127.0.0.1:3128',
    NO_PROXY: 'localhost',
    no_proxy: 'localhost',
  })
})

test('leaves the environment untouched when the device sets no proxy', () => {
  const inherited = { PATH: '/usr/bin', https_proxy: 'http://inherited.invalid:1', ANTIGRAVITY_PROXY: 'http://inherited.invalid:2' }
  assert.deepEqual(quotaProxyEnvironment(inherited, null), inherited)
  assert.notEqual(quotaProxyEnvironment(inherited, null), inherited)
})

test('reads a proxy file written for this device only, never the pairing path', async () => {
  const config = { HTTPS_PROXY: 'http://127.0.0.1:8080', HTTP_PROXY: 'http://127.0.0.1:8080' }
  await device({ [QUOTA_PROXY_FILE]: JSON.stringify(config) }, async (directory) => {
    await mkdir(join(directory, 'git'), { recursive: true })
    await writeFile(join(directory, 'git', QUOTA_PROXY_FILE), JSON.stringify({ HTTPS_PROXY: 'http://127.0.0.1:9999' }))
    assert.deepEqual(await readQuotaProxyEnv(directory), {
      HTTPS_PROXY: 'http://127.0.0.1:8080/', HTTP_PROXY: 'http://127.0.0.1:8080/',
    })
  })
})