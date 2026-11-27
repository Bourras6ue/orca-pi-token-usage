import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, opendir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

export const VERSION = 3
export const RESPONSE_BYTES = 768 * 1024
export const SESSION_LIMIT = 80
export const TURN_LIMIT = 40
export const REQUEST_LIMIT = 80
export const PREVIEW_LIMIT = 160
export const OUTPUT_PREVIEW_LIMIT = 140
export const TOOL_CALL_LIMIT = 12
export const MODEL_KEY_LIMIT = 1025
export const CONTENT_BLOCK_LIMIT = 80
export const CONTENT_BLOCK_BYTES = 12 * 1024
export const CONTENT_RESPONSE_BYTES = 96 * 1024
const SCAN_LIMIT = 6000
const SESSION_BYTES = 64 * 1024 * 1024
export const ENTRY_LIMIT = 100_000
const LINE_BYTES = 8 * 1024 * 1024
const HEADER_BYTES = 16 * 1024
const HEADER_CHUNK_BYTES = 128
const CHUNK_BYTES = 64 * 1024
const METADATA_FULL_BYTES = 256 * 1024
const METADATA_TAIL_BYTES = 1024 * 1024
const PROMPT_TITLE_LIMIT = 80
const SETTINGS_BYTES = 128 * 1024
export const SNAPSHOT_LENGTH_LIMIT = 128
// Pi 1.6 uses UUIDv7, while older releases generated UUIDv4 session IDs.
const SESSION_FILENAME = /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})-(\d{3})Z_([a-f0-9]{8}-[a-f0-9]{4}-[47][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})\.jsonl$/u
const PRELUDE_ID = 'prelude'
const TOKEN_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite']
const USAGE_FIELDS = [...TOKEN_FIELDS, 'total', 'cost']
const ERROR_MESSAGES = new Map([
  ['invalid_request', 'Pi 用量请求无效。'],
  ['session_not_found', '在配置的 Pi 会话目录中找不到这个会话。'],
  ['session_scan_limit', '部分 Pi 会话文件未能扫描，未找到这个会话。'],
  ['turn_not_found', '当前保存的 Pi 会话分支中找不到这个轮次。'],
  ['request_not_found', '当前保存的 Pi 会话轮次中找不到这个请求。'],
  ['stale_snapshot', 'Pi 会话快照已失效，请刷新用量后重试。'],
  ['branch_undetermined', 'Pi 会话日志超过读取上限、读取不完整或记录格式异常，无法确认活动分支。'],
  ['too_large', 'Pi 用量响应超过大小上限。'],
  ['read_failed', '无法读取 Pi 会话目录或文件。'],
  ['cancelled', '已取消 Pi 用量读取。'],
])

export class UsageError extends Error {
  constructor(reason) {
    super(ERROR_MESSAGES.get(reason))
    this.reason = reason
    this.code = reason === 'invalid_request' ? 'invalid_params' :
      ['cancelled', 'stale_snapshot', 'branch_undetermined', 'too_large'].includes(reason) ? reason : 'action_failed'
  }
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
}

function text(value, maximum = 256) {
  return typeof value === 'string' && value.length <= maximum && value.trim().length > 0 &&
    !/[\u0000-\u001f\u007f-\u009f]/u.test(value) ? value : null
}

function numeric(value) {
  return Number.isFinite(value) && value >= 0 ? value : null
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null
}

function timestamp(value) {
  return numeric(value) ?? (text(value, 64) === null ? null : numeric(Date.parse(value)))
}

function jsonRecord(value) {
  try {
    return record(JSON.parse(value))
  } catch {
    return null
  }
}

export function decodeRequest(input) {
  const request = record(input)
  const action = request?.action
  const offset = request?.offset === undefined ? 0 : count(request.offset)
  const sessionsDir = request?.sessionsDir
  const snapshot = request?.snapshot
  const turnScoped = action === 'requests' || action === 'content'
  if (!['sessions', 'report', 'requests', 'content'].includes(action) || offset === null ||
      (sessionsDir !== undefined && sessionsDir !== '' && !text(sessionsDir, 4096)) ||
      (action !== 'sessions' && !text(request.sessionId)) ||
      (turnScoped && !text(request.turnId, 261)) ||
      (action === 'content' && request.requestId !== undefined && !text(request.requestId)) ||
      ((snapshot !== undefined || turnScoped || (action === 'report' && offset > 0)) &&
        !text(snapshot, SNAPSHOT_LENGTH_LIMIT))) {
    throw new UsageError('invalid_request')
  }
  return {
    action, offset, sessionsDir, sessionId: request.sessionId, turnId: request.turnId, snapshot,
    requestId: action === 'content' ? request.requestId : undefined,
  }
}

function expandDirectory(path) {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || (process.platform === 'win32' && path.startsWith('~\\'))) {
    return join(homedir(), path.slice(2))
  }
  return resolve(path)
}

async function readBytes(handle, position, size) {
  const buffer = Buffer.allocUnsafe(size)
  let filled = 0
  while (filled < size) {
    const { bytesRead } = await handle.read(buffer, filled, size - filled, position + filled)
    if (!bytesRead) break
    filled += bytesRead
  }
  return buffer.subarray(0, filled)
}

async function sessionsDirectory(override) {
  const configured = override || process.env.PI_CODING_AGENT_SESSION_DIR
  if (configured) return expandDirectory(configured)
  const agentDir = expandDirectory(process.env.PI_CODING_AGENT_DIR || join(homedir(), '.pi', 'agent'))
  try {
    const handle = await open(join(agentDir, 'settings.json'), constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const stats = await handle.stat()
      if (stats.isFile() && stats.size <= SETTINGS_BYTES) {
        const custom = text(jsonRecord((await readBytes(handle, 0, stats.size)).toString('utf8'))?.sessionDir, 4096)
        if (custom) return expandDirectory(custom)
      }
    } finally {
      await handle.close()
    }
  } catch {
    // A Pi configuration file is optional. No settings content reaches the caller.
  }
  return join(agentDir, 'sessions')
}

function namedSessionId(name) {
  const match = SESSION_FILENAME.exec(name)
  if (match?.[0] !== name) return null
  const [, hour, minute, second, milliseconds, id] = match
  const iso = `${hour}:${minute}:${second}.${milliseconds}Z`
  const time = Date.parse(iso)
  return Number.isFinite(time) && new Date(time).toISOString() === iso ? id : null
}

/** Orca reports terminal UUIDs and native-chat paths. Never read the reported path. */
export function normalizePiSessionId(raw) {
  if (typeof raw !== 'string' || /[\u0000-\u001f\u007f]/u.test(raw)) return null
  if (/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(raw)) return raw.toLowerCase()
  const separator = Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\'))
  return separator < 0 ? null : namedSessionId(raw.slice(separator + 1))
}

async function discoverFiles(root, signal) {
  const candidates = []
  const folders = [root]
  let examined = 0
  let truncated = false
  // Pi encodes default project folders as --<cwd>--. Custom roots may also store sessions directly.
  for (const folder of folders) {
    signal?.throwIfAborted()
    try {
      const directory = await opendir(folder)
      for await (const entry of directory) {
        signal?.throwIfAborted()
        if (++examined > SCAN_LIMIT) return { candidates, truncated: true }
        const { name } = entry
        if (entry.isDirectory() && folder === root && name.length >= 4 &&
            name.startsWith('--') && name.endsWith('--')) folders.push(join(folder, name))
        const id = entry.isFile() ? namedSessionId(name) : null
        if (id) candidates.push({ path: join(folder, name), id })
      }
    } catch (error) {
      if (signal?.aborted) throw error
      if (folder === root && error.code !== 'ENOENT') throw error
      if (folder !== root) truncated = true
    }
  }
  return { candidates, truncated }
}

async function withSessionFile(path, use) {
  const handle = await open(
    path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  )
  try {
    const stats = await handle.stat({ bigint: true })
    if (!stats.isFile()) throw new UsageError('read_failed')
    return await use(handle, stats)
  } finally {
    await handle.close()
  }
}

function sessionHeader(line, id) {
  const header = jsonRecord(line)
  return header?.type === 'session' && header.id === id ? header : null
}

async function readHeader(handle, size, id, signal) {
  const parts = []
  for (let position = 0; position < Math.min(HEADER_BYTES, size); position += HEADER_CHUNK_BYTES) {
    signal?.throwIfAborted()
    const length = Math.min(HEADER_CHUNK_BYTES, size - position)
    const chunk = await readBytes(handle, position, length)
    if (chunk.length !== length) throw new UsageError('read_failed')
    const newline = chunk.indexOf(10)
    parts.push(newline < 0 ? chunk : chunk.subarray(0, newline))
    if (newline >= 0 || position + length === size) {
      return sessionHeader(Buffer.concat(parts).toString('utf8'), id)
    }
  }
  return null
}

function userEntry(entry) {
  return entry?.type === 'message' && entry.message?.role === 'user'
}

function promptTitle(entry) {
  return preview(Array.from(contentParts(entry.message), ({ text }) => text), PROMPT_TITLE_LIMIT, true)
}

async function metadataBytes(handle, position, length) {
  const chunk = await readBytes(handle, position, length)
  if (chunk.length !== length) throw new UsageError('read_failed')
  return chunk
}

async function firstUser(handle, signal) {
  signal?.throwIfAborted()
  const chunk = await metadataBytes(handle, 0, CHUNK_BYTES)
  for (let start = 0, end; (end = chunk.indexOf(10, start)) >= 0; start = end + 1) {
    const entry = jsonRecord(chunk.toString('utf8', start, end))
    if (userEntry(entry)) return { prompt: promptTitle(entry), position: start }
  }
  return null
}

async function metadataTail(handle, size, signal) {
  const start = Math.max(0, size - METADATA_TAIL_BYTES)
  let name, last
  let parts = []
  let length = 0
  for (let end = size; end > start;) {
    signal?.throwIfAborted()
    const from = Math.max(start, end - CHUNK_BYTES)
    const chunk = await metadataBytes(handle, from, end - from)
    end = from
    for (let cursor = chunk.length; cursor > 0;) {
      const newline = chunk.lastIndexOf(10, cursor - 1)
      const piece = chunk.subarray(newline + 1, cursor)
      parts.push(piece)
      length += piece.length
      if (newline < 0 && from > 0) break // Continue the split line, or discard it at the scan boundary.
      const entry = jsonRecord(Buffer.concat(parts.reverse(), length).toString('utf8'))
      if (name === undefined && entry?.type === 'session_info') name = text(entry.name)
      if (last === undefined && userEntry(entry)) last = { prompt: promptTitle(entry), position: from + newline + 1 }
      if (name !== undefined && last !== undefined) return { name, last }
      parts = []
      length = 0
      cursor = newline
    }
  }
  return { name, last }
}

async function readMetadata({ path, id }, signal, sessionTitles) {
  return await withSessionFile(path, async (handle, stats) => {
    const size = Number(stats.size)
    const header = await readHeader(handle, size, id, signal)
    if (!header) return null
    let name, first, last
    let turnCount = null
    if (size <= METADATA_FULL_BYTES) {
      let users = 0
      const observe = (entry) => {
        if (entry?.type === 'session_info') name = text(entry.name)
        if (userEntry(entry)) {
          users++
          last = promptTitle(entry)
          if (users === 1) first = last
        }
      }
      try {
        const branch = await readBranch(handle, size, id, null, signal, false, observe)
        if (!branch.partial) turnCount = branch.entries.filter(({ role }) => role === 'user').length
      } catch (error) {
        if (error.code !== 'branch_undetermined') throw error
      }
      if (users <= 1 || turnCount === 1) last = null
    } else {
      const head = await firstUser(handle, signal)
      const tail = await metadataTail(handle, size, signal)
      name = tail.name
      first = head?.prompt ?? null
      last = head?.position === tail.last?.position ? null : tail.last?.prompt
    }
    await assertFileEpoch(path, handle, fileEpoch(stats))
    const sessionName = sessionTitles?.get(id) ?? name ?? text(header.name)
    const title = sessionName ?? first ?? (size > METADATA_FULL_BYTES ? last : null) ?? `Pi · ${id.slice(0, 8)}`
    return {
      id, title, lastPrompt: last && last !== title && (sessionName || first) ? last : null, turnCount,
      cwd: text(header.cwd, 1024),
      updatedAt: timestamp(Number(stats.mtimeMs)) ?? timestamp(header.timestamp),
    }
  })
}

async function rankFiles(candidates, truncated, signal) {
  // Read bounded batches to limit concurrent descriptors on workstations with many logs.
  const files = []
  for (let offset = 0; offset < candidates.length; offset += 24) {
    signal?.throwIfAborted()
    const batch = await Promise.all(candidates.slice(offset, offset + 24).map(async (file) => {
      try {
        const stats = await lstat(file.path)
        if (stats.isFile()) return { ...file, updatedAt: stats.mtimeMs }
      } catch {
        truncated = true
      }
      return null
    }))
    files.push(...batch.filter(Boolean))
  }
  files.sort((a, b) => b.updatedAt - a.updatedAt || a.path.localeCompare(b.path))
  return { files, truncated }
}

async function listSessions(files, truncated, signal, sessionTitles) {
  const sessions = new Map()
  // Limit title and header reads even if the newest files are not Pi logs.
  for (const file of files.slice(0, SESSION_LIMIT * 3)) {
    signal?.throwIfAborted()
    try {
      const session = await readMetadata(file, signal, sessionTitles)
      if (session && !sessions.has(session.id)) sessions.set(session.id, session)
    } catch {
      signal?.throwIfAborted()
      truncated = true
    }
    if (sessions.size > SESSION_LIMIT) break
  }
  return {
    version: VERSION,
    sessions: [...sessions.values()].slice(0, SESSION_LIMIT),
    truncated: truncated || sessions.size > SESSION_LIMIT || files.length > SESSION_LIMIT * 3,
  }
}

async function readSession(files, id, snapshot, truncated, signal, includeContent) {
  // As in the picker, prefer the newest copy whose header confirms the ID in its filename.
  for (const file of files) {
    if (file.id !== id) continue
    signal?.throwIfAborted()
    let verified = false
    try {
      const branch = await withSessionFile(file.path, async (handle, stats) => {
        if (!await readHeader(handle, Number(stats.size), id, signal)) return null
        verified = true
        return await readSnapshot(file.path, handle, stats, id, snapshot, signal, includeContent)
      })
      if (branch) return branch
    } catch (error) {
      signal?.throwIfAborted()
      if (verified) throw error
      truncated = true
    }
  }
  if (snapshot !== undefined) throw new UsageError('stale_snapshot')
  throw new UsageError(truncated ? 'session_scan_limit' : 'session_not_found')
}

async function* readLines(handle, size, contentHash, signal) {
  let pieces = []
  let length = 0
  for (let position = 0; position < size; position += CHUNK_BYTES) {
    signal?.throwIfAborted()
    const expected = Math.min(CHUNK_BYTES, size - position)
    const chunk = await readBytes(handle, position, expected).catch(() => {
      throw new UsageError('branch_undetermined')
    })
    if (chunk.length !== expected) throw new UsageError('branch_undetermined')
    contentHash?.update(chunk)
    let start = 0
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start)
      const end = newline < 0 ? chunk.length : newline
      length += end - start
      if (length <= LINE_BYTES) pieces.push(chunk.subarray(start, end))
      else pieces = []
      if (newline < 0) break
      yield length > LINE_BYTES ? null : Buffer.concat(pieces, length).toString('utf8')
      pieces = []
      length = 0
      start = newline + 1
    }
  }
  if (length) yield length > LINE_BYTES ? null : Buffer.concat(pieces, length).toString('utf8')
}

function requestUsage(raw) {
  const values = TOKEN_FIELDS.map((field) => count(raw?.[field]))
  const total = count(raw?.totalTokens) ??
    (values.includes(null) ? null : count(values.reduce((sum, value) => sum + value, 0)))
  const [input, output, cacheRead, cacheWrite] = values
  return { input, output, cacheRead, cacheWrite, total, cost: numeric(raw?.cost?.total) }
}

// Only these recorded message roles and content parts can be displayed. Images,
// compaction summaries and other context records do not enter the transcript.
function* contentParts(message) {
  const role = message?.role
  const kind = role === 'toolResult' ? 'tool_result' : role
  if (!['assistant', 'user', 'tool_result'].includes(kind)) return
  const label = role === 'toolResult' ? text(message.toolName) : null
  if (typeof message.content === 'string') {
    if (message.content.length) yield { kind, label, text: message.content }
    return
  }
  if (!Array.isArray(message.content)) return
  for (const part of message.content) {
    if (part?.type === 'text' && typeof part.text === 'string' && part.text.length) {
      yield { kind, label, text: part.text }
    } else if (role === 'assistant' && part?.type === 'thinking' && typeof part.thinking === 'string' && part.thinking.length) {
      yield { kind: 'thinking', label: null, text: part.thinking }
    } else if (role === 'assistant' && part?.type === 'toolCall') {
      yield { kind: 'tool_call', label: text(part.name), callId: text(part.id), arguments: part.arguments }
    }
  }
}

function preview(fragments, limit, byCodePoint = false) {
  let result = ''
  let space = false
  let length = 0
  for (const fragment of fragments) {
    if (result) space = true
    for (const char of fragment) {
      if (/[\s\u0000-\u001f\u007f-\u009f]/u.test(char)) {
        space = Boolean(result)
        continue
      }
      length += Number(space) + (byCodePoint ? 1 : char.length)
      if (length > limit) return result
      if (space) result += ' '
      result += char
      space = false
    }
  }
  return result || null
}

function contentSummary(message, role) {
  const toolCalls = new Set()
  const fragments = []
  let hasContent = false
  for (const part of contentParts(message)) {
    hasContent = true
    if (part.kind === 'tool_call' && part.label && toolCalls.size < TOOL_CALL_LIMIT) toolCalls.add(part.label)
    else if (part.kind === role && role !== 'toolResult') fragments.push(part.text)
  }
  return {
    hasContent, toolCalls: [...toolCalls],
    preview: preview(fragments, role === 'assistant' ? OUTPUT_PREVIEW_LIMIT : PREVIEW_LIMIT),
  }
}

function projectEntry(entry, id, parentId, includeContent) {
  const message = entry.type === 'message' ? record(entry.message) : null
  const at = timestamp(message?.timestamp) ?? timestamp(entry.timestamp)
  const role = text(message?.role)
  const summary = contentSummary(message, role)
  // ToolResult.usage is nested model work. Standalone usage, summaries and tool results
  // are outside the assistant-request report, even when Pi records their own cost.
  const request = role === 'assistant' ? {
    id, at,
    provider: text(message.provider),
    model: text(message.responseModel) ?? text(message.model),
    stopReason: text(message.stopReason),
    durationMs: numeric(message.durationMs) ?? numeric(entry.durationMs),
    usage: requestUsage(message.usage),
    outputPreview: summary.preview, toolCalls: summary.toolCalls, hasContent: summary.hasContent,
  } : null
  return {
    id, parentId, at, role, request, hasContent: summary.hasContent,
    promptPreview: role === 'user' ? summary.preview : null,
    ...(includeContent && summary.hasContent ? {
      message: { role, content: message.content, toolName: message.toolName, toolCallId: message.toolCallId, isError: message.isError },
    } : {}),
  }
}

async function readBranch(handle, size, sessionId, contentHash, signal, includeContent, observe) {
  if (size > SESSION_BYTES) throw new UsageError('branch_undetermined')
  const entries = new Map()
  let linear = false
  let leaf = null
  let leafKnown = true
  let partial = false
  let lineNumber = 0
  let entryCount = 0
  for await (const line of readLines(handle, size, contentHash, signal)) {
    if (++lineNumber === 1) {
      const header = sessionHeader(line, sessionId)
      if (!header) throw new UsageError('session_not_found')
      const version = header.version ?? 1
      if (![1, 2, 3].includes(version)) {
        if (!observe) throw new UsageError('branch_undetermined')
        partial = true
      }
      linear = version === 1
      continue
    }
    if (line?.trim() === '') continue
    if (++entryCount > ENTRY_LIMIT) throw new UsageError('branch_undetermined')
    if (line === null) {
      partial = true
      leafKnown = false
      continue
    }
    let entry
    try {
      entry = JSON.parse(line)
    } catch {
      // Pi skips malformed JSON, including a half-written final line whose bytes have been read.
      partial = true
      continue
    }
    observe?.(entry)
    const id = linear ? `legacy:${lineNumber}` : text(entry?.id)
    if (!text(entry?.type) || !id || entry.type === 'session') {
      partial = true
      leafKnown = false
      continue
    }
    const parentId = linear ? leaf?.id ?? null : entry.parentId === null ? null : text(entry.parentId) ?? undefined
    if (parentId === undefined || (entry.type === 'message' && !text(entry.message?.role))) partial = true
    const projected = observe ? { id, parentId, role: entry.type === 'message' ? entry.message?.role : null } :
      projectEntry(entry, id, parentId, includeContent)
    const duplicate = entries.get(id)
    if (duplicate) {
      // A duplicate line cannot move the persisted leaf. Keep the first record for its ID.
      const { message: _old, ...previousSummary } = duplicate
      const { message: _new, ...currentSummary } = projected
      if (JSON.stringify(previousSummary) !== JSON.stringify(currentSummary)) partial = true
      continue
    }
    entries.set(id, projected)
    leaf = projected
    leafKnown = true
  }
  if (!lineNumber) throw new UsageError('session_not_found')
  if (!leafKnown) throw new UsageError('branch_undetermined')

  // Pi v2/v3 reconstruct their persisted leaf from the last entry. An in-memory /tree
  // change without a subsequent append has no on-disk marker for a reader to observe.
  const leafId = leaf?.id ?? null
  const branch = []
  const visited = new Set()
  while (leaf) {
    if (visited.has(leaf.id)) {
      partial = true
      break
    }
    branch.push(leaf)
    visited.add(leaf.id)
    if (leaf.parentId === null) break
    leaf = entries.get(leaf.parentId)
    if (!leaf) partial = true
  }
  return { entries: branch.reverse(), partial, leafId }
}

function fileEpoch(stats) {
  return [stats.dev, stats.ino, stats.birthtimeNs, stats.ctimeNs, stats.mtimeNs, stats.size].join(':')
}

async function assertFileEpoch(path, handle, epoch) {
  // Check both the opened file and the directory entry, which can be replaced during reading.
  const descriptor = await handle.stat({ bigint: true })
  const current = await lstat(path, { bigint: true }).catch((error) => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null
    throw error
  })
  if (!current?.isFile() || fileEpoch(descriptor) !== epoch || fileEpoch(current) !== epoch) {
    throw new UsageError('stale_snapshot')
  }
}

async function readSnapshot(path, handle, stats, sessionId, expected, signal, includeContent) {
  const epoch = fileEpoch(stats)
  const generation = createHash('sha256').update(epoch).digest('base64url')
  if (expected !== undefined && !expected.startsWith(`${generation}.`)) throw new UsageError('stale_snapshot')
  const contentHash = createHash('sha256')
  let branch
  try {
    branch = await readBranch(handle, Number(stats.size), sessionId, contentHash, signal, includeContent)
  } finally {
    signal?.throwIfAborted()
    await assertFileEpoch(path, handle, epoch)
  }
  const content = contentHash.update('\0').update(JSON.stringify(branch.leafId)).digest('base64url')
  const snapshot = `${generation}.${content}`
  if (expected !== undefined && expected !== snapshot) throw new UsageError('stale_snapshot')
  return { ...branch, snapshot }
}

function groupTurns(entries, includeContent) {
  function turn(id, number, at, promptPreview = null) {
    return {
      id, number, at, promptPreview, answerPreview: null, hasContent: false, requests: [],
      contentEntries: includeContent ? [] : null,
    }
  }
  const prelude = turn(PRELUDE_ID, 0, null)
  const turns = [prelude]
  let current = prelude
  for (const entry of entries) {
    if (entry.role === 'user') {
      // Prefix real IDs so a custom entry ID cannot collide with the prelude.
      current = turn(`user:${entry.id}`, turns.length, entry.at, entry.promptPreview)
      turns.push(current)
    } else if (entry.request) {
      if (current === prelude && !current.requests.length) current.at = entry.at
      current.requests.push(entry.request)
      if (entry.request.outputPreview !== null) current.answerPreview = entry.request.outputPreview
    }
    if (entry.hasContent) {
      current.hasContent = true
      current.contentEntries?.push(entry)
    }
  }
  return prelude.requests.length ? turns : turns.slice(1)
}

function summarize(requests) {
  // A field is absent if any contributing request has no measurement for it.
  const usage = Object.fromEntries(USAGE_FIELDS.map((field) => [field, null]))
  let measuredRequests = 0
  const incomplete = new Set()
  for (const request of requests) {
    if (request.usage.total !== null) measuredRequests++
    for (const field of USAGE_FIELDS) {
      const value = request.usage[field]
      if (incomplete.has(field)) continue
      const sum = value === null ? null : (usage[field] ?? 0) + value
      usage[field] = field === 'cost' ? numeric(sum) : count(sum)
      if (usage[field] === null) incomplete.add(field)
    }
  }
  const partial = USAGE_FIELDS.some((field) => field !== 'cost' && incomplete.has(field))
  return { usage, requestCount: requests.length, measuredRequests, partial }
}

function modelUsage(requests) {
  // Keep provider-only, model-only and unknown groups distinct even when labels coincide.
  const escapeKey = (value) => value.replace(/[%/]/gu, (char) => char === '%' ? '%25' : '%2F')
  const groups = new Map()
  for (const request of requests) {
    const { provider, model } = request
    const key = provider !== null ? `${escapeKey(provider)}/${model ?? ''}` :
      model === null ? 'unknown' : model === 'unknown' ? '%75nknown' : escapeKey(model)
    if (!groups.has(key)) groups.set(key, { key, provider, model, requests: [] })
    groups.get(key).requests.push(request)
  }
  return [...groups.values()].map(({ requests, ...group }) => {
    const { partial: _partial, ...totals } = summarize(requests)
    return { ...group, ...totals }
  }).sort((a, b) => (b.usage.total ?? -1) - (a.usage.total ?? -1) ||
    b.requestCount - a.requestCount || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
}

function basename(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().replace(/[\\/]+$/u, '')
  if (!trimmed) return null
  const sep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return sep >= 0 ? trimmed.slice(sep + 1) || trimmed : trimmed
}

function summarizeToolStep(name, args, result) {
  const tool = name || 'tool'
  const lower = tool.toLowerCase()
  const obj = record(args)
  const file = basename(obj?.path ?? obj?.file_path ?? obj?.filePath ?? obj?.file)
  const cmd = typeof obj?.command === 'string' ? preview([obj.command], 72, true) : null
  const pattern = typeof obj?.pattern === 'string' ? preview([obj.pattern], 48, true) : null
  const query = typeof (obj?.query ?? obj?.url) === 'string' ? preview([obj.query ?? obj.url], 60, true) : null

  let summary
  if (lower === 'read' && file) summary = `读取了 ${file}`
  else if (lower === 'edit' && file) summary = `编辑了 ${file}`
  else if (lower === 'write' && file) summary = `写入了 ${file}`
  else if ((lower === 'bash' || lower === 'powershell' || lower === 'shell') && cmd) summary = `执行了 ${cmd}`
  else if (lower === 'grep' && pattern) summary = file ? `搜索了 ${pattern}（${file}）` : `搜索了 ${pattern}`
  else if ((lower === 'find' || lower === 'ls') && (file || pattern)) summary = `查看了 ${file ?? pattern}`
  else if (file) summary = `${tool} · ${file}`
  else if (cmd) summary = `${tool} · ${cmd}`
  else if (query) summary = `${tool} · ${query}`
  else if (pattern) summary = `${tool} · ${pattern}`
  else summary = tool

  if (result?.isError) return `${summary} · 失败`
  if (result?.summary && summary === tool) return `${summary} · ${result.summary}`
  return summary
}

function turnContentSummary(turn) {
  const resultsByCall = new Map()
  for (const { message } of turn.contentEntries) {
    if (message?.role !== 'toolResult') continue
    const callId = text(message.toolCallId)
    if (!callId) continue
    const texts = []
    for (const part of contentParts(message)) {
      if (part.kind === 'tool_result' && part.text) texts.push(part.text)
    }
    resultsByCall.set(callId, {
      isError: message.isError === true,
      summary: texts.length ? preview(texts, 48, true) : null,
    })
  }

  let finalEntryIdx = -1
  let finalPartIdx = -1
  for (let ei = turn.contentEntries.length - 1; ei >= 0 && finalEntryIdx < 0; ei--) {
    const parts = [...contentParts(turn.contentEntries[ei].message)]
    for (let pi = parts.length - 1; pi >= 0; pi--) {
      if (parts[pi].kind === 'assistant' && parts[pi].text.trim()) {
        finalEntryIdx = ei
        finalPartIdx = pi
        break
      }
    }
  }

  const users = []
  const process = []
  let finalAnswer = null
  for (let ei = 0; ei < turn.contentEntries.length; ei++) {
    const { message } = turn.contentEntries[ei]
    const parts = [...contentParts(message)]
    for (let pi = 0; pi < parts.length; pi++) {
      const part = parts[pi]
      if (part.kind === 'user') {
        users.push(part)
      } else if (ei === finalEntryIdx && pi === finalPartIdx) {
        finalAnswer = part
      } else if (part.kind === 'thinking') {
        process.push(part)
      } else if (part.kind === 'tool_call') {
        const res = part.callId ? resultsByCall.get(part.callId) : undefined
        process.push({ kind: 'tool_call', label: part.label, text: summarizeToolStep(part.label, part.arguments, res) })
      } else if (part.kind === 'assistant') {
        const brief = preview([part.text], 160, true)
        if (brief) process.push({ kind: 'thinking', label: null, text: brief })
      }
      // tool_result raw bodies are condensed into their paired tool_call step in turn view;
      // single-request view still exposes full tool_call arguments and tool_result text.
    }
  }
  return { users, process, finalAnswer }
}

function* turnContent(turn, requestId) {
  const toolOwners = new Map()
  for (const { id, message } of turn.contentEntries) {
    for (const part of contentParts(message)) {
      if (requestId !== undefined) {
        if (part.kind === 'tool_call' && part.callId) toolOwners.set(part.callId, id)
        const owner = part.kind === 'tool_result' ? toolOwners.get(text(message.toolCallId)) : id
        if (owner !== requestId) continue
      }
      yield part
    }
  }
}

function clipBlock(value) {
  if (Buffer.byteLength(value) <= CONTENT_BLOCK_BYTES) return value
  const bytes = Buffer.from(value)
  let end = CONTENT_BLOCK_BYTES
  while ((bytes[end] & 0xc0) === 0x80) end--
  return bytes.toString('utf8', 0, end)
}

function makeBlock(part) {
  const { kind, label } = part
  const raw = kind === 'tool_call' && part.text === undefined ? JSON.stringify(part.arguments) ?? '' : part.text
  const textValue = clipBlock(raw)
  return { kind, label, text: textValue, truncated: textValue !== raw }
}

function turnContentResponse(identity, turn, signal) {
  const { users, process, finalAnswer } = turnContentSummary(turn)
  const response = { ...identity, blocks: [], truncated: false }
  let remaining = CONTENT_RESPONSE_BYTES - Buffer.byteLength(JSON.stringify(response))

  // Reserve slot and byte budget for the final assistant reply so intermediate steps never crowd it out.
  const finalBlock = finalAnswer ? makeBlock(finalAnswer) : null
  const finalReserve = finalBlock ? Buffer.byteLength(JSON.stringify(finalBlock)) + 1 : 0
  const reservedSlots = finalBlock ? 1 : 0
  let available = finalBlock && finalReserve <= remaining ? remaining - finalReserve : remaining
  const maxBeforeFinal = CONTENT_BLOCK_LIMIT - (finalBlock && finalReserve <= remaining ? reservedSlots : 0)

  const append = (part) => {
    signal?.throwIfAborted()
    if (response.blocks.length >= maxBeforeFinal) {
      response.truncated = true
      return false
    }
    const block = makeBlock(part)
    const size = Buffer.byteLength(JSON.stringify(block)) + Number(response.blocks.length > 0)
    if (size > available) {
      response.truncated = true
      return false
    }
    response.blocks.push(block)
    available -= size
    if (block.truncated) response.truncated = true
    return true
  }

  for (const part of users) {
    if (!append(part)) break
  }
  for (const part of process) {
    if (!append(part)) break
  }
  if (finalBlock) {
    const totalRemaining = available + (finalReserve <= remaining ? finalReserve : 0)
    const size = Buffer.byteLength(JSON.stringify(finalBlock)) + Number(response.blocks.length > 0)
    if (response.blocks.length < CONTENT_BLOCK_LIMIT && size <= totalRemaining) {
      response.blocks.push(finalBlock)
      if (finalBlock.truncated) response.truncated = true
    } else {
      response.truncated = true
    }
  }
  return response
}

function contentResponse(identity, parts, signal) {
  const response = { ...identity, blocks: [], truncated: false }
  // Count the serialized envelope and JSON escapes, not just the text bytes.
  let remaining = CONTENT_RESPONSE_BYTES - Buffer.byteLength(JSON.stringify(response))
  for (const part of parts) {
    signal?.throwIfAborted()
    if (response.blocks.length >= CONTENT_BLOCK_LIMIT) {
      response.truncated = true
      break
    }
    const block = makeBlock(part)
    const size = Buffer.byteLength(JSON.stringify(block)) + Number(response.blocks.length > 0)
    if (size > remaining) {
      response.truncated = true
      break
    }
    response.blocks.push(block)
    remaining -= size
    if (block.truncated) response.truncated = true
  }
  return response
}

function responsePage(base, values, key, flag, offset, limit, project = (value) => value) {
  // The false flag takes one more byte than true; count it before adding items.
  const response = { ...base, [key]: [], [flag]: false }
  let remaining = RESPONSE_BYTES - Buffer.byteLength(JSON.stringify(response))
  if (remaining < 0) throw new UsageError('too_large') // Non-pageable model totals must stay complete.
  for (let i = offset; i < values.length && i - offset < limit; i++) {
    const item = project(values[i])
    const size = Buffer.byteLength(JSON.stringify(item)) + Number(i > offset)
    if (size > remaining) {
      if (i === offset) throw new UsageError('too_large')
      break
    }
    response[key].push(item)
    remaining -= size
  }
  response[flag] = offset + response[key].length < values.length
  return response
}

export async function runUsage(input, { signal, sessionIds, sessionTitles } = {}) {
  const { action, offset, sessionsDir, sessionId, turnId, requestId, snapshot } = decodeRequest(input)
  try {
    signal?.throwIfAborted()
    const root = await sessionsDirectory(sessionsDir)
    const discovered = await discoverFiles(root, signal)
    const candidates = action === 'sessions' && sessionIds ?
      discovered.candidates.filter(({ id }) => sessionIds.has(id)) : discovered.candidates
    const { files, truncated } = await rankFiles(candidates, discovered.truncated, signal)
    if (action === 'sessions') return await listSessions(files, truncated, signal, sessionTitles)
    const includeContent = action === 'content'
    const branch = await readSession(files, sessionId, snapshot, truncated, signal, includeContent)
    const turns = groupTurns(branch.entries, includeContent)

    if (action === 'requests' || includeContent) {
      const turn = turns.find(({ id }) => id === turnId)
      if (!turn) throw new UsageError('turn_not_found')
      const identity = { version: VERSION, sessionId, turnId, snapshot: branch.snapshot }
      if (includeContent) {
        if (requestId !== undefined && !turn.requests.some(({ id }) => id === requestId)) {
          throw new UsageError('request_not_found')
        }
        return requestId === undefined
          ? turnContentResponse({ ...identity, requestId: null }, turn, signal)
          : contentResponse({ ...identity, requestId }, turnContent(turn, requestId), signal)
      }
      return responsePage(identity, turn.requests, 'requests', 'hasMore', offset, REQUEST_LIMIT)
    }

    const requests = turns.flatMap((turn) => turn.requests)
    const { partial, ...totals } = summarize(requests)
    const turnCount = turns.length - (turns[0]?.number === 0 ? 1 : 0)
    return responsePage({
      version: VERSION, sessionId, snapshot: branch.snapshot, ...totals, turnCount,
      models: modelUsage(requests), partial: branch.partial || partial,
    }, turns.reverse(), 'turns', 'hasOlder', offset, TURN_LIMIT, ({ requests, contentEntries: _content, ...turn }) => {
      const { partial: _partial, ...totals } = summarize(requests)
      return { ...turn, ...totals }
    })
  } catch (error) {
    if (error instanceof UsageError) throw error
    throw new UsageError(signal?.aborted ? 'cancelled' : 'read_failed')
  }
}

