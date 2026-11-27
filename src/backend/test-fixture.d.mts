export const fixtureSession: string
export const fixtureSessionId: string
export function sessionFilename(id: string, timestamp?: string): string
export function withFixture<T>(files: Record<string, string>, use: (path: string) => Promise<T>): Promise<T>
interface OrcaChatRecord {
  nativeId: string
  workspaceId: string
  title: string
  source?: string
  open?: boolean
  previousIds?: string[]
}
export function withOrcaChatRecords(dir: string, records: OrcaChatRecord[], use: () => Promise<void>): Promise<void>
export function withMockOrca(script: string, use: (path: string, dir: string) => Promise<void>): Promise<void>
