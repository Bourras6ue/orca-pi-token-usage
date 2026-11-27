import assert from 'node:assert/strict'
import { join } from 'node:path'
import { test } from 'node:test'
import { readOrcaChatTitles } from './orca-chat-titles.mjs'
import { fixtureSessionId, sessionFilename, withFixture, withOrcaChatRecords } from './test-fixture.mjs'

test('reads Linux Orca chat titles from ~/.config/orca without a profile override', {
  skip: process.platform !== 'linux' || !process.getBuiltinModule?.('node:sqlite'),
}, async () => {
  await withFixture({ '.config/orca/.keep': '' }, async (home) => {
    const workspaceId = 'folder:linux'
    const title = '毕设设计'
    const records = [{ workspaceId, nativeId: join(home, sessionFilename(fixtureSessionId)), title }]
    await withOrcaChatRecords(join(home, '.config', 'orca'), records, async () => {
      const { HOME, XDG_CONFIG_HOME } = process.env
      delete process.env.ORCA_USER_DATA_PATH
      delete process.env.XDG_CONFIG_HOME
      process.env.HOME = home
      try {
        assert.equal(readOrcaChatTitles(workspaceId, new Set([fixtureSessionId])).get(fixtureSessionId), title)
      } finally {
        for (const [key, value] of Object.entries({ HOME, XDG_CONFIG_HOME })) {
          if (value === undefined) delete process.env[key]
          else process.env[key] = value
        }
      }
    })
  })
})
