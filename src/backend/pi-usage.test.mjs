import assert from 'node:assert/strict'
import fs, { appendFile, rename, truncate, utimes, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  CONTENT_BLOCK_BYTES, CONTENT_BLOCK_LIMIT, CONTENT_RESPONSE_BYTES, normalizePiSessionId,
  REQUEST_LIMIT, RESPONSE_BYTES, runUsage, SESSION_LIMIT, TURN_LIMIT,
} from './pi-usage.mjs'
import { fixtureSession, fixtureSessionId, jsonl, message, sessionFilename, withFixture } from './test-fixture.mjs'

const header = { type: 'session', version: 3, id: '11add52a-4074-4ed7-a140-900cd9e1eddf', cwd: '/fixture' }
const filename = sessionFilename(header.id)
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } }

function withSession(contents, use) {
  return withFixture({ [filename]: contents }, (sessionsDir) => {
    return use((command) => runUsage({ sessionId: header.id, sessionsDir, ...command }), join(sessionsDir, filename))
  })
}

async function observeFiles(observe, use) {
  const original = fs.open
  fs.open = async (path, ...options) => {
    const handle = await original(path, ...options)
    observe(path, handle)
    return handle
  }
  syncBuiltinESMExports()
  try {
    return await use()
  } finally {
    fs.open = original
    syncBuiltinESMExports()
  }
}

test('counts prelude and model requests chronologically, preserves zero and omits ancillary usage', async () => {
  const before = message('before', null, 'assistant', { usage: zero, durationMs: 0 })
  const user = message('u1', 'before', 'user', { content: 'SYNTHETIC PRIVATE prompt' })
  const a1 = message('a1', 'u1', 'assistant', {
    provider: 'fixture-provider', model: 'alias', responseModel: 'actual-model', stopReason: 'toolUse',
    usage: { input: 3, output: 2, cacheRead: 6, cacheWrite: 4, totalTokens: 17, cost: { total: 0.25 } },
    content: [{ type: 'text', text: 'SYNTHETIC PRIVATE reply' }],
  })
  const tool = message('tool', 'a1', 'toolResult', { usage: { ...zero, input: 1000 }, content: 'SYNTHETIC PRIVATE tool' })
  const summary = { type: 'compaction', id: 'comp', parentId: 'tool', firstKeptEntryId: 'a1', usage: { ...zero, input: 1000 } }
  const standalone = { type: 'usage', id: 'usage', parentId: 'comp', usage: { ...zero, input: 1000 } }
  const a2 = message('a2', 'usage', 'assistant', { usage: { ...zero, output: 4, cacheRead: 3 } })
  const user2 = message('u2', 'a2', 'user')
  await withSession(jsonl(header, before, user, a1, tool, summary, standalone, a2, user2), async (run) => {
    const report = await run({ action: 'report' })
    assert.deepEqual(report.usage, { input: 3, output: 6, cacheRead: 9, cacheWrite: 4, total: 24, cost: 0.25 })
    assert.equal(report.partial, false)
    assert.equal(report.turnCount, 2)
    assert.equal(report.requestCount, 3)
    assert.equal(report.measuredRequests, 3)
    assert.deepEqual(report.turns.map(({ number, requestCount }) => [number, requestCount]), [[2, 0], [1, 2], [0, 1]])

    const page = await run({ action: 'requests', turnId: report.turns[1].id, snapshot: report.snapshot })
    assert.deepEqual(page.requests.map(({ id, usage }) => [id, usage.total]), [['a1', 17], ['a2', 7]])
    assert.equal(page.requests[0].model, 'actual-model')
    assert.equal(page.requests[0].stopReason, 'toolUse')
    const prelude = await run({ action: 'requests', turnId: report.turns[2].id, snapshot: report.snapshot })
    assert.equal(prelude.requests[0].usage.total, 0)
    assert.equal(prelude.requests[0].durationMs, 0)
    assert.equal(prelude.requests[0].at, 0)
    assert.equal(report.turns[1].promptPreview, 'SYNTHETIC PRIVATE prompt')
    assert.equal(report.turns[1].answerPreview, 'SYNTHETIC PRIVATE reply')
    assert.equal(page.requests[0].outputPreview, 'SYNTHETIC PRIVATE reply')
    assert.equal(JSON.stringify({ report, page, prelude }).includes('SYNTHETIC PRIVATE tool'), false)
  })
})

test('groups active model totals using the same measurements as the full report', async () => {
  const rows = [
    { provider: 'p', model: 'old', responseModel: 'm', usage: { ...zero, input: 1, cacheRead: 2, totalTokens: 10 } },
    { provider: 'p', model: 'm', usage: { ...zero, output: 5, cacheWrite: 5, cost: { total: 0.25 } } },
    { provider: 'q', model: 'm', usage: { ...zero, input: 20 } },
    { model: 'm', usage: { ...zero, input: 20 } },
    { provider: 'm', usage: { ...zero, input: 20 } },
    { usage: zero },
  ]
  const entries = rows.map((row, i) => message(`a${i}`, i ? `a${i - 1}` : 'u1', 'assistant', row))
  const session = [header, message('u1', null, 'user'),
    message('off-branch', 'u1', 'assistant', { provider: 'other', usage: { ...zero, input: 999 } }), ...entries]
  await withSession(jsonl(...session), async (run) => {
    const report = await run({ action: 'report' })
    assert.equal(report.version, 3)
    assert.deepEqual(report.models.map(({ key }) => key), ['p/m', 'm', 'm/', 'q/m', 'unknown'])
    assert.deepEqual(report.models[0], {
      key: 'p/m', provider: 'p', model: 'm', requestCount: 2, measuredRequests: 2,
      usage: { input: 1, output: 5, cacheRead: 2, cacheWrite: 5, total: 20, cost: 0.25 },
    })
    assert.equal(report.models[1].provider, null)
    assert.equal(report.models[2].model, null)
    assert.equal(report.models.at(-1).usage.total, 0)
    for (const field of Object.keys(report.usage)) {
      assert.equal(report.models.reduce((sum, row) => sum + row.usage[field], 0), report.usage[field])
    }
    for (const field of ['requestCount', 'measuredRequests']) {
      assert.equal(report.models.reduce((sum, row) => sum + row[field], 0), report[field])
    }
  })
  await withSession(jsonl(...session, message('missing', 'a5', 'assistant', { usage: { input: 0 } })), async (run) => {
    const report = await run({ action: 'report' })
    assert.equal(report.usage.total, null)
    const unknown = report.models.at(-1)
    assert.deepEqual(unknown, {
      key: 'unknown', provider: null, model: null, requestCount: 2, measuredRequests: 1,
      usage: { input: 0, output: null, cacheRead: null, cacheWrite: null, total: null, cost: null },
    })
  })
})

test('reports complete token totals even when a model has no recorded cost', async () => {
  const unpriced = { input: 3, output: 2, cacheRead: 1, cacheWrite: 0, totalTokens: 6 }
  await withSession(jsonl(header, message('u1', null, 'user'),
    message('a1', 'u1', 'assistant', { model: 'unpriced', usage: unpriced }),
    message('a2', 'a1', 'assistant', { model: 'zero-cost', usage: { ...zero, input: 2 } }),
  ), async (run) => {
    const report = await run({ action: 'report' })
    assert.equal(report.partial, false)
    assert.deepEqual(report.usage, { input: 5, output: 2, cacheRead: 1, cacheWrite: 0, total: 8, cost: null })
    assert.deepEqual(report.turns[0].usage, report.usage)
    assert.deepEqual(report.models.map(({ key, usage }) => [key, usage.total, usage.cost]), [
      ['unpriced', 6, null], ['zero-cost', 2, 0],
    ])
  })
})

test('skips blank entry IDs and treats blank model and provider names as missing', async () => {
  await withSession(jsonl(header, message('u1', null, 'user'),
    message('   ', 'u1', 'assistant', { model: 'skipped', usage: zero }),
    message('a1', 'u1', 'assistant', { model: '   ', provider: '   ', usage: zero, content: '   ' }),
  ), async (run) => {
    const report = await run({ action: 'report' })
    assert.equal(report.partial, true)
    assert.deepEqual(report.models.map(({ key }) => key), ['unknown'])
    const scope = { turnId: report.turns[0].id, snapshot: report.snapshot }
    const { requests } = await run({ action: 'requests', ...scope })
    assert.deepEqual(requests.map(({ id, model, provider, outputPreview }) => [id, model, provider, outputPreview]), [
      ['a1', null, null, null],
    ])
    const { blocks } = await run({ action: 'content', ...scope, requestId: 'a1' })
    assert.equal(blocks[0].text, '   ')
  })
})

test('provides bounded previews and expands only recorded active-branch content', async () => {
  const prompt = '  Fixture\n\tquestion  '
  const answer = ' 😀'.repeat(130) + '\nONLY_IN_FULL_TEXT'
  const toolCalls = Array.from({ length: 14 }, (_, i) => ({
    type: 'toolCall', name: `tool${i}`, id: `call${i}`, arguments: { abc: i },
  }))
  await withSession(jsonl(header,
    message('u1', null, 'user', { content: [{ type: 'text', text: prompt }, { type: 'image', data: 'HIDDEN_IMAGE' }] }),
    message('off-branch', 'u1', 'assistant', { content: 'HIDDEN_BRANCH' }),
    message('a1', 'u1', 'assistant', { content: [
      { type: 'thinking', thinking: '  HIDDEN_THOUGHT\n' },
      { type: 'text', text: 'first output\n' },
      { type: 'text', text: '  second  ' }, ...toolCalls,
    ] }),
    message('r1', 'a1', 'toolResult', { toolName: 'tool1', toolCallId: 'call1', content: [{ type: 'text', text: '  HIDDEN_RESULT\n' }] }),
    message('r2', 'r1', 'toolResult', { toolCallId: 'unmatched', content: 'unattributed result' }),
    { type: 'compaction', id: 'sum', parentId: 'r2', summary: 'HIDDEN_SUMMARY' },
    message('sys', 'sum', 'system', { content: 'HIDDEN_SYSTEM' }),
    message('a2', 'sys', 'assistant', { content: answer }),
    message('u2', 'a2', 'user', { content: [{ type: 'image', data: 'HIDDEN_IMAGE' }] }),
  ), async (run) => {
    const report = await run({ action: 'report' })
    const { snapshot } = report
    const [imageTurn, turn] = report.turns
    assert.equal(imageTurn.hasContent, false)
    assert.equal(turn.promptPreview, 'Fixture question')
    assert.ok(turn.hasContent && turn.answerPreview.length <= 160)
    const query = { snapshot, turnId: turn.id }
    const { requests } = await run({ action: 'requests', ...query })
    assert.equal(requests[0].outputPreview, 'first output second')
    assert.deepEqual(requests[0].toolCalls, toolCalls.slice(0, 12).map(({ name }) => name))
    assert.equal(requests[1].hasContent, true)
    assert.ok(requests[1].outputPreview.length <= 140)
    const collapsed = JSON.stringify({ report, requests })
    assert.doesNotMatch(collapsed, /HIDDEN_|ONLY_IN_FULL_TEXT/)
    const all = await run({ action: 'content', ...query })
    assert.equal(all.snapshot, snapshot)
    assert.equal(all.requestId, null)
    assert.equal(all.truncated, false)
    assert.deepEqual(all.blocks.map(({ kind }) => kind), [
      'user', 'thinking', 'thinking', 'thinking', ...toolCalls.map(() => 'tool_call'), 'assistant',
    ])
    assert.equal(all.blocks[0].text, prompt)
    assert.equal(all.blocks.at(-1).text, answer)
    assert.doesNotMatch(JSON.stringify(all), /HIDDEN_(SYSTEM|SUMMARY|BRANCH|IMAGE)/)
    const one = await run({ action: 'content', ...query, requestId: 'a1' })
    assert.equal(one.requestId, 'a1')
    assert.deepEqual(one.blocks[3], { kind: 'tool_call', label: 'tool0', text: '{"abc":0}', truncated: false })
    assert.deepEqual(one.blocks.at(-1), { kind: 'tool_result', label: 'tool1', text: '  HIDDEN_RESULT\n', truncated: false })
    assert.equal(one.blocks.length, 1 + 2 + toolCalls.length + 1)
    assert.deepEqual((await run({ action: 'content', snapshot, turnId: imageTurn.id })).blocks, [])
    await assert.rejects(run({ action: 'content', turnId: turn.id }), { code: 'invalid_params' })
    await assert.rejects(run({ action: 'content', ...query, requestId: '' }), { code: 'invalid_params' })
    await assert.rejects(run({ action: 'content', ...query, requestId: 'off-branch' }), { reason: 'request_not_found' })
    await assert.rejects(run({ action: 'content', ...query, turnId: imageTurn.id, requestId: 'a1' }), { reason: 'request_not_found' })
  })
})

test('turn content summarizes tool steps and preserves user prompt and final answer on long turns', async () => {
  const entries = [header, message('u1', null, 'user', { content: '请帮我排查远端插件问题' })]
  let prev = 'u1'
  for (let i = 0; i < 16; i++) {
    const aid = `a${i}`
    const cid = `call-${i}`
    const rid = `r${i}`
    entries.push(message(aid, prev, 'assistant', {
      content: [
        { type: 'thinking', thinking: `第 ${i + 1} 步推理：` + '思'.repeat(800) },
        { type: 'toolCall', id: cid, name: i % 2 === 0 ? 'read' : 'edit', arguments: { path: `/repo/src/file-${i}.ts` } },
      ],
    }))
    entries.push(message(rid, aid, 'toolResult', {
      toolCallId: cid, toolName: i % 2 === 0 ? 'read' : 'edit', isError: i === 3,
      content: [{ type: 'text', text: 'HUGE_RAW_TOOL_OUTPUT_'.repeat(300) }],
    }))
    prev = rid
  }
  entries.push(message('a-final', prev, 'assistant', {
    content: [{ type: 'text', text: '最终回复：已经修好并验证通过。' }],
  }))
  await withSession(jsonl(...entries), async (run) => {
    const { snapshot, turns } = await run({ action: 'report' })
    const res = await run({ action: 'content', turnId: turns[0].id, snapshot })
    assert.equal(res.blocks[0].kind, 'user')
    assert.equal(res.blocks[0].text, '请帮我排查远端插件问题')
    assert.equal(res.blocks.at(-1).kind, 'assistant')
    assert.equal(res.blocks.at(-1).text, '最终回复：已经修好并验证通过。')
    assert.ok(res.blocks.some((b) => b.kind === 'tool_call' && b.text === '读取了 file-0.ts'))
    assert.ok(res.blocks.some((b) => b.kind === 'tool_call' && b.text === '编辑了 file-3.ts · 失败'))
    assert.ok(!res.blocks.some((b) => b.kind === 'tool_result'))
    assert.doesNotMatch(JSON.stringify(res), /HUGE_RAW_TOOL_OUTPUT_/)
  })
})

test('caps UTF-8 blocks, serialized content size and block count', async () => {
  for (const parts of [
    Array.from({ length: 20 }, () => ({ type: 'text', text: '中'.repeat(CONTENT_BLOCK_BYTES / 3 + 1) + 'tail' })),
    Array.from({ length: 5 }, () => ({ type: 'text', text: '\0'.repeat(CONTENT_BLOCK_BYTES) })),
    Array.from({ length: CONTENT_BLOCK_LIMIT + 1 }, () => ({ type: 'text', text: 'tiny' })),
  ]) {
    await withSession(jsonl(header, message('u1', null, 'user', { content: parts })), async (run) => {
      const { snapshot, turns } = await run({ action: 'report' })
      const result = await run({ action: 'content', turnId: turns[0].id, snapshot })
      assert.ok(result.truncated)
      assert.ok(result.blocks.length > 0 && result.blocks.length < parts.length)
      assert.ok(result.blocks.length <= CONTENT_BLOCK_LIMIT)
      assert.ok(Buffer.byteLength(JSON.stringify(result)) <= CONTENT_RESPONSE_BYTES)
      for (const [i, block] of result.blocks.entries()) {
        assert.ok(Buffer.byteLength(block.text) <= CONTENT_BLOCK_BYTES)
        assert.ok(parts[i].text.startsWith(block.text))
        assert.equal(block.truncated, block.text !== parts[i].text)
      }
    })
  }
})

test('normalizes a Pi UUID or strict Pi session path without treating a filename as a path', () => {
  assert.equal(normalizePiSessionId(header.id), header.id)
  assert.equal(normalizePiSessionId(`/fixture/${filename}`), header.id)
  assert.equal(normalizePiSessionId(`C:\\fixture\\${filename}`), header.id)
  for (const value of [filename, `/fixture/${filename}.bak`, `/fixture/${header.id}.jsonl`,
    `/fixture/${sessionFilename(header.id, '2026-02-30T00-00-00-000Z')}`, null]) {
    assert.equal(normalizePiSessionId(value), null)
  }
})

test('selects the persisted branch, ignores a duplicate stale leaf, and flags a half-written line', async () => {
  const u1 = message('u1', null, 'user')
  const old = message('old', 'u1', 'assistant', { usage: { ...zero, input: 900 } })
  const newBranch = message('new', 'u1', 'assistant', { usage: { ...zero, input: 12 } })
  const fragment = '{"type":"message","id":"unwritten","message":{"role":"assistant","content":"PRIVATE'
  await withSession(jsonl(header, u1, old, newBranch, old) + fragment, async (run) => {
    const report = await run({ action: 'report' })
    assert.equal(report.partial, true)
    assert.equal(report.requestCount, 1)
    assert.equal(report.usage.total, 12)
    const page = await run({ action: 'requests', turnId: report.turns[0].id, snapshot: report.snapshot })
    assert.deepEqual(page.requests.map(({ id }) => id), ['new'])
  })
  await withSession(jsonl(header, u1, old, newBranch, { ...newBranch, parentId: 'old' }), async (run) => {
    assert.equal((await run({ action: 'report' })).partial, true)
    assert.equal((await run({ action: 'report' })).usage.input, 12)
  })
})

test('marks missing metrics by field and keeps assistant entries without usage', async () => {
  const u1 = message('u1', null, 'user')
  const a1 = message('a1', 'u1', 'assistant', { usage: { input: 0, output: 7, totalTokens: 7 } })
  const a2 = message('a2', 'a1', 'assistant', { usage: { input: 0, output: 3, cacheRead: 0, cost: { total: 0.5 } } })
  const u2 = message('u2', 'a2', 'user')
  const a3 = message('a3', 'u2', 'assistant', { stopReason: 'error', errorMessage: 'SYNTHETIC PRIVATE error' })
  // Pi logs may end with a fully written entry whose newline is not flushed yet.
  await withSession(jsonl(header, u1, a1, a2, u2, a3).trimEnd(), async (run) => {
    const report = await run({ action: 'report' })
    assert.equal(report.partial, true)
    assert.equal(report.requestCount, 3)
    assert.equal(report.measuredRequests, 1)
    assert.deepEqual(report.turns[1].usage, { input: 0, output: 10, cacheRead: null, cacheWrite: null, total: null, cost: null })
    assert.equal(report.usage.total, null)
    assert.equal(report.usage.cost, null)
    const page = await run({ action: 'requests', turnId: report.turns[0].id, snapshot: report.snapshot })
    assert.equal(page.requests[0].stopReason, 'error')
    assert.equal(page.requests[0].usage.total, null)
    assert.equal(JSON.stringify(page).includes('SYNTHETIC PRIVATE'), false)
  })
})

test('reads legacy linear logs and flags cycles or missing tree parents', async () => {
  await withSession(jsonl({ ...header, version: 1 },
    { type: 'message', message: { role: 'user' } },
    { type: 'message', message: { role: 'assistant', usage: { ...zero, input: 22 } } },
  ), async (run) => {
    const report = await run({ action: 'report' })
    assert.equal(report.usage.total, 22)
    assert.equal(report.partial, false)
    assert.equal((await run({ action: 'requests', turnId: report.turns[0].id, snapshot: report.snapshot })).requests.length, 1)
  })
  for (const parentId of ['missing', 'a1']) {
    await withSession(jsonl(header, message('a1', parentId, 'assistant', { usage: zero })), async (run) => {
      const report = await run({ action: 'report' })
      assert.equal(report.partial, true)
      assert.equal(report.requestCount, 1)
    })
  }
})

test('pages newest turns and chronological requests, keeping session totals across pages', async () => {
  const laterTurns = Array.from({ length: TURN_LIMIT + 1 }, (_, i) =>
    message(`u${i + 1}`, i === 0 ? `a${REQUEST_LIMIT}` : `u${i}`, 'user'))
  const requests = Array.from({ length: REQUEST_LIMIT + 1 }, (_, i) =>
    message(`a${i}`, i === 0 ? 'u0' : `a${i - 1}`, 'assistant', { usage: { ...zero, input: 1 } }))
  await withSession(jsonl(header, message('u0', null, 'user'), ...requests, ...laterTurns), async (run) => {
    const first = await run({ action: 'report' })
    const { snapshot } = first
    const last = await run({ action: 'report', offset: first.turns.length, snapshot })
    assert.match(snapshot, /^[\w.-]{1,128}$/u)
    assert.equal(last.snapshot, snapshot)
    assert.equal(first.turns.length, TURN_LIMIT)
    assert.equal(first.hasOlder, true)
    assert.equal(last.hasOlder, false)
    assert.equal(last.usage.total, REQUEST_LIMIT + 1)
    assert.deepEqual(last.models, first.models)
    assert.deepEqual(last.turns.map(({ number }) => number), [2, 1])
    const turnId = last.turns[1].id
    const firstRequests = await run({ action: 'requests', turnId, snapshot })
    const lastRequests = await run({ action: 'requests', turnId, offset: firstRequests.requests.length, snapshot })
    assert.equal(lastRequests.sessionId, header.id)
    assert.equal(lastRequests.turnId, turnId)
    assert.equal(lastRequests.snapshot, snapshot)
    assert.equal(firstRequests.hasMore, true)
    assert.equal(firstRequests.requests[0].id, 'a0')
    assert.equal(lastRequests.hasMore, false)
    assert.deepEqual(lastRequests.requests.map(({ id }) => id), [`a${REQUEST_LIMIT}`])
    await assert.rejects(run({ action: 'requests', turnId: 'bad-id', snapshot }), { reason: 'turn_not_found' })
    await assert.rejects(run({ action: 'requests', turnId }), { code: 'invalid_params' })
    await assert.rejects(run({ action: 'report', offset: 1 }), { code: 'invalid_params' })
    await assert.rejects(run({ action: 'report', offset: 1, snapshot: 'x'.repeat(129) }), { code: 'invalid_params' })
    await assert.rejects(run({ action: 'report', offset: -1 }), { code: 'invalid_params' })
  })
})

test('rejects report and request pages from a previous persisted branch', async () => {
  const entries = Array.from({ length: TURN_LIMIT + 2 }, (_, index) => [
    message(`u${index}`, index ? `a${index - 1}` : null, 'user'),
    message(`a${index}`, `u${index}`, 'assistant', { usage: { ...zero, input: 1 } }),
  ]).flat()
  await withSession(jsonl(header, ...entries), async (run, path) => {
    const first = await run({ action: 'report' })
    const { snapshot } = first
    const turnId = first.turns[0].id
    await appendFile(path, jsonl(
      message('fork-user', 'a0', 'user'),
      message('fork-answer', 'fork-user', 'assistant', { usage: { ...zero, input: 9 } }),
    ))
    await assert.rejects(run({ action: 'report', offset: first.turns.length, snapshot }), { code: 'stale_snapshot' })
    await assert.rejects(run({ action: 'requests', turnId, snapshot }), { code: 'stale_snapshot' })
    await assert.rejects(run({ action: 'content', turnId, snapshot }), { code: 'stale_snapshot' })
    const refreshed = await run({ action: 'report' })
    assert.notEqual(refreshed.snapshot, snapshot)
    assert.equal(refreshed.turnCount, 2)
    assert.equal(refreshed.usage.total, 10)
  })
})

test('invalidates the snapshot on replacement even with identical bytes and mtime', async () => {
  const contents = jsonl(header, message('u1', null, 'user'))
  await withSession(contents, async (run, path) => {
    await utimes(path, 1, 1)
    const first = await run({ action: 'report' })
    const replacement = `${path}.replacement`
    await writeFile(replacement, contents)
    await utimes(replacement, 1, 1)
    await rename(replacement, path)
    await assert.rejects(run({ action: 'report', offset: 1, snapshot: first.snapshot }), { code: 'stale_snapshot' })
    assert.notEqual((await run({ action: 'report' })).snapshot, first.snapshot)
  })
})

test('refuses appends during a page read', async () => {
  const user = message('u1', null, 'user')
  const answer = message('a1', 'u1', 'assistant', { usage: zero })
  await withSession(jsonl(header, user, answer), async (run, path) => {
    const report = await run({ action: 'report' })
    let changed = false
    await observeFiles((_path, handle) => {
      const read = handle.read.bind(handle)
      handle.read = async (buffer, offset, length, position) => {
        const result = await read(buffer, offset, length, position)
        if (position === 0 && length > 128 && !changed) {
          changed = true
          await appendFile(path, jsonl(message('new-root', null, 'user')))
        }
        return result
      }
    }, async () => {
      await assert.rejects(run({
        action: 'requests', turnId: report.turns[0].id, snapshot: report.snapshot,
      }), { code: 'stale_snapshot' })
    })
    assert.equal(changed, true)
    assert.equal((await run({ action: 'report' })).turns[0].id, 'user:new-root')
  })
})

test('detects a replacement during a page read without renaming an open file', async () => {
  const user = message('u1', null, 'user')
  const answer = message('a1', 'u1', 'assistant', { usage: zero })
  await withSession(jsonl(header, user, answer), async (run, path) => {
    const report = await run({ action: 'report' })
    const replacement = `${path}.replacement`
    await writeFile(replacement, jsonl(header, user, answer))
    let changed = false
    const original = fs.lstat
    fs.lstat = (target, ...args) => original(target === path && changed ? replacement : target, ...args)
    syncBuiltinESMExports()
    try {
      await observeFiles((_path, handle) => {
        const read = handle.read.bind(handle)
        handle.read = async (buffer, offset, length, position) => {
          const result = await read(buffer, offset, length, position)
          if (position === 0 && length > 128 && !changed) changed = true
          return result
        }
      }, async () => {
        await assert.rejects(run({ action: 'requests', turnId: report.turns[0].id, snapshot: report.snapshot }), { code: 'stale_snapshot' })
      })
      assert.equal(changed, true)
    } finally {
      fs.lstat = original
      syncBuiltinESMExports()
    }
  })
})

test('never opens ordinary JSONL logs or scans unrelated directories', async () => {
  const validPath = `--mock--/${filename}`
  const lookalike = sessionFilename(fixtureSessionId)
  const decoy = jsonl({ type: 'session_meta' }, { content: 'synthetic'.repeat(2500) })
  await withFixture({
    [validPath]: jsonl(header),
    [lookalike]: decoy,
    'codex.jsonl': decoy,
    '--mock--/claude.jsonl': decoy,
    [`other/${sessionFilename(fixtureSessionId)}`]: fixtureSession,
    [sessionFilename(header.id, '2026-02-30T00-00-00-000Z')]: decoy,
    [sessionFilename('custom-id')]: jsonl({ ...header, id: 'custom-id' }),
  }, async (sessionsDir) => {
    const opened = []
    const reads = []
    await observeFiles((path, handle) => {
      opened.push(path)
      const read = handle.read.bind(handle)
      handle.read = (buffer, offset, length, position) => {
        if (path === join(sessionsDir, lookalike)) reads.push({ length, position })
        return read(buffer, offset, length, position)
      }
    }, async () => {
      const list = await runUsage({ action: 'sessions', sessionsDir })
      const report = await runUsage({ action: 'report', sessionsDir, sessionId: header.id })
      assert.deepEqual(list.sessions.map(({ id }) => id), [report.sessionId])
      assert.equal(list.truncated, false)
    })
    assert.deepEqual(new Set(opened), new Set([join(sessionsDir, validPath), join(sessionsDir, lookalike)]))
    assert.deepEqual(reads, [{ length: 128, position: 0 }])
  })
})

test('caps the session list and requires header IDs for exact matches', async () => {
  const files = Object.fromEntries(Array.from({ length: SESSION_LIMIT + 2 }, (_, i) => {
    const id = `00000000-0000-4000-8000-${i.toString(16).padStart(12, '0')}`
    return [`--mock--/${sessionFilename(id)}`, jsonl({ ...header, id })]
  }))
  files[sessionFilename(header.id, '2026-11-26T00-00-00-000Z')] = jsonl({ ...header, id: 'other-id' })
  files[filename] = jsonl(header)
  await withFixture(files, async (sessionsDir) => {
    await utimes(join(sessionsDir, filename), 1, 1)
    const list = await runUsage({ action: 'sessions', sessionsDir })
    assert.equal(list.truncated, true)
    assert.equal(list.sessions.length, SESSION_LIMIT)
    assert.equal(list.sessions.some(({ id }) => id === header.id), false)
    const matched = await runUsage({ action: 'sessions', sessionsDir }, { sessionIds: new Set([header.id]) })
    assert.deepEqual(matched.sessions.map(({ id }) => id), [header.id])
    const report = await runUsage({ action: 'report', sessionsDir, sessionId: header.id })
    assert.equal(report.sessionId, header.id)
    assert.equal(report.partial, false)
    await assert.rejects(runUsage({ action: 'report', sessionsDir, sessionId: 'fixture' }), { reason: 'session_not_found' })
  })
})

test('uses the same newest copy for a session listed under multiple filenames', async () => {
  const older = sessionFilename(header.id, '2026-11-26T00-00-00-000Z')
  await withFixture({
    [older]: jsonl(header),
    [filename]: jsonl(header,
      { type: 'session_info', id: 'name', parentId: null, name: 'Newest copy' },
      message('a1', 'name', 'assistant', { usage: { ...zero, input: 8 } }),
    ),
  }, async (sessionsDir) => {
    await utimes(join(sessionsDir, older), 1, 1)
    const list = await runUsage({ action: 'sessions', sessionsDir })
    assert.equal(list.sessions.length, 1)
    assert.equal(list.sessions[0].title, 'Newest copy')
    const report = await runUsage({ action: 'report', sessionsDir, sessionId: header.id })
    assert.equal(report.usage.total, 8)
  })
})

test('skips oversized lines and recovers at the next complete JSONL record', async () => {
  const large = message('oversized', null, 'toolResult', { content: 'x'.repeat(8 * 1024 * 1024) })
  const next = message('after', null, 'assistant', { usage: { ...zero, input: 9 } })
  await withSession(jsonl(header, large, next), async (run) => {
    const report = await run({ action: 'report' })
    assert.equal(report.partial, true)
    assert.equal(report.usage.total, 9)
    assert.equal(report.requestCount, 1)
  })
  await withSession(jsonl(header, next, large), async (run) => {
    await assert.rejects(run({ action: 'report' }), { code: 'branch_undetermined' })
  })
})

test('refuses the active branch if byte or entry limits hide later records', async () => {
  const current = jsonl(header, message('u1', null, 'user'), message('a1', 'u1', 'assistant', {
    usage: { ...zero, input: 19 },
  }))
  const later = jsonl(message('a2', 'u1', 'assistant', { usage: { ...zero, input: 1 } }))
  await withSession(current, async (run, path) => {
    const initial = await run({ action: 'report' })
    await truncate(path, 64 * 1024 * 1024)
    await appendFile(path, `\n${later}`)
    await assert.rejects(run({ action: 'report' }), { code: 'branch_undetermined', message: /无法确认活动分支/u })
    await assert.rejects(run({
      action: 'requests', turnId: initial.turns[0].id, snapshot: initial.snapshot,
    }), { code: 'stale_snapshot' })
  })
  const fillers = '{"type":"thinking_level_change","id":"filler","parentId":"a1"}\n'.repeat(99_998)
  await withSession(current + fillers + later, async (run) => {
    await assert.rejects(run({ action: 'report' }), { code: 'branch_undetermined' })
  })
})

test('refuses the active branch when the file reader returns a short read', async () => {
  const user = message('u1', null, 'user')
  const answer = message('a1', 'u1', 'assistant', { usage: zero, content: 'x'.repeat(70_000) })
  await withSession(jsonl(header, user, answer), async (run) => {
    const report = await run({ action: 'report' })
    await observeFiles((_path, handle) => {
      const read = handle.read.bind(handle)
      handle.read = (buffer, offset, length, position) => (
        position >= 64 * 1024 ? { bytesRead: 0 } : read(buffer, offset, length, position)
      )
    }, async () => {
      await assert.rejects(run({ action: 'report' }), { code: 'branch_undetermined' })
      for (const action of ['requests', 'content']) {
        await assert.rejects(run({
          action, turnId: report.turns[0].id, snapshot: report.snapshot,
        }), { code: 'branch_undetermined' })
      }
    })
  })
})

test('finds the title behind a long tool entry and honors a newer title', async () => {
  const title = { type: 'session_info', id: 'name', parentId: null, name: '合成标题' }
  await withFixture({ [filename]: jsonl(header, title) }, async (sessionsDir) => {
    const args = { action: 'sessions', sessionsDir }
    const path = join(sessionsDir, filename)
    assert.equal((await runUsage(args)).sessions[0].title, title.name)
    await appendFile(path, jsonl(message('long-tool', 'name', 'toolResult', { content: 'session_info'.repeat(7500) })))
    assert.equal((await runUsage(args)).sessions[0].title, title.name)
    await appendFile(path, JSON.stringify({ ...title, id: 'rename', parentId: 'long-tool', name: '更新标题' }))
    assert.equal((await runUsage(args)).sessions[0].title, '更新标题')
  })
})

test('resolves Pi directory configuration with an explicit override taking priority', async () => {
  await withFixture({
    'agent/settings.json': '{}',
    [`configured/${sessionFilename(fixtureSessionId)}`]: fixtureSession,
    [`override/${filename}`]: jsonl(header),
  }, async (root) => {
    const agent = 'PI_CODING_AGENT_DIR', sessions = 'PI_CODING_AGENT_SESSION_DIR'
    const saved = { [agent]: process.env[agent], [sessions]: process.env[sessions] }
    const configured = join(root, 'configured')
    await writeFile(join(root, 'agent', 'settings.json'), JSON.stringify({ sessionDir: configured }))
    try {
      process.env[agent] = join(root, 'agent')
      delete process.env[sessions]
      assert.equal((await runUsage({ action: 'sessions' })).sessions[0].id, fixtureSessionId)
      process.env[sessions] = join(root, 'override')
      assert.equal((await runUsage({ action: 'sessions' })).sessions[0].id, header.id)
      assert.equal((await runUsage({ action: 'sessions', sessionsDir: configured })).sessions[0].id, fixtureSessionId)
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
})

test('uses the first and latest user prompts, with bounded plain text and active branch count', async () => {
  const user = message('u1', null, 'user', { content: [
    { type: 'text', text: '   First\n\t prompt ' }, { type: 'image', data: 'excluded' },
    { type: 'text', text: '😀'.repeat(90) },
  ] })
  const last = message('u3', 'u1', 'user', { content: '   latest\n question  ' })
  await withSession(jsonl(header, user, message('u2', 'u1', 'user', { content: 'off branch' }), last), async (run) => {
    const [{ title, lastPrompt, turnCount }] = (await run({ action: 'sessions' })).sessions
    assert.equal(title, 'First prompt ' + '😀'.repeat(67))
    assert.equal([...title].length, 80)
    assert.equal(lastPrompt, 'latest question')
    assert.equal(turnCount, 2)
  })
})

test('uses the full title fallback ladder and suppresses single-turn or equal subtitles', async () => {
  const first = message('u1', null, 'user', { content: 'first' })
  const next = message('u2', 'u1', 'user', { content: 'second' })
  const title = { type: 'session_info', id: 'name', parentId: 'u2', name: 'renamed' }
  const named = { ...header, name: 'header name' }
  for (const [records, expected] of [
    [[named, first, next, title], ['renamed', 'second', 2]],
    [[named, first, next, { ...title, name: '   ' }], ['header name', 'second', 2]],
    [[named, first], ['header name', null, 1]],
    [[header, first, { ...next, message: first.message }], ['first', null, 2]],
    [[header, first, { ...next, message: { role: 'user', content: [{ type: 'image', data: 'no text' }] } }], ['first', null, 2]],
    [[header], [`Pi · ${header.id.slice(0, 8)}`, null, 0]],
    [[header, { ...first, parentId: 'missing' }], ['first', null, null]],
  ]) {
    await withSession(jsonl(...records), async (run) => {
      const [{ title, lastPrompt, turnCount }] = (await run({ action: 'sessions' })).sessions
      assert.deepEqual([title, lastPrompt, turnCount], expected)
    })
  }
})

test('large metadata reads only bounded head and tail, including a user entry split across chunks', async () => {
  const u1 = message('u1', null, 'user', { content: 'bounded first' })
  const u2 = message('u2', 'u1', 'user', { content: 'bounded latest 🐈 ' + ' '.repeat(70_000) })
  const records = jsonl(header, u1)
  await withSession(records, async (run, path) => {
    await truncate(path, 64 * 1024 * 1024)
    await appendFile(path, '\n' + jsonl(u2))
    let bytes = 0
    await observeFiles((_path, handle) => {
      const read = handle.read.bind(handle)
      handle.read = (buffer, offset, length, position) => {
        bytes += length
        return read(buffer, offset, length, position)
      }
    }, async () => {
      const [{ title, lastPrompt, turnCount }] = (await run({ action: 'sessions' })).sessions
      assert.deepEqual([title, lastPrompt, turnCount], ['bounded first', 'bounded latest 🐈', null])
    })
    assert.ok(bytes <= 1024 * 1024 + 64 * 1024 + 128)
  })
})

test('large metadata promotes the sole prompt after the head window unless the session has a name', async () => {
  const prelude = { type: 'custom', id: 'prelude', parentId: null, data: 'x'.repeat(270 * 1024) }
  const prompt = message('u1', 'prelude', 'user', { content: 'only question' })
  const rename = { type: 'session_info', id: 'name', parentId: 'u1' }
  for (const [records, expected] of [
    [[], ['only question', null, null]],
    [[{ ...rename, name: 'explicit title' }], ['explicit title', 'only question', null]],
    [[{ ...rename, name: 'only question' }], ['only question', null, null]],
  ]) {
    await withSession(jsonl(header, prelude, prompt, ...records), async (run) => {
      const [{ title, lastPrompt, turnCount }] = (await run({ action: 'sessions' })).sessions
      assert.deepEqual([title, lastPrompt, turnCount], expected)
    })
  }
})

test('bounds serialized request pages without losing rows and rejects unpageable oversized model totals', async () => {
  const size = (value) => Buffer.byteLength(JSON.stringify(value))
  const hugeLabel = '\ud800'.repeat(250)
  const tools = Array.from({ length: 12 }, (_, i) => ({ type: 'toolCall', name: hugeLabel + i }))
  const user = message('u', null, 'user')
  const requests = Array.from({ length: REQUEST_LIMIT }, (_, i) => message(`a${i}`, i ? `a${i - 1}` : 'u', 'assistant', {
    provider: hugeLabel, model: hugeLabel, stopReason: hugeLabel, content: tools, usage: zero,
  }))
  await withSession(jsonl(header, user, ...requests), async (run) => {
    const report = await run({ action: 'report' })
    assert.ok(size(report) <= RESPONSE_BYTES)
    const query = { action: 'requests', turnId: report.turns[0].id, snapshot: report.snapshot }
    const received = []
    let page
    do {
      page = await run({ ...query, offset: received.length })
      assert.ok(page.requests.length > 0 && size(page) <= RESPONSE_BYTES)
      received.push(...page.requests.map(({ id }) => id))
    } while (page.hasMore)
    assert.deepEqual(received, requests.map(({ id }) => id))
  })
  const models = Array.from({ length: 300 }, (_, i) => message(`a${i}`, i ? `a${i - 1}` : 'u', 'assistant', {
    provider: hugeLabel + i, model: hugeLabel, usage: zero,
  }))
  await withSession(jsonl(header, user, ...models), async (run) => {
    await assert.rejects(run({ action: 'report' }), { code: 'too_large' })
  })
})
