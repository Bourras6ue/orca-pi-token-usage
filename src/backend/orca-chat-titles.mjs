import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { normalizePiSessionId } from './pi-usage.mjs'

function userDataDir() {
  const { ORCA_USER_DATA_PATH, APPDATA, XDG_CONFIG_HOME } = process.env
  if (ORCA_USER_DATA_PATH && isAbsolute(ORCA_USER_DATA_PATH)) return ORCA_USER_DATA_PATH
  const home = homedir()
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support', 'Orca')
  if (process.platform === 'win32') return join(isAbsolute(APPDATA ?? '') ? APPDATA : join(home, 'AppData', 'Roaming'), 'Orca')
  if (process.platform === 'linux') return join(isAbsolute(XDG_CONFIG_HOME ?? '') ? XDG_CONFIG_HOME : join(home, '.config'), 'orca')
  return null
}

// Orca 1.4.279 returns a null agents.list title for native chats. Read the manual
// name of an open chat, else the name Orca generated for it, scoped to the given
// workspace ids and to the host's matched session ids.
const QUERY = `
  WITH named AS (
    SELECT pi_session_id(json_extract(r.record_json, '$.providerHandleChain[#-1].handle.nativeId')) AS nativeId,
           json_extract(r.record_json, '$.conversationName') AS title,
           coalesce(json_extract(r.record_json, '$.conversationNameSource'), 'generated') AS source
    FROM agent_session_records r
    WHERE json_extract(r.record_json, '$.schemaVersion') = 2
      AND json_extract(r.record_json, '$.provider') = 'pi'
      AND json_extract(r.record_json, '$.providerHandleChain[#-1].handle.agent') = 'pi'
      AND json_extract(r.record_json, '$.location.workspaceId') IN (SELECT value FROM json_each(?))
      AND json_extract(r.record_json, '$.conversationName') IS NOT NULL
      AND EXISTS (SELECT 1 FROM agent_session_tabs t WHERE t.session_id = r.session_id)
  )
  SELECT nativeId,
    CASE
      WHEN count(DISTINCT CASE WHEN source = 'user' THEN title END) = 1
        THEN min(CASE WHEN source = 'user' THEN title END)
      WHEN count(DISTINCT CASE WHEN source = 'user' THEN title END) = 0
        AND count(DISTINCT title) = 1
        THEN min(title)
    END AS title
  FROM named
  WHERE nativeId IN (SELECT value FROM json_each(?))
  GROUP BY nativeId
`

export function readOrcaChatTitles(workspaceIds, sessionIds) {
  const titles = new Map()
  const scopes = [workspaceIds].flat().filter((id) => typeof id === 'string' && id.trim())
  if (!scopes.length || !sessionIds.size) return titles
  let db
  try {
    const dir = userDataDir()
    const sqlite = process.getBuiltinModule?.('node:sqlite')
    if (!dir || !sqlite) return titles
    db = new sqlite.DatabaseSync(join(dir, 'agent-session-domain.db'), { readOnly: true })
    db.function('pi_session_id', { deterministic: true }, normalizePiSessionId)
    for (const { nativeId, title } of db.prepare(QUERY).all(JSON.stringify(scopes), JSON.stringify([...sessionIds]))) {
      if (typeof title === 'string' && title.trim() && title.length <= 256 && !/[\u0000-\u001f\u007f-\u009f]/u.test(title)) {
        titles.set(nativeId, title.trim())
      }
    }
  } catch (error) {
    // Older Orca versions, absent profiles, and changed or busy databases keep the Pi title.
    if (error?.code !== 'ERR_SQLITE_ERROR' && error?.code !== 'ERR_UNKNOWN_BUILTIN_MODULE') throw error
  } finally {
    db?.close()
  }
  return titles
}
