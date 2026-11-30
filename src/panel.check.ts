// Check renders synthetic fixtures without acts; interaction tests exercise the worker inputs.
import { defineCheck, hostError } from 'orca/testing'
import type { LocalQuotaQuery, PairedLocalQuotaQuery } from './protocol'
import { antigravityActiveAccounts, antigravityThreeAccounts, contentFor, decoyText, focusFor, quotaEmpty, quotaFor, remoteUnavailable, remoteWorkspace, reportFor, requestsFor, sessionAlpha, sessionBeta, snapshotFor, turn3 } from './frontend/fixtures'

const identity = { targetKey: `local:${sessionAlpha.id}`, environmentId: null, sessionId: sessionAlpha.id, snapshot: snapshotFor(sessionAlpha.id) }
const quota = {
  'piTokens.localQuota': (input: LocalQuotaQuery) => quotaFor(input.source),
  'piTokens.pairedLocalQuota': (input: PairedLocalQuotaQuery) => quotaFor(input.source)
}
const singleLocal = {
  'piTokens.focus': focusFor([sessionAlpha]),
  'piTokens.report': reportFor(sessionAlpha.id)
}

/** Unknown percentages and real zeros must look different: no bar for null, a bar for 0%. */
const unknownFigures = {
  'piTokens.localQuota': (input: LocalQuotaQuery) => input.source === 'antigravity'
    ? { version: 1 as const, source: input.source, observedAt: Date.UTC(2026, 10, 26, 8, 30, 0), stale: false, issue: null, accounts: [] }
    : {
        version: 1 as const, source: input.source, observedAt: Date.UTC(2026, 10, 26, 8, 30, 0), stale: false, issue: null,
        accounts: [{
          id: 'acct-unknown', label: '合成账户', observedAt: Date.UTC(2026, 10, 26, 8, 30, 0), stale: false, issue: null,
          pools: [{
            id: 'synthetic-pool', label: '合成共享池', origin: null,
            windows: [
              { durationMins: 300, usedPercent: null, remainingPercent: null, resetsAt: null },
              { durationMins: 1440, usedPercent: 0, remainingPercent: 100, resetsAt: null }
            ]
          }]
        }]
      }
}

export default defineCheck({
  singleLocal: { requests: { ...singleLocal, ...quota } },
  singleRemote: { requests: { 'piTokens.focus': focusFor([sessionBeta], remoteWorkspace), 'piTokens.report': reportFor(sessionBeta.id), ...quota } },
  multiple: { requests: { ...singleLocal, 'piTokens.focus': focusFor([sessionAlpha, sessionBeta]), ...quota } },
  none: { requests: { 'piTokens.focus': focusFor([]), ...quota } },
  remoteUnavailable: { requests: { 'piTokens.focus': remoteUnavailable({ code: 'remote_plugin_not_dev', message: '合成错误' }), ...quota } },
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
      ...quota,
      'piTokens.requests': (input) => requestsFor(input.turnId, input.offset ?? 0, input.sessionId),
      'piTokens.content': (input) => ({ ...contentFor(input.turnId, input.requestId, input.sessionId), reply: decoyText })
    }
  },
  turnOriginal: {
    persisted: { workspace: { 'piTokens.openContent': { ...identity, turnId: turn3.id, requestId: null } } },
    requests: { ...singleLocal, ...quota, 'piTokens.content': (input) => contentFor(input.turnId, null, input.sessionId) }
  },
  antigravityAccounts: {
    persisted: { plugin: { 'piTokens.quotaDisplay': 'remaining' } },
    requests: {
      ...singleLocal,
      'piTokens.localQuota': (input: LocalQuotaQuery) => input.source === 'antigravity' ? antigravityThreeAccounts() : quotaFor(input.source)
    }
  },
  antigravitySwitch: {
    requests: {
      ...singleLocal,
      'piTokens.localQuota': (input: LocalQuotaQuery) => input.source === 'antigravity' ? antigravityActiveAccounts() : quotaFor(input.source)
    }
  },
  quotaUnknownFigures: { requests: { 'piTokens.focus': focusFor([]), ...unknownFigures } },
  quotaNoSnapshot: {
    requests: {
      'piTokens.focus': focusFor([]),
      'piTokens.localQuota': (input: LocalQuotaQuery) => input.source === 'antigravity'
        ? { version: 1 as const, source: input.source, observedAt: null, stale: false, issue: 'snapshot_missing' as const, accounts: [] }
        : quotaEmpty(input.source)
    }
  },
  quotaUnavailable: {
    requests: {
      'piTokens.focus': focusFor([sessionAlpha]),
      'piTokens.localQuota': () => { throw hostError('unknown_method', 'no panel handler named piTokens.localQuota') }
    }
  },
  unavailable: {
    requests: { 'piTokens.focus': () => { throw hostError('unavailable', 'down') }, ...quota }
  },
  unsupported: {
    requests: { 'piTokens.focus': () => { throw hostError('unknown_method', 'no panel handler named piTokens.focus') }, ...quota }
  }
})