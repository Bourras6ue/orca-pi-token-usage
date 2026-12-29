import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

export function jsonl(...entries) {
  return `${entries.map((entry) => JSON.stringify(entry)).join('\n')}\n`
}

export function message(id, parentId, role, extra = {}) {
  return { type: 'message', id, parentId, message: { role, timestamp: 0, ...extra } }
}

export function sessionFilename(id, timestamp = '2026-11-27T00-00-00-000Z') {
  return `${timestamp}_${id}.jsonl`
}

export const fixtureSessionId = '019abab0-1292-7de0-8df2-24bb384642ab'
export const fixtureSession = jsonl(
  { type: 'session', version: 3, id: fixtureSessionId, cwd: '/fixture/project' },
  { type: 'session_info', id: 'name', parentId: null, name: 'Synthetic session' },
  message('u1', 'name', 'user', { content: 'SYNTHETIC PRIVATE PROMPT' }),
  message('a1', 'u1', 'assistant', {
    provider: 'test', model: 'model', stopReason: 'stop',
    usage: { input: 4, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 5, cost: { total: 0 } },
    content: 'SYNTHETIC PRIVATE ANSWER',
  }),
)

export async function withFixture(files, use) {
  const path = await mkdtemp(join(tmpdir(), 'orca-pi-usage-test-'))
  try {
    for (const [name, content] of Object.entries(files)) {
      const file = join(path, name)
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, content)
    }
    return await use(path)
  } finally {
    await rm(path, { recursive: true, force: true })
  }
}

export async function withTestEnv(key, value, use) {
  const previous = process.env[key]
  process.env[key] = value
  try {
    return await use()
  } finally {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  }
}

export async function withOrcaChatRecords(dir, records, use) {
  const sqlite = process.getBuiltinModule?.('node:sqlite')
  if (!sqlite) return // The plugin treats this SQLite module as optional on older Node versions.
  const db = new sqlite.DatabaseSync(join(dir, 'agent-session-domain.db'))
  try {
    db.exec('CREATE TABLE agent_session_records (session_id TEXT, record_json TEXT); ' +
      'CREATE TABLE agent_session_tabs (session_id TEXT)')
    const add = db.prepare('INSERT INTO agent_session_records VALUES (?, ?)')
    const openTab = db.prepare('INSERT INTO agent_session_tabs VALUES (?)')
    for (const [i, { nativeId, workspaceId, title, source = 'user', open = true, previousIds = [] }] of records.entries()) {
      const id = `chat-${i}`
      add.run(id, JSON.stringify({ schemaVersion: 2, provider: 'pi', location: { workspaceId }, conversationName: title,
        conversationNameSource: source, providerHandleChain: [...previousIds, nativeId].map((nativeId) => ({ handle: { agent: 'pi', nativeId } })) }))
      if (open) openTab.run(id)
    }
  } finally {
    db.close()
  }
  return withTestEnv('ORCA_USER_DATA_PATH', dir, use)
}

/** One file inside an existing fixture directory, for a mock that reads its mode per call. */
export async function writeFixtureFile(dir, name, content) {
  return writeFile(join(dir, name), content)
}

export async function waitForFixtureFile(dir, name, timeoutMs = 2000) {
  const file = join(dir, name)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try { return await readFile(file, 'utf8') } catch { await new Promise((resolve) => setTimeout(resolve, 10)) }
  }
  throw new Error(`timed out waiting for ${file}`)
}

export async function withMockOrca(script, use) {
  // Windows does not execute shebang scripts; Windows path resolution is covered separately.
  if (process.platform === 'win32') return
  return withFixture({ orca: `#!/usr/bin/env node\n${script}\n` }, async (dir) => {
    const path = join(dir, 'orca')
    await chmod(path, 0o700)
    return use(path, dir)
  })
}
