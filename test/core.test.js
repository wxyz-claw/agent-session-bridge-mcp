import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import test from 'node:test'
import core from '../core/index.cjs'

const {
  admission, claimStatus, classifyReplay, mergeEvidence, pathsOverlap, rank,
  recoveryAction, strongest, uncertain, upsertSession
} = core

test('replay requires the original action, destination and input within the retry window', () => {
  const intent = { kind: 'render', target: 'tile', inputDigest: 'blue' }
  const end = Date.UTC(2031, 3, 9)
  const saved = { ...intent, retryUntil: new Date(end).toISOString() }
  assert.equal(classifyReplay(undefined, intent, end), 'new')
  assert.equal(classifyReplay(saved, intent, end), 'replay')
  assert.equal(classifyReplay(saved, intent, end + 1), 'expired')
  assert.equal(classifyReplay(intent, intent, end + 1), 'replay')
  for (const field of Object.keys(intent)) {
    const changed = { ...intent, [field]: 'other' }
    assert.equal(classifyReplay(saved, changed, end - 1), 'conflict')
    assert.equal(classifyReplay(saved, changed, end + 1), 'expired')
  }
})

test('terminal evidence has the same precedence in either arrival order', () => {
  const stages = ['queued', 'completed', 'interrupted', 'failed']
  assert.deepEqual(stages.map(rank), [0, 1, 2, 3])
  assert.equal(strongest([]), null)
  assert.equal(strongest(['queued', 'unknown']), null)
  for (const [index, stage] of stages.entries()) {
    if (index === 0) continue
    const prefix = stages.slice(0, index + 1)
    assert.equal(strongest(prefix), stage)
    assert.equal(strongest(new Set(prefix.reverse())), stage)
  }
})

test('late events preserve the first settlement timestamp and strongest failure', () => {
  let calls = 0
  const stamp = () => String(++calls)
  const original = Object.freeze({ threadId: 'map', turnId: 'east', stage: 'queued' })
  const started = mergeEvidence(original, { stage: 'running' }, stamp)
  assert.equal(calls, 0)
  const done = mergeEvidence(started, { stage: 'completed' }, stamp)
  const stopped = mergeEvidence(done, { stage: 'interrupted' }, stamp)
  assert.equal(stopped.stage, 'interrupted')
  const failed = mergeEvidence(stopped, { stage: 'failed', failureCode: 'missing_tile' }, stamp)
  const late = mergeEvidence(failed, { stage: 'completed', failureCode: 'discard' }, stamp)
  assert.deepEqual(late, failed)
  assert.deepEqual(mergeEvidence(late, { stage: 'failed', failureCode: undefined }, stamp), failed)
  assert.equal(mergeEvidence(late, { stage: 'running' }, stamp).stage, 'failed')
  assert.equal(failed.settledAt, '1')
  assert.equal(calls, 1)
  assert.equal(original.stage, 'queued')
})

test('a terminal stage cannot override a different thread or turn', () => {
  const failed = { threadId: 'map', turnId: 'east', stage: 'failed' }
  for (const identity of [{ threadId: 'atlas' }, { turnId: 'west' }]) {
    const next = mergeEvidence(failed, { ...identity, stage: 'running' }, assert.fail)
    assert.deepEqual(next, { ...failed, ...identity, stage: 'running' })
  }
})

test('uncertain effects and conflicting observations require inspection', () => {
  for (const stage of ['unknown', 'partial', 'outcome_unknown']) {
    assert.equal(uncertain(stage), true)
    assert.equal(recoveryAction(stage, true, 'completed'), 'inspect_effects')
  }
  assert.equal(uncertain('interrupted'), false)
  assert.equal(recoveryAction('rejected', false), 'inspect_rejection')
  assert.equal(recoveryAction('queued', false), 'recheck_receipt')
  assert.equal(recoveryAction('queued', true), 'reconcile')
  assert.equal(recoveryAction('turn_started', false), 'reconcile')
  assert.equal(recoveryAction('completed', true, 'failed'), 'reconcile')
  assert.equal(recoveryAction('completed', true, 'completed'), 'read_exact_result')
  assert.equal(recoveryAction('failed', true, 'failed'), 'inspect_effects')
  assert.equal(recoveryAction('running', true, 'timeout'), 'wait_exact_run')
  for (const status of ['needs_input', 'needs_approval']) {
    assert.equal(recoveryAction('running', true, status), 'inspect_pending_requests')
  }
})

test('stale approvals short-circuit before ownership checks', () => {
  assert.equal(claimStatus(false, 9, 8, assert.fail, null, 'oak'), 'stale')
  assert.equal(claimStatus(true, 9, 9, assert.fail, 'elm', 'oak'), 'stale')
  assert.equal(claimStatus(true, 9, 8, () => false, 'elm', 'oak'), 'stale')
  assert.equal(claimStatus(true, 9, 8, () => true, 'elm', 'oak'), 'foreign')
  for (const owner of [null, 'oak']) {
    assert.equal(claimStatus(true, 9, 8, () => true, owner, 'oak'), 'ok')
  }
})

test('session updates retain order, isolate the input and reject duplicate aliases', () => {
  const first = Object.freeze({ session: 's1', alias: 'oak' })
  const second = Object.freeze({ session: 's2', alias: 'elm' })
  const original = Object.freeze([first, second])
  assert.equal(upsertSession(original, { session: 's1', alias: 'elm' }), null)
  assert.equal(upsertSession(original, { session: 's3', alias: 'oak' }), null)
  const patch = { session: 's1', alias: 'pine' }
  const updated = upsertSession(original, patch)
  patch.alias = 'changed'
  assert.deepEqual(updated, [{ session: 's1', alias: 'pine' }, second])
  assert.equal(original[0].alias, 'oak')
  const insert = { session: 's3', alias: 'oak' }
  const appended = upsertSession(updated, insert)
  assert.deepEqual(appended, [...updated, insert])
  assert.notEqual(appended[2], insert)
  assert.equal(updated.length, 2)
})

const root = resolve('orchard')
const left = join(root, 'left')
const right = join(root, 'right')
const exclusive = { kind: 'exclusive' }
const pair = { kind: 'pair' }
const occupied = (threadId, workspace, mode = exclusive, references = 1) =>
  ({ threadId, workspace, mode, references })
const check = (entries, workspace, mode = exclusive, max, phase) =>
  admission('next', workspace, mode, entries.values(), value => value, max, phase)

test('workspace ancestry follows path components in both directions', () => {
  assert.ok(pathsOverlap(root, root))
  assert.ok(pathsOverlap(left, root))
  assert.ok(pathsOverlap(root, join(left, 'leaf')))
  assert.ok(pathsOverlap(root, join(root, '..hidden')))
  assert.equal(pathsOverlap(root, root + '-annex'), false)
  assert.equal(pathsOverlap(left, right), false)
})

test('session occupancy and workspace conflicts precede capacity checks', () => {
  const entries = [occupied('one', left)]
  assert.equal(check(entries, root, exclusive, 1), 'workspace')
  assert.equal(check(entries, right, exclusive, 1), 'capacity')
  assert.equal(check(entries, right, exclusive, 2), null)
  assert.equal(check([occupied('next', left)], right, exclusive, 1), 'session')
  assert.equal(check([occupied('next', left)], left, exclusive, 1, 'prompt'), null)
  assert.equal(check(entries, ''), 'session')
  assert.equal(check(entries, left, pair), 'workspace')
})

test('paired access rejects a third writer and a parent bridging two siblings', () => {
  const parent = occupied('tree', root, pair)
  const child = occupied('branch', left, pair)
  assert.equal(check([parent], left, pair), null)
  assert.equal(check([parent, child], right, pair), 'pair')
  assert.equal(check([child, occupied('peer', right, pair)], root, pair), 'pair')
  assert.equal(check([child], right, pair), null)
})

test('sharing requires a single reference and fresh incumbent consent at dispatch', () => {
  const phases = []
  const incumbent = {
    kind: 'shared', owner: 'oak',
    shareable: phase => { phases.push(phase); return phase === 'claim' }
  }
  const request = { kind: 'shared', owner: 'oak' }
  const entries = [occupied('one', root, incumbent)]
  assert.equal(check(entries, left, request), null)
  assert.equal(check(entries, left, request, 1, 'prompt'), 'workspace')
  assert.equal(check(entries, left, { ...request, owner: 'elm' }), 'workspace')
  assert.equal(check([occupied('one', root, incumbent, 2)], left, request), 'workspace')
  assert.equal(check([occupied('one', root, request)], left, request), 'workspace')
  assert.deepEqual(phases, ['claim', 'prompt'])
})

test('readers share only the exact workspace with the same known owner', () => {
  const reader = { kind: 'reader', owner: 'oak', shareable: () => true }
  const entries = [occupied('one', root, reader)]
  assert.equal(check(entries, root, reader), null)
  assert.equal(check(entries, left, reader), 'workspace')
  assert.equal(check(entries, root, { ...reader, owner: 'elm' }), 'workspace')
  const unnamed = { ...reader, owner: '' }
  assert.equal(check([occupied('one', root, unnamed)], root, unnamed), 'workspace')
})
