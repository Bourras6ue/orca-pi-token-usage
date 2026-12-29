import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chmod, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import { createAgyQuotaReader, parseAgyAuthEmail, parseAgyUsage, queryAgy } from './agy.mjs'
import { withFixture, withTestEnv } from './test-fixture.mjs'

const reset = '2030-01-03T04:00:00Z'
const bucket = (window, extra = {}) => ({ id: `model-${window}`, name: window, window, ...extra })
const usage = (...groups) => ({ status: 'SUCCESS', command: { name: 'usage', data: { groups } }, email: 'not-for-display@example.test' })
const posixMock = { skip: process.platform === 'win32' ? 'the mock CLI is a POSIX launcher script' : false }

async function withMockAgy(script, use) {
  return withFixture({ agy: `#!/usr/bin/env node\n${script}\n` }, async (dir) => {
    const command = join(dir, 'agy')
    await chmod(command, 0o700)
    await withTestEnv('PI_CODING_AGENT_DIR', dir, () =>
      withTestEnv('HTTPS_PROXY', 'http://127.0.0.1:8080', () => use(command, dir)))
  })
}

test('agy maps two model groups to one account without manufacturing usage or identity', () => {
  const result = parseAgyUsage(usage(
    { name: 'Gemini', buckets: [bucket('5h', { remaining_fraction: 0, reset_time: reset }), bucket('weekly')] },
    { name: 'Claude and GPT', buckets: [bucket('weekly', { remaining_fraction: 0.25, reset_time: '1970-01-01T00:00:00Z' })] },
  ), 12345)
  assert.equal(result.observedAt, 12345)
  assert.equal(result.accounts.length, 1)
  const [{ observedAt, pools }] = result.accounts
  assert.equal(observedAt, 12345)
  assert.equal('displayName' in result.accounts[0], false)
  assert.deepEqual(pools.map(({ label, origin }) => [label, origin]), [['Gemini', null], ['Claude and GPT', null]])
  assert.deepEqual(pools[0].windows, [
    { durationMins: 300, remainingPercent: 0, usedPercent: 100, resetsAt: Date.parse(reset) },
    { durationMins: 10080, remainingPercent: null, usedPercent: null, resetsAt: null },
  ])
  assert.deepEqual(pools[1].windows, [{ durationMins: 10080, remainingPercent: 25, usedPercent: 75, resetsAt: null }])
  assert.doesNotMatch(JSON.stringify(result), /example\.test/)
})

test('agy rejects empty, failed, and unrelated commands', () => {
  assert.equal(parseAgyUsage(usage()), null)
  assert.equal(parseAgyUsage({ ...usage(), status: 'ERROR' }), null)
  assert.equal(parseAgyUsage({ status: 'SUCCESS', command: { name: 'help' } }), null)
  assert.throws(() => parseAgyUsage(usage({ name: 'Gemini', buckets: [bucket('unknown')] })))
})

test('parseAgyAuthEmail extracts verified log formats and prefers the last valid match', () => {
  const both = [
    'I1201 14:58:35.167817       1 server_oauth.go:221] applyAuthResult: email=first@example.test, authMethod=consumer, quotaProject=',
    'I1201 14:58:35.167842       1 server_oauth.go:226] OAuth: authenticated successfully as second@example.test',
  ].join('\n')
  assert.equal(parseAgyAuthEmail(both), 'second@example.test')

  assert.equal(
    parseAgyAuthEmail('I1201 14:58:35.167817 1 server_oauth.go:221] applyAuthResult: email=only-apply@example.test, authMethod=consumer, quotaProject='),
    'only-apply@example.test',
  )
  assert.equal(
    parseAgyAuthEmail('I1201 14:58:35.167842 1 server_oauth.go:226] OAuth: authenticated successfully as only-oauth@example.test'),
    'only-oauth@example.test',
  )

  const multi = [
    'applyAuthResult: email=first@example.test, authMethod=consumer, quotaProject=',
    'OAuth: authenticated successfully as first@example.test',
    'applyAuthResult: email=latest@example.test, authMethod=consumer, quotaProject=proj',
    'OAuth: authenticated successfully as invalid email with spaces',
  ].join('\r\n')
  assert.equal(parseAgyAuthEmail(multi), 'latest@example.test')
})

test('parseAgyAuthEmail rejects empty, unrelated, control, oversized, and malformed values', () => {
  assert.equal(parseAgyAuthEmail(''), null)
  assert.equal(parseAgyAuthEmail(null), null)
  assert.equal(parseAgyAuthEmail(undefined), null)
  assert.equal(parseAgyAuthEmail('unrelated startup log\nno email here\n'), null)
  assert.equal(parseAgyAuthEmail('applyAuthResult: email=, authMethod=consumer, quotaProject='), null)
  assert.equal(parseAgyAuthEmail('OAuth: authenticated successfully as   '), null)
  assert.equal(parseAgyAuthEmail('applyAuthResult: email=bad\x00@example.test, authMethod=consumer'), null)
  assert.equal(parseAgyAuthEmail('applyAuthResult: email=bad\t@example.test, authMethod=consumer'), null)
  assert.equal(parseAgyAuthEmail('applyAuthResult: email=bad@example.test\t, authMethod=consumer'), null)
  assert.equal(parseAgyAuthEmail('OAuth: authenticated successfully as \x1b[31muser@example.test'), null)
  assert.equal(parseAgyAuthEmail('OAuth: authenticated successfully as a,b@example.test'), null)
  assert.equal(parseAgyAuthEmail('OAuth: authenticated successfully as two words@example.test'), null)
  assert.equal(parseAgyAuthEmail(`applyAuthResult: email=${'a'.repeat(117)}@example.test, authMethod=consumer`), null)
  assert.equal(parseAgyAuthEmail(`applyAuthResult: email=${'a'.repeat(115)}@example.test, authMethod=consumer`), `${'a'.repeat(115)}@example.test`)
})

test('parseAgyUsage attaches valid displayName and omits null or invalid values', () => {
  const valid = parseAgyUsage(usage({ name: 'Gemini', buckets: [bucket('5h', { remaining_fraction: 0.5 })] }), 999, '  signed-in@example.test  ')
  assert.equal(valid.accounts[0].displayName, 'signed-in@example.test')

  for (const invalid of [undefined, null, '', '   ', 123, 'bad\x00@example.test', 'bad\n@example.test', 'x'.repeat(129)]) {
    const parsed = parseAgyUsage(usage({ name: 'Gemini', buckets: [bucket('5h', { remaining_fraction: 0.5 })] }), 999, invalid)
    assert.equal('displayName' in parsed.accounts[0], false)
    assert.doesNotMatch(JSON.stringify(parsed), /not-for-display/)
  }
})

test('queryAgy passes --log-file, extracts displayName, and removes the temp log dir', posixMock, async () => {
  const payload = usage({ name: 'Gemini', buckets: [bucket('5h', { remaining_fraction: 0.8, reset_time: reset })] })
  await withMockAgy(`
    const { writeFileSync } = require('node:fs');
    const args = process.argv.slice(2);
    const logIndex = args.indexOf('--log-file');
    const logPath = logIndex >= 0 ? args[logIndex + 1] : null;
    writeFileSync(process.env.RECORD_FILE, JSON.stringify({ args, logPath }));
    if (logPath) {
      writeFileSync(logPath, [
        'I1201 14:58:35.167817 1 server_oauth.go:221] applyAuthResult: email=first@example.test, authMethod=consumer, quotaProject=',
        'I1201 14:58:35.167842 1 server_oauth.go:226] OAuth: authenticated successfully as active-user@example.test',
      ].join('\\n'));
    }
    process.stdout.write(${JSON.stringify(JSON.stringify(payload))});
  `, async (executable, dir) => {
    const recordFile = join(dir, 'record.json')
    const result = await withTestEnv('RECORD_FILE', recordFile, () => queryAgy({ executable }))
    const recorded = JSON.parse(await readFile(recordFile, 'utf8'))
    assert.equal(recorded.args[0], '-p')
    assert.equal(recorded.args[1], '/usage')
    assert.equal(recorded.args[2], '--output-format')
    assert.equal(recorded.args[3], 'json')
    assert.equal(recorded.args[4], '--print-timeout')
    assert.equal(recorded.args[5], '20s')
    assert.equal(recorded.args[6], '--log-file')
    assert.ok(recorded.logPath)
    assert.match(basename(dirname(recorded.logPath)), /^orca-agy-log-/)
    assert.equal(existsSync(dirname(recorded.logPath)), false)
    assert.equal(result.accounts[0].displayName, 'active-user@example.test')
  })
})

test('queryAgy still returns quota when the log is missing or unmatched and cleans up on errors', posixMock, async () => {
  const payload = usage({ name: 'Gemini', buckets: [bucket('weekly', { remaining_fraction: 0.4 })] })
  await withMockAgy(`
    const { writeFileSync } = require('node:fs');
    const args = process.argv.slice(2);
    const logPath = args[args.indexOf('--log-file') + 1];
    writeFileSync(process.env.RECORD_FILE, JSON.stringify({ logPath }));
    if (process.env.MODE === 'unmatched') writeFileSync(logPath, 'I1201 14:58:35 startup without auth line\\n');
    if (process.env.MODE === 'fail') process.exit(2);
    process.stdout.write(${JSON.stringify(JSON.stringify(payload))});
  `, async (executable, dir) => {
    const recordFile = join(dir, 'record.json')
    await withTestEnv('RECORD_FILE', recordFile, async () => {
      const missingLog = await withTestEnv('MODE', 'missing', () => queryAgy({ executable }))
      assert.equal('displayName' in missingLog.accounts[0], false)
      assert.equal(existsSync(dirname(JSON.parse(await readFile(recordFile, 'utf8')).logPath)), false)

      const unmatchedLog = await withTestEnv('MODE', 'unmatched', () => queryAgy({ executable }))
      assert.equal('displayName' in unmatchedLog.accounts[0], false)
      assert.equal(existsSync(dirname(JSON.parse(await readFile(recordFile, 'utf8')).logPath)), false)

      await writeFile(recordFile, '')
      await assert.rejects(() => withTestEnv('MODE', 'fail', () => queryAgy({ executable })))
      assert.equal(existsSync(dirname(JSON.parse(await readFile(recordFile, 'utf8')).logPath)), false)
    })
  })
})

test('createAgyQuotaReader caches within ttl, bypasses cache on forceRefresh, and maps errors', async () => {
  let clock = 1000
  let calls = 0
  let mode = 'ok'
  const read = createAgyQuotaReader({
    cacheTtlMs: 60_000,
    now: () => clock,
    query: async () => {
      calls += 1
      if (mode === 'enoent') {
        const err = new Error('missing')
        err.code = 'ENOENT'
        throw err
      }
      if (mode === 'fail') throw new Error('boom')
      return parseAgyUsage(usage({ name: 'Gemini', buckets: [bucket('5h', { remaining_fraction: 0.5 })] }), clock, `user-${calls}@example.test`)
    },
  })

  const first = await read()
  assert.equal(calls, 1)
  assert.equal(first.accounts[0].displayName, 'user-1@example.test')

  clock += 10_000
  const cached = await read()
  assert.equal(calls, 1)
  assert.equal(cached.accounts[0].displayName, 'user-1@example.test')

  const forced = await read({ forceRefresh: true })
  assert.equal(calls, 2)
  assert.equal(forced.accounts[0].displayName, 'user-2@example.test')

  clock += 60_001
  mode = 'enoent'
  const missing = await read()
  assert.equal(calls, 3)
  assert.equal(missing.issue, 'cli_unavailable')
  assert.deepEqual(missing.accounts, [])

  mode = 'fail'
  const failed = await read({ forceRefresh: true })
  assert.equal(calls, 4)
  assert.equal(failed.issue, 'unavailable')
  assert.deepEqual(failed.accounts, [])
})
