import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmod, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { DEFAULT_MAX_AGE_MS, SNAPSHOT_FILE, createAntigravityQuotaReader } from './antigravity-quota.mjs'

const NOW = 1_780_000_000_000

/** An id in the exact shape the writer generates. */
function accountId(seed) {
  return `acct-${createHash('sha256').update(seed).digest('hex').slice(0, 16)}`
}

function poolId(seed) {
  return `pool-${createHash('sha256').update(seed).digest('hex').slice(0, 16)}`
}

function window(overrides = {}) {
  return { durationMins: null, usedPercent: 25, remainingPercent: 75, resetsAt: null, ...overrides }
}

function pool(seed, overrides = {}) {
  return { id: poolId(seed), label: null, origin: null, windows: [window()], ...overrides }
}

function account(seed, overrides = {}) {
  return {
    id: accountId(seed),
    label: null,
    observedAt: NOW - 60_000,
    stale: false,
    issue: null,
    pools: [pool('gemini-5h')],
    ...overrides,
  }
}

function snapshot(overrides = {}) {
  return {
    version: 1,
    source: 'antigravity',
    observedAt: NOW - 60_000,
    stale: false,
    issue: null,
    accounts: [account('account-1')],
    ...overrides,
  }
}

const EMPTY_CONFIRMED = {
  version: 1, source: 'antigravity', observedAt: null, stale: false, issue: null, accounts: [],
}

async function withDirectory(use) {
  const path = await mkdtemp(join(tmpdir(), 'orca-antigravity-quota-'))
  try {
    return await use(path)
  } finally {
    await rm(path, { recursive: true, force: true })
  }
}

async function writeSnapshot(dir, value) {
  const content = typeof value === 'string' ? value : `${JSON.stringify(value)}\n`
  await writeFile(join(dir, SNAPSHOT_FILE), content)
}

function reader(dir, options = {}) {
  return createAntigravityQuotaReader({ agentDir: dir, now: () => NOW, ...options })
}

function percents(result) {
  return result.accounts.map((entry) => entry.pools[0]?.windows[0]?.remainingPercent ?? null)
}

test('reads the snapshot and rebuilds only whitelisted fields', async () => {
  await withDirectory(async (dir) => {
    const file = snapshot({
      accounts: [
        account('account-1', {
          label: 'account-1',
          pools: [
            pool('shared-gemini', { label: 'Gemini', windows: [window({ resetsAt: NOW + 3_600_000 })] }),
            pool('shared-gemini-weekly', { label: 'Gemini weekly', windows: [window({ usedPercent: 90, remainingPercent: 10 })] }),
            pool('claude-weekly', { origin: 'third_party' }),
          ],
        }),
        account('account-2'),
      ],
    })
    file.accounts[0].email = 'leak@example.com'
    file.accounts[0].pools[0].token = 'ya29.leak'
    file.debug = { path: '/Users/someone/secret' }
    await writeSnapshot(dir, file)

    const result = await reader(dir)({ forceRefresh: true })

    assert.equal(result.version, 1)
    assert.equal(result.source, 'antigravity')
    assert.equal(result.observedAt, NOW - 60_000)
    assert.equal(result.stale, false)
    assert.equal(result.issue, null)
    assert.deepEqual(result.accounts.map((entry) => entry.id), [accountId('account-1'), accountId('account-2')])
    assert.equal(result.accounts[0].label, 'account-1')
    assert.deepEqual(result.accounts[0].pools.map((entry) => entry.id), [
      poolId('shared-gemini'), poolId('shared-gemini-weekly'), poolId('claude-weekly'),
    ])
    assert.equal(result.accounts[0].pools[0].label, 'Gemini')
    assert.equal(result.accounts[0].pools[2].origin, 'third_party')
    assert.deepEqual(percents(result), [75, 75])

    const text = JSON.stringify(result)
    for (const leak of ['leak@example.com', 'ya29.leak', '/Users/someone/secret', 'email', 'token']) {
      assert.equal(text.includes(leak), false, `snapshot leaked ${leak}`)
    }
    assert.deepEqual(Object.keys(result).sort(), ['accounts', 'issue', 'observedAt', 'source', 'stale', 'version'])
    assert.deepEqual(Object.keys(result.accounts[0]).sort(), ['id', 'issue', 'label', 'observedAt', 'pools', 'stale'])
    assert.deepEqual(Object.keys(result.accounts[0].pools[0]).sort(), ['id', 'label', 'origin', 'windows'])
    assert.deepEqual(Object.keys(result.accounts[0].pools[0].windows[0]).sort(), [
      'durationMins', 'remainingPercent', 'resetsAt', 'usedPercent',
    ])
  })
})

test('a missing snapshot has no record to report', async () => {
  await withDirectory(async (dir) => {
    assert.deepEqual(await reader(dir)(), {
      version: 1, source: 'antigravity', observedAt: null, stale: true, issue: 'snapshot_missing', accounts: [],
    })
  })
})

test('an unusable snapshot is rejected instead of half-read', async () => {
  const valid = snapshot()
  const cases = [
    ['truncated JSON', '{"version":1,'],
    ['wrong version', { ...valid, version: 2 }],
    ['wrong source', { ...valid, source: 'codex' }],
    ['accounts is not a list', { ...valid, accounts: {} }],
    ['version missing', { source: 'antigravity', observedAt: null, stale: false, issue: null, accounts: [] }],
    ['stale missing', { version: 1, source: 'antigravity', observedAt: null, issue: null, accounts: [] }],
    ['stale not a boolean', { ...valid, stale: 'false' }],
    ['a truncated empty list', { version: 1, source: 'antigravity', accounts: [] }],
    ['observedAt not a number', { ...valid, observedAt: 'yesterday' }],
    ['unknown issue', { ...valid, issue: 'not-an-issue' }],
    ['account id is an email', snapshot({ accounts: [{ ...account('account-1'), id: 'user@example.com' }] })],
    ['account id is a bare word', snapshot({ accounts: [{ ...account('account-1'), id: 'account-1' }] })],
    ['account label is an address', snapshot({ accounts: [account('account-1', { label: 'user@example.com' })] })],
    ['account label is a path', snapshot({ accounts: [account('account-1', { label: '/Users/someone/account' })] })],
    ['duplicate account ids', snapshot({ accounts: [account('account-1'), account('account-1')] })],
    ['duplicate pool ids', snapshot({
      accounts: [account('account-1', { pools: [pool('gemini-5h'), pool('gemini-5h', { windows: [window({ remainingPercent: 5 })] })] })],
    })],
    ['pool id is not generated', snapshot({ accounts: [account('account-1', { pools: [{ ...pool('gemini-5h'), id: 'pool-gemini' }] })] })],
    ['pool id looks like a path', snapshot({ accounts: [account('account-1', { pools: [{ ...pool('gemini-5h'), id: '/tmp/pool' }] })] })],
    ['window field missing', snapshot({
      accounts: [account('account-1', { pools: [pool('gemini-5h', { windows: [{ durationMins: null, usedPercent: 25, remainingPercent: 75 }] })] })],
    })],
    ['window percent out of range', snapshot({
      accounts: [account('account-1', { pools: [pool('gemini-5h', { windows: [window({ remainingPercent: 400 })] })] })],
    })],
    ['oversized file', `{"version":1,"source":"antigravity","accounts":[],"pad":"${'x'.repeat(300 * 1024)}"}`],
  ]
  for (const [name, content] of cases) {
    await withDirectory(async (dir) => {
      await writeSnapshot(dir, content)
      const result = await reader(dir)()
      assert.equal(result.issue, 'snapshot_invalid', name)
      assert.deepEqual(result.accounts, [], name)
      assert.equal(result.observedAt, null, name)
    })
  }
})

test('a directory or a non-directory path is invalid, not an empty snapshot', async () => {
  await withDirectory(async (dir) => {
    await mkdir(join(dir, SNAPSHOT_FILE))
    const result = await reader(dir)()
    assert.equal(result.issue, 'snapshot_invalid')
    assert.deepEqual(result.accounts, [])
  })

  // The agent directory itself is a file, so the snapshot path is ENOTDIR.
  await withDirectory(async (dir) => {
    const file = join(dir, 'agent-dir')
    await writeFile(file, 'not a directory')
    const read = reader(file)
    const result = await read()
    assert.equal(result.issue, 'snapshot_invalid')
    assert.deepEqual(result.accounts, [])
  })
})

test('unreadable snapshots report unavailable', { skip: process.platform === 'win32' }, async () => {
  await withDirectory(async (dir) => {
    await writeSnapshot(dir, snapshot())
    const path = join(dir, SNAPSHOT_FILE)
    await chmod(path, 0o000)
    try {
      const result = await reader(dir)()
      assert.equal(result.issue, 'unavailable')
      assert.deepEqual(result.accounts, [])
    } finally {
      await chmod(path, 0o600)
    }
  })
})

test('addresses and credentials never survive a read or a rejection', async () => {
  await withDirectory(async (dir) => {
    const file = snapshot({
      accounts: [
        account('account-1', {
          label: 'account-2',
          pools: [
            pool('gemini-5h', { label: 'ya29.credential' }),
            pool('claude-weekly', { label: 'someone@example.com' }),
            pool('gpt-weekly', { label: 'Gemini\n5h\tpool' }),
            pool('weekly-shared', { label: 'Claude + GPT' }),
          ],
        }),
      ],
    })
    await writeSnapshot(dir, file)
    const result = await reader(dir)({ forceRefresh: true })
    assert.equal(result.accounts[0].label, 'account-2')
    assert.deepEqual(result.accounts[0].pools.map((entry) => entry.label), [
      null, null, null, 'Claude + GPT',
    ])
    assert.equal(JSON.stringify(result).includes('example.com'), false)
    assert.equal(JSON.stringify(result).includes('ya29'), false)
  })
})

test('a failed read keeps the last good values and marks them stale', async () => {
  await withDirectory(async (dir) => {
    await writeSnapshot(dir, snapshot({
      observedAt: NOW - 30_000,
      accounts: [account('account-1'), account('account-2', { observedAt: NOW - 30_000 })],
    }))
    const read = reader(dir)
    const good = await read()
    assert.equal(good.stale, false)
    assert.equal(good.observedAt, NOW - 30_000)

    await unlink(join(dir, SNAPSHOT_FILE))
    const missing = await read({ forceRefresh: true })
    assert.equal(missing.issue, 'snapshot_missing')
    assert.equal(missing.stale, true)
    assert.equal(missing.observedAt, NOW - 30_000)
    assert.deepEqual(missing.accounts.map((entry) => entry.id), [accountId('account-1'), accountId('account-2')])
    assert.equal(missing.accounts.every((entry) => entry.stale), true)
    assert.deepEqual(percents(missing), [75, 75])

    await writeSnapshot(dir, '{"version":1,')
    const corrupt = await read({ forceRefresh: true })
    assert.equal(corrupt.issue, 'snapshot_invalid')
    assert.deepEqual(corrupt.accounts.map((entry) => entry.id), [accountId('account-1'), accountId('account-2')])
  })
})

test('records past their reset or past the age limit are stale', async () => {
  await withDirectory(async (dir) => {
    await writeSnapshot(dir, snapshot({
      accounts: [account('account-1', { pools: [pool('gemini-5h', { windows: [window({ resetsAt: NOW - 1 })] })] })],
    }))
    const expired = await reader(dir)({ forceRefresh: true })
    assert.equal(expired.accounts[0].stale, true)
    assert.equal(expired.stale, true)
    assert.equal(expired.issue, null)

    await writeSnapshot(dir, snapshot({
      accounts: [account('account-1', { pools: [pool('gemini-5h', { windows: [window({ resetsAt: NOW + 2 * 86_400_000 })] })] })],
    }))
    const live = await reader(dir)({ forceRefresh: true })
    assert.equal(live.accounts[0].stale, false)
    assert.equal(live.stale, false)

    await writeSnapshot(dir, snapshot({ observedAt: NOW - 30 * 86_400_000, accounts: [account('account-2', { observedAt: NOW - 30 * 86_400_000 })] }))
    const aged = await reader(dir)({ forceRefresh: true })
    assert.equal(aged.accounts[0].stale, true)
    assert.equal(aged.observedAt, NOW - 30 * 86_400_000)
    assert.ok(NOW - (NOW - 30 * 86_400_000) > DEFAULT_MAX_AGE_MS)
  })
})

test('only forceRefresh rereads the file inside the cache window', async () => {
  await withDirectory(async (dir) => {
    await writeSnapshot(dir, snapshot())
    const read = reader(dir)
    assert.equal((await read()).observedAt, NOW - 60_000)

    await writeSnapshot(dir, snapshot({ observedAt: NOW - 1000, accounts: [account('account-1', { observedAt: NOW - 1000 })] }))
    assert.equal((await read()).observedAt, NOW - 60_000)
    const refreshed = await read({ forceRefresh: true })
    assert.equal(refreshed.observedAt, NOW - 1000)
    assert.equal(refreshed.accounts[0].observedAt, NOW - 1000)
  })
})

test('a failed refresh is not washed away by the next plain read', async () => {
  await withDirectory(async (dir) => {
    const clock = { at: NOW }
    await writeSnapshot(dir, snapshot())
    const read = reader(dir, { now: () => clock.at })
    assert.deepEqual(percents(await read()), [75])

    await writeSnapshot(dir, '{"version":1,')
    const failed = await read({ forceRefresh: true })
    assert.equal(failed.issue, 'snapshot_invalid')
    assert.equal(failed.stale, true)

    // Still inside the window measured from the last success: the failure stays visible.
    clock.at = NOW + 5_000
    const cached = await read()
    assert.equal(cached.issue, 'snapshot_invalid')
    assert.equal(cached.stale, true)
    assert.deepEqual(percents(cached), [75])

    // A failure never extends the window, so a later plain read reads the file again.
    await writeSnapshot(dir, snapshot({ accounts: [account('account-1', { pools: [pool('gemini-5h', { windows: [window({ usedPercent: 40, remainingPercent: 60 })] })] })] }))
    clock.at = NOW + 31_000
    const recovered = await read()
    assert.equal(recovered.issue, null)
    assert.equal(recovered.stale, false)
    assert.deepEqual(percents(recovered), [60])
  })
})

test('a slower earlier attempt cannot replace a newer one', async () => {
  await withDirectory(async (dir) => {
    const pending = []
    const read = createAntigravityQuotaReader({
      agentDir: dir,
      now: () => NOW,
      readSnapshot: () => new Promise((resolve) => pending.push(resolve)),
    })
    const first = read({ forceRefresh: true })
    const second = read({ forceRefresh: true })
    assert.equal(pending.length, 2)

    // The newer attempt finishes first; the older one carries a lower value.
    pending[1](JSON.stringify(snapshot({
      accounts: [account('account-1', { pools: [pool('gemini-5h', { windows: [window({ usedPercent: 20, remainingPercent: 80 })] })] })],
    })))
    const newer = await second
    assert.deepEqual(percents(newer), [80])

    pending[0](JSON.stringify(snapshot({
      accounts: [account('account-1', { pools: [pool('gemini-5h', { windows: [window({ usedPercent: 75, remainingPercent: 25 })] })] })],
    })))
    const older = await first
    assert.deepEqual(percents(older), [80])

    // The cache and the next plain read keep the newer observation.
    const plain = await read()
    assert.deepEqual(percents(plain), [80])
    assert.equal(plain.accounts[0].observedAt, NOW - 60_000)
  })
})

test('per-account issues are preserved and carried numbers stay per account', async () => {
  await withDirectory(async (dir) => {
    await writeSnapshot(dir, snapshot({
      accounts: [
        account('account-1', { pools: [pool('gemini-5h', { windows: [window({ usedPercent: 25, remainingPercent: 75 })] })] }),
        account('account-2', { pools: [pool('claude-weekly', { windows: [window({ usedPercent: 60, remainingPercent: 40 })] })] }),
        account('account-4', { observedAt: NOW - 120_000 }),
      ],
    }))
    const read = reader(dir)
    assert.equal((await read()).accounts.length, 3)

    await writeSnapshot(dir, snapshot({
      observedAt: NOW - 5_000,
      accounts: [
        account('account-1', { observedAt: NOW - 5_000, pools: [pool('gemini-5h', { windows: [window({ usedPercent: 90, remainingPercent: 10 })] })] }),
        account('account-2', { observedAt: null, stale: true, issue: 'forbidden', pools: [] }),
        account('account-3', { observedAt: null, stale: true, issue: 'unavailable', pools: [] }),
      ],
    }))

    const result = await read({ forceRefresh: true })
    assert.deepEqual(result.accounts.map((entry) => entry.id), [
      accountId('account-1'), accountId('account-2'), accountId('account-3'),
    ])
    assert.equal(result.observedAt, NOW - 5_000)
    assert.equal(result.stale, false)
    assert.equal(result.issue, null)

    assert.equal(result.accounts[0].observedAt, NOW - 5_000)
    assert.deepEqual(percents({ accounts: [result.accounts[0]] }), [10])

    // Its own earlier numbers, not account-1's, and not the newer 10%.
    assert.equal(result.accounts[1].issue, 'forbidden')
    assert.equal(result.accounts[1].observedAt, NOW - 60_000)
    assert.equal(result.accounts[1].stale, true)
    assert.deepEqual(percents({ accounts: [result.accounts[1]] }), [40])

    // A new failing account has nothing to reuse.
    assert.equal(result.accounts[2].issue, 'unavailable')
    assert.equal(result.accounts[2].observedAt, null)
    assert.deepEqual(result.accounts[2].pools, [])
    assert.equal(JSON.stringify(result).includes(accountId('account-4')), false)
  })
})

test('an account that reports no observation time is not refreshed from memory', async () => {
  await withDirectory(async (dir) => {
    await writeSnapshot(dir, snapshot({ accounts: [account('account-1')] }))
    const read = reader(dir)
    await read()

    await writeSnapshot(dir, snapshot({
      observedAt: null,
      stale: true,
      issue: 'quota_unknown',
      accounts: [account('account-1', {
        observedAt: null,
        stale: true,
        issue: 'quota_unknown',
        pools: [pool('gemini-5h', { windows: [window({ usedPercent: null, remainingPercent: null })] })],
      })],
    }))
    const result = await read({ forceRefresh: true })
    assert.equal(result.accounts[0].issue, 'quota_unknown')
    assert.equal(result.accounts[0].observedAt, NOW - 60_000)
    assert.deepEqual(percents({ accounts: [result.accounts[0]] }), [75])
    assert.equal(result.stale, true)
  })
})

test('a confirmed empty list clears the retained accounts for good', async () => {
  await withDirectory(async (dir) => {
    await writeSnapshot(dir, snapshot({ accounts: [account('account-1'), account('account-2')] }))
    const read = reader(dir)
    assert.equal((await read()).accounts.length, 2)

    await writeSnapshot(dir, EMPTY_CONFIRMED)
    const cleared = await read({ forceRefresh: true })
    assert.deepEqual(cleared, EMPTY_CONFIRMED)
    assert.deepEqual(await read(), EMPTY_CONFIRMED)

    await writeSnapshot(dir, {
      version: 1, source: 'antigravity', observedAt: null, stale: true, issue: 'unsupported', accounts: [],
    })
    const failed = await read({ forceRefresh: true })
    assert.deepEqual(failed.accounts, [])
    assert.equal(failed.issue, 'unsupported')
  })
})

test('an unconfirmed empty list never clears, at any age', async () => {
  const variants = [
    ['stale but no issue', { ...EMPTY_CONFIRMED, stale: true }, 'unavailable'],
    ['issue without accounts', { ...EMPTY_CONFIRMED, issue: 'unavailable' }, 'unavailable'],
    ['an observation time with no accounts', { ...EMPTY_CONFIRMED, observedAt: NOW }, 'unavailable'],
    ['stale and an issue', { ...EMPTY_CONFIRMED, stale: true, issue: 'unsupported' }, 'unsupported'],
    ['truncated fields', { version: 1, source: 'antigravity', accounts: [] }, 'snapshot_invalid'],
  ]
  for (const [name, content, expectedIssue] of variants) {
    await withDirectory(async (dir) => {
      await writeSnapshot(dir, snapshot({ accounts: [account('account-1'), account('account-2')] }))
      const read = reader(dir)
      assert.equal((await read()).accounts.length, 2)

      await writeSnapshot(dir, content)
      const result = await read({ forceRefresh: true })
      assert.equal(result.issue, expectedIssue, name)
      assert.equal(result.stale, true, name)
      assert.deepEqual(result.accounts.map((entry) => entry.id), [accountId('account-1'), accountId('account-2')], name)
      assert.deepEqual(percents(result), [75, 75], name)
      assert.equal(result.observedAt, NOW - 60_000, name)
    })
  }

  // Age does not turn an unconfirmed empty list into a confirmation either.
  await withDirectory(async (dir) => {
    const clock = { at: NOW }
    await writeSnapshot(dir, snapshot({ accounts: [account('account-1')] }))
    const read = reader(dir, { now: () => clock.at })
    await read()
    await writeSnapshot(dir, { ...EMPTY_CONFIRMED, issue: 'unavailable' })
    clock.at = NOW + DEFAULT_MAX_AGE_MS + 1
    const result = await read({ forceRefresh: true })
    assert.deepEqual(result.accounts.map((entry) => entry.id), [accountId('account-1')])
    assert.equal(result.stale, true)
  })
})

test('a failed refresh of an unconfirmed empty list keeps reporting the failure', async () => {
  await withDirectory(async (dir) => {
    const clock = { at: NOW }
    await writeSnapshot(dir, snapshot({
      observedAt: NOW - 30_000,
      accounts: [account('account-1'), account('account-2', { observedAt: NOW - 30_000 })],
    }))
    const read = reader(dir, { now: () => clock.at })
    assert.deepEqual(percents(await read()), [75, 75])

    // A complete empty snapshot that states its own failure: every required field is
    // present, but it is not the confirmed shape, so it cannot be an unlink.
    await writeSnapshot(dir, { ...EMPTY_CONFIRMED, stale: true, issue: 'unavailable' })

    const forced = await read({ forceRefresh: true })
    assert.equal(forced.issue, 'unavailable')
    assert.equal(forced.stale, true)
    assert.equal(forced.observedAt, NOW - 30_000)
    assert.deepEqual(percents(forced), [75, 75])
    assert.deepEqual(Object.keys(forced).sort(), ['accounts', 'issue', 'observedAt', 'source', 'stale', 'version'])

    // Inside the same cache window the plain read must keep the failure, not republish
    // the retained numbers as fresh.
    clock.at = NOW + 5_000
    const plain = await read()
    assert.equal(plain.issue, 'unavailable')
    assert.equal(plain.stale, true)
    assert.equal(plain.observedAt, NOW - 30_000)
    assert.deepEqual(percents(plain), [75, 75])

    // The failure does not extend the window either: past it the reader reads again and
    // reports the same failure from the file.
    clock.at = NOW + 31_000
    const retried = await read()
    assert.equal(retried.issue, 'unavailable')
    assert.equal(retried.stale, true)
    assert.deepEqual(percents(retried), [75, 75])

    // Only a successful read clears the failure state.
    await writeSnapshot(dir, snapshot({ observedAt: NOW + 30_000, accounts: [account('account-1', { observedAt: NOW + 30_000 })] }))
    clock.at = NOW + 40_000
    const recovered = await read()
    assert.equal(recovered.issue, null)
    assert.equal(recovered.stale, false)
    assert.deepEqual(percents(recovered), [75])
  })
})

test('a proto key cannot change how the file is read', async () => {
  await withDirectory(async (dir) => {
    await writeSnapshot(dir, snapshot({ accounts: [account('account-1')] }))
    const read = reader(dir)
    await read()

    // A prototype-named account id is not a generated id, so the file is rejected.
    await writeSnapshot(dir, JSON.stringify({
      version: 1,
      source: 'antigravity',
      observedAt: NOW - 60_000,
      stale: false,
      issue: null,
      accounts: [{ __proto__: { id: accountId('account-9') }, id: '__proto__', label: null, observedAt: NOW - 60_000, stale: false, issue: null, pools: [] }],
    }))
    const rejected = await read({ forceRefresh: true })
    assert.equal(rejected.issue, 'snapshot_invalid')
    assert.deepEqual(rejected.accounts.map((entry) => entry.id), [accountId('account-1')])

    // A top-level __proto__ key is an extra key and never replaces the parsed fields.
    await writeSnapshot(dir, `{"__proto__":{"version":2},"version":1,"source":"antigravity","observedAt":null,"stale":false,"issue":null,"accounts":[]}`)
    const cleared = await read({ forceRefresh: true })
    assert.deepEqual(cleared, EMPTY_CONFIRMED)
  })
})

test('an aborted request does not read the file', async () => {
  await withDirectory(async (dir) => {
    await writeSnapshot(dir, snapshot())
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(reader(dir)({ signal: controller.signal }), { name: 'AbortError' })
  })
})

test('cancellation after the read resolves still aborts', async () => {
  await withDirectory(async (dir) => {
    const controller = new AbortController()
    const read = createAntigravityQuotaReader({
      agentDir: dir,
      now: () => NOW,
      readSnapshot: async () => {
        controller.abort()
        return JSON.stringify(snapshot())
      },
    })
    await assert.rejects(read({ forceRefresh: true, signal: controller.signal }), { name: 'AbortError' })
  })
})

test('the Pi agent directory environment variable locates the snapshot', async () => {
  await withDirectory(async (dir) => {
    await writeSnapshot(dir, snapshot())
    const previous = process.env.PI_CODING_AGENT_DIR
    process.env.PI_CODING_AGENT_DIR = dir
    try {
      const result = await createAntigravityQuotaReader({ now: () => NOW })({ forceRefresh: true })
      assert.deepEqual(result.accounts.map((entry) => entry.id), [accountId('account-1')])
      assert.equal(result.issue, null)
      assert.equal((await readFile(join(dir, SNAPSHOT_FILE), 'utf8')).includes('antigravity'), true)
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR
      else process.env.PI_CODING_AGENT_DIR = previous
    }
  })
})