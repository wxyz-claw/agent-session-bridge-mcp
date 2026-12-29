export type Conclusion = 'completed' | 'interrupted' | 'failed'
export type Intent = { kind: string, target: string, inputDigest: string, retryUntil?: string }
export type Evidence = {
  stage: string, threadId?: string, turnId?: string, failureCode?: string, settledAt?: string
}
export type Capability = {
  kind: 'exclusive' | 'pair' | 'shared' | 'reader'
  owner?: string
  shareable?: (phase: 'claim' | 'prompt') => boolean
}
export function classifyReplay(record: Intent | undefined, intent: Intent, now: number):
  'new' | 'expired' | 'replay' | 'conflict'
export function rank(stage: string): number
export function strongest(stages: Iterable<string>): Conclusion | null
export function uncertain(stage: string): boolean
export function mergeEvidence<T extends Evidence>(record: T, patch: Partial<T>, stamp: () => string): T
export function recoveryAction(stage: string, hasTurn: boolean, observation?: string): string
export function claimStatus(sameEntry: boolean, expires: number, now: number, active: () => boolean,
  owner: string | null, principal: string): 'stale' | 'foreign' | 'ok'
export function upsertSession<T extends {session: string, alias?: string}>(rows: T[], record: T): T[] | null
export function pathsOverlap(a: string, b: string): boolean
export function admission<M>(thread: string, workspace: string, mode: M,
  entries: Iterable<{threadId: string, workspace: string, mode: M, references: number}>,
  policy: (mode: M) => Capability, maxConcurrent?: number, held?: 'claim' | 'prompt'):
  'session' | 'workspace' | 'pair' | 'capacity' | null
