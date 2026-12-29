import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { companionNetworkEnv, createAntigravityRefresher, parseMacProxy } from './antigravity-refresh.mjs'
import { QUOTA_PROXY_FILE, QuotaProxyConfigError } from './quota-proxy.mjs'
import { withFixture, withTestEnv } from './test-fixture.mjs'

test('translates a static macOS proxy for the Pi companion and keeps bypass hosts', () => {
  assert.deepEqual(parseMacProxy(`<dictionary> {
    ExceptionsList : <array> {
      0 : localhost
      1 : *.local
      2 : <local>
    }
    HTTPEnable : 0
    HTTPSEnable : 1
    HTTPSProxy : ::1
    HTTPSPort : 12345
    ProxyAutoConfigEnable : 0
  }`), { HTTPS_PROXY: 'http://[::1]:12345/', NO_PROXY: 'localhost,*.local' })
})

test('does not run a direct request in place of a configured PAC or invalid static proxy', () => {
  assert.throws(() => parseMacProxy('ProxyAutoConfigEnable : 1'), /unsupported_system_proxy/)
  assert.throws(() => parseMacProxy('HTTPSEnable : 1\nHTTPSProxy : proxy.local\nHTTPSPort : 0'), /invalid_system_proxy/)
  assert.deepEqual(parseMacProxy('HTTPSEnable : 0'), {})
})

async function withEnv(values, use) {
  const previous = new Map()
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key])
    process.env[key] = value
  }
  try {
    return await use()
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

const inheritedProxy = {
  HTTPS_PROXY: 'http://inherited.invalid:1', https_proxy: 'http://inherited.invalid:1',
  ALL_PROXY: 'socks5://inherited.invalid:2', all_proxy: 'socks5://inherited.invalid:2',
  NO_PROXY: 'inherited.invalid', no_proxy: 'inherited.invalid',
  // The companion reads this route name too, so an explicit file has to supersede it.
  ANTIGRAVITY_PROXY: 'http://inherited.invalid:3',
}

test('the device proxy file is the whole proxy environment of a network companion call', async () => {
  const config = { HTTPS_PROXY: 'http://127.0.0.1:3128', NO_PROXY: 'localhost,*.local' }
  await withEnv(inheritedProxy, async () => withFixture({ [QUOTA_PROXY_FILE]: JSON.stringify(config) }, async (directory) => {
    const env = await companionNetworkEnv('/fixture/agent', { directory })
    assert.equal(env.HTTPS_PROXY, 'http://127.0.0.1:3128/')
    assert.equal(env.https_proxy, 'http://127.0.0.1:3128/')
    assert.equal(env.NO_PROXY, 'localhost,*.local')
    assert.equal(env.no_proxy, 'localhost,*.local')
    // Names the file does not set are dropped rather than inherited from the GUI process.
    assert.equal(env.ALL_PROXY, undefined)
    assert.equal(env.all_proxy, undefined)
    assert.equal(env.ANTIGRAVITY_PROXY, undefined)
    assert.equal(env.PI_CODING_AGENT_DIR, '/fixture/agent')
  }))
})

test('a device without the file keeps the inherited proxy environment', async () => {
  await withEnv(inheritedProxy, async () => withFixture({}, async (directory) => {
    const env = await companionNetworkEnv('/fixture/agent', { directory })
    assert.equal(env.HTTPS_PROXY, inheritedProxy.HTTPS_PROXY)
    assert.equal(env.NO_PROXY, inheritedProxy.NO_PROXY)
    assert.equal(env.ANTIGRAVITY_PROXY, inheritedProxy.ANTIGRAVITY_PROXY)
  }))
})

test('a device proxy file that cannot be used is reported instead of bypassed', async () => {
  await withFixture({ [QUOTA_PROXY_FILE]: JSON.stringify({ HTTPS_PROXY: 'not a url' }) }, async (directory) => {
    await assert.rejects(companionNetworkEnv('/fixture/agent', { directory }), QuotaProxyConfigError)
  })
})

// A stand-in for the Pi Antigravity companion: it records the environment it was started with.
const companionScript = `import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
writeFileSync(fileURLToPath(new URL('./child-env.json', import.meta.url)), JSON.stringify(process.env))
`
const companionFile = join('agent', 'antigravity-quota-provider', 'src', 'usage', 'refresh-quota.mjs')
const companionRecord = join('agent', 'antigravity-quota-provider', 'src', 'usage', 'child-env.json')

/**
 * Windows environment names are case-insensitive and its environment block holds one entry per
 * name, so a child started there keeps only one spelling of `HTTPS_PROXY`. Read the value the way
 * Windows resolves it instead of by exact spelling.
 */
function childEnvValues(env, name) {
  return Object.entries(env).filter(([key]) => key.toLowerCase() === name.toLowerCase())
}

test('the refresh companion starts with the explicit device proxy', async () => {
  const config = { HTTPS_PROXY: 'http://127.0.0.1:3128' }
  await withEnv(inheritedProxy, async () => withFixture({ [companionFile]: companionScript }, async (root) =>
    withFixture({ [QUOTA_PROXY_FILE]: JSON.stringify(config) }, async (device) =>
      withTestEnv('PI_CODING_AGENT_DIR', device, async () => {
        assert.equal(await createAntigravityRefresher()({ agentDir: join(root, 'agent') }), null)
        const env = JSON.parse(await readFile(join(root, companionRecord), 'utf8'))
        const proxyValues = childEnvValues(env, 'HTTPS_PROXY')
        assert.deepEqual(proxyValues.map(([, value]) => value), Array(process.platform === 'win32' ? 1 : 2).fill('http://127.0.0.1:3128/'))
        assert.equal(env.ALL_PROXY, undefined)
        assert.equal(env.ANTIGRAVITY_PROXY, undefined)
        assert.equal(env.PI_CODING_AGENT_DIR, join(root, 'agent'))
      }))))
})

test('the refresh companion is not started when the device proxy file cannot be used', async () => {
  await withEnv(inheritedProxy, async () => withFixture({ [companionFile]: companionScript }, async (root) =>
    withFixture({ [QUOTA_PROXY_FILE]: JSON.stringify({ NO_PROXY: 'localhost' }) }, async (device) =>
      withTestEnv('PI_CODING_AGENT_DIR', device, async () => {
        assert.equal(await createAntigravityRefresher()({ agentDir: join(root, 'agent') }), 'unavailable')
        await assert.rejects(readFile(join(root, companionRecord)), { code: 'ENOENT' })
      }))))
})

async function waitForFile(path, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try { return await readFile(path, 'utf8') } catch { await new Promise((resolve) => setTimeout(resolve, 10)) }
  }
  throw new Error(`timed out waiting for ${path}`)
}

test('concurrent refreshers share one companion, partial abort keeps it alive, and aborting the sole caller detaches immediately for A->B->A retry', async () => {
  const countFile = join('agent', 'antigravity-quota-provider', 'src', 'usage', 'run-count.txt')
  const startedFile = join('agent', 'antigravity-quota-provider', 'src', 'usage', 'started.txt')
  const slowCompanion = `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
const countPath = fileURLToPath(new URL('./run-count.txt', import.meta.url))
const startedPath = fileURLToPath(new URL('./started.txt', import.meta.url))
let n = 0
try { n = Number(readFileSync(countPath, 'utf8')) } catch {}
n += 1
writeFileSync(countPath, String(n))
appendFileSync(startedPath, String(n) + '\\n')
await new Promise((resolve) => setTimeout(resolve, n === 1 ? 600 : 30))
`
  await withFixture({ [companionFile]: slowCompanion }, async (root) =>
    withFixture({}, async (device) =>
      withTestEnv('PI_CODING_AGENT_DIR', device, async () => {
        const agentDir = join(root, 'agent')
        const refresh = createAntigravityRefresher()

        // 1) A -> B -> A fast abort: aborting the sole caller detaches immediately so returning A starts fresh and succeeds.
        const firstController = new AbortController()
        const first = refresh({ agentDir, signal: firstController.signal })
        await waitForFile(join(root, startedFile))
        firstController.abort()
        const secondController = new AbortController()
        const second = refresh({ agentDir, signal: secondController.signal })
        await assert.rejects(first, { name: 'AbortError' })
        assert.equal(await second, null)
        assert.equal(Number(await readFile(join(root, countFile), 'utf8')), 2)

        // 2) Two concurrent callers share run #3; aborting one keeps run #3 alive for the remaining caller.
        const c3 = new AbortController()
        const c4 = new AbortController()
        const third = refresh({ agentDir, signal: c3.signal })
        const fourth = refresh({ agentDir, signal: c4.signal })
        c3.abort()
        await assert.rejects(third, { name: 'AbortError' })
        assert.equal(await fourth, null)
        assert.equal(Number(await readFile(join(root, countFile), 'utf8')), 3)
      })))
})