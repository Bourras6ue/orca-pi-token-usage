// Check renders synthetic fixtures without acts; interaction tests exercise the worker inputs.
import { defineCheck, hostError } from 'orca/testing'
import { contentFor, decoyText, focusFor, remoteUnavailable, remoteWorkspace, reportFor, requestsFor, sessionAlpha, sessionBeta, snapshotFor, turn3 } from './frontend/fixtures'

const identity = { targetKey: `local:${sessionAlpha.id}`, environmentId: null, sessionId: sessionAlpha.id, snapshot: snapshotFor(sessionAlpha.id) }
const singleLocal = {
  'piTokens.focus': focusFor([sessionAlpha]),
  'piTokens.report': reportFor(sessionAlpha.id)
}

export default defineCheck({
  singleLocal: { requests: singleLocal },
  singleRemote: { requests: { 'piTokens.focus': focusFor([sessionBeta], remoteWorkspace), 'piTokens.report': reportFor(sessionBeta.id) } },
  multiple: { requests: { ...singleLocal, 'piTokens.focus': focusFor([sessionAlpha, sessionBeta]) } },
  none: { requests: { 'piTokens.focus': focusFor([]) } },
  remoteUnavailable: { requests: { 'piTokens.focus': remoteUnavailable({ code: 'remote_plugin_not_dev', message: '合成错误' }) } },
  expanded: {
    persisted: {
      plugin: { exactNumbers: true },
      workspace: {
        'piTokens.openModel': { ...identity, key: 'anthropic/claude-sonnet' },
        'piTokens.openTurns': [{ ...identity, turnId: turn3.id }],
        'piTokens.openContent': { ...identity, turnId: turn3.id, requestId: 'req-a' }
      }
    },
    requests: {
      ...singleLocal,
      'piTokens.requests': (input) => requestsFor(input.turnId, input.offset ?? 0, input.sessionId),
      'piTokens.content': (input) => ({ ...contentFor(input.turnId, input.requestId, input.sessionId), reply: decoyText })
    }
  },
  turnOriginal: {
    persisted: { workspace: { 'piTokens.openContent': { ...identity, turnId: turn3.id, requestId: null } } },
    requests: { ...singleLocal, 'piTokens.content': (input) => contentFor(input.turnId, null, input.sessionId) }
  },
  unavailable: {
    requests: { 'piTokens.focus': () => { throw hostError('unavailable', 'down') } }
  },
  unsupported: {
    requests: { 'piTokens.focus': () => { throw hostError('unknown_method', 'no panel handler named piTokens.focus') } }
  }
})
