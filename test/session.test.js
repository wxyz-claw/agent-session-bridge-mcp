import assert from 'node:assert/strict'
import { mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { execute } from '../src/codex.js'
import { Bridge } from '../src/bridge.js'

const binary = fileURLToPath(new URL('./fixture/codex-double.js', import.meta.url))
const request = { driver: 'codex', workspace: 'shared', input: 'first', operation: 'one' }
const follow = id => ({ id, input: 'second', operation: 'two' })
const approve = (bridge, id) => bridge.decide({ id, decision: 'approve', operation: 'allow-' + id })
const launch = (bridge, id, port = 11434) => bridge.run({ id, operation: id, port }, binary)

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'session-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  function open(options = {}) {
    const b = new Bridge({ directory, ...options })
    t.after(() => b.close())
    return b
  }
  return { directory, open }
}

test('cold resume uses the last native turn, a fresh approval and the same endpoint', async t => {
  const { directory, open } = setup(t)
  const original = new Bridge({ directory })
  const { task } = original.call('task_start', request)
  assert.equal(task.model, undefined)
  assert.equal(task.id, task.sessionId)
  assert.throws(() => original.call('task_continue', follow(task.id)), { code: 'session_busy' })
  approve(original, task.id)
  const { current } = await launch(original, task.id)
  assert.equal(current.historyVerified, true)
  assert.equal(current.model, 'ok')
  original.close()

  const b = open({ defaultModel: 'fail' })
  assert.equal(b.call('task_start', request).task.id, task.id)
  const { task: next } = b.call('task_continue', follow(task.id))
  assert.equal(next.model, 'ok')
  assert.equal(next.parentId, task.id)
  assert.equal(next.state, 'pending')
  assert.equal(next.resume.turnId, current.turnId)
  assert.equal(b.call('task_continue', follow(task.id)).replayed, true)
  assert.throws(() => b.call('task_continue', { ...follow(task.id), operation: 'fork' }),
    { code: 'stale_parent' })
  await assert.rejects(launch(b, next.id), { code: 'not_approved' })
  approve(b, next.id)
  await assert.rejects(launch(b, next.id, 11435), { code: 'session_endpoint_changed' })
  const { current: second } = await launch(b, next.id)
  assert.equal(second.result, 'second')
  assert.equal(second.historyVerified, true)
  assert.equal(second.threadId, current.threadId)
  assert.notEqual(second.turnId, current.turnId)
  assert.deepEqual(b.call('session_read', { id: task.id }).tasks, [current, second])
})

test('a terminal history mismatch prevents submission, an unknown outcome blocks continuation', async t => {
  const { directory, open } = setup(t)
  const b = open({ defaultModel: 'crash' })
  const { task: first } = b.call('task_start', { ...request, model: 'ok' })
  approve(b, first.id)
  await launch(b, first.id)
  const { task } = b.call('task_continue', follow(first.id))
  writeFileSync(join(directory, 'sessions', first.id, 'work', 'mismatch'), '')
  approve(b, task.id)
  const { current } = await launch(b, task.id)
  assert.equal(current.reason, 'history_mismatch')
  assert.equal(current.threadId, undefined)
  const { task: lost } = b.call('task_start', { ...request, operation: 'three' })
  assert.equal(lost.model, 'crash')
  approve(b, lost.id)
  assert.equal((await launch(b, lost.id)).current.state, 'unknown')
  assert.throws(() => b.call('task_continue', { ...follow(lost.id), operation: 'four' }),
    { code: 'session_uncertain' })
})

test('session pages retain denied proposals, enforce owner and cursor scope, and return the current head', async t => {
  const { open } = setup(t)
  const b = open()
  const other = open({ owner: 'other' })
  const { task: { id } } = b.call('task_start', request)
  approve(b, id)
  await launch(b, id)
  let latest = id
  for (let i = 0; i < 6; i++) {
    const { task } = b.call('task_continue', { ...follow(latest), operation: 'next-' + i })
    latest = task.id
    b.decide({ id: latest, decision: 'deny', operation: 'deny-' + i })
    await assert.rejects(launch(b, latest), { code: 'not_approved' })
  }
  const page = b.call('session_read', { id: latest })
  assert.equal(page.latestId, latest)
  assert.equal(page.tasks.length, 5)
  const rest = b.call('session_read', { id, after: page.next })
  assert.equal(rest.tasks.length, 2)
  assert.equal(rest.next, null)
  assert.equal(rest.tasks.at(-1).id, latest)
  assert.equal(rest.tasks.at(-1).state, 'denied')
  const { task } = b.call('task_start', { ...request, operation: 'independent' })
  assert.throws(() => b.call('session_read', { id, after: task.id }), { code: 'not_found' })
  assert.throws(() => other.call('session_read', { id }), { code: 'not_found' })
  assert.throws(() => other.call('task_continue', follow(latest)), { code: 'not_found' })
  assert.throws(() => other.call('task_status', { id }), { code: 'not_found' })
})

test('wait observes another connection and a timeout or aborted wait leaves work untouched', async t => {
  const { open } = setup(t)
  const b = open()
  const operator = open()
  const { task: { id } } = b.call('task_start', request)
  assert.equal((await b.call('task_wait', { id, timeout: 0 })).timedOut, true)
  const ctrl = new AbortController()
  const waiting = b.call('task_wait', { id }, { signal: ctrl.signal })
  ctrl.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
  assert.equal(operator.call('task_status', { id }).task.state, 'pending')
  const finished = b.call('task_wait', { id })
  const denied = operator.decide({ id, decision: 'deny', operation: 'deny' })
  assert.deepEqual(await finished, { task: denied.task, timedOut: false })
  assert.throws(() => b.call('task_continue', follow(id)), { code: 'no_history' })
})

test('opening an older database preserves receipts and refuses two competing stores', t => {
  const { directory } = setup(t)
  const first = new Bridge({ directory })
  const { task } = first.call('task_start', { ...request, driver: 'echo' })
  first.close()
  const active = join(directory, 'agent-session-bridge-mcp.sqlite')
  const legacy = join(directory, 'runbridge.sqlite')
  renameSync(active, legacy)
  const db = new DatabaseSync(legacy)
  db.exec('DROP INDEX by_session; PRAGMA user_version = 2')
  db.close()
  const upgraded = new Bridge({ directory })
  assert.deepEqual(upgraded.call('operation_status', { operation: 'one' }).task, task)
  upgraded.close()
  writeFileSync(active, '', { mode: 0o600 })
  assert.throws(() => new Bridge({ directory }), { code: 'ambiguous_state' })
})

test('early completion keeps history confirmation when cancellation races the start reply', async t => {
  const { directory, open } = setup(t)
  const { task } = open().call('task_start', { ...request, model: 'early' })
  let started = false
  const result = await execute(binary, { ...task, port: 11434, deadline: Date.now() + 8000 }, {
    directory,
    submit: () => true,
    started: () => { started = true; return true },
    cancelled: () => started
  })
  assert.equal(started, true)
  assert.equal(result.state, 'completed')
  assert.equal(result.result, 'early reply')
  assert.equal(result.historyVerified, true)
})

test('a pre-send deadline retains the prior turn for a newly approved follow-up', async t => {
  const { open } = setup(t)
  const b = open()
  const { task: first } = b.call('task_start', request)
  approve(b, first.id)
  const { current } = await launch(b, first.id)
  const { task: next } = b.call('task_continue', follow(first.id))
  approve(b, next.id)

  // Advance the clock exactly after the active claim commits, before turn/start.
  const id = next.id
  const now = Date.now()
  const clock = t.mock.method(Date, 'now', () => {
    const { task } = b.call('task_status', { id })
    return task.state === 'active' ? task.deadline : now
  })
  const { current: expired } = await launch(b, id)
  clock.mock.restore()
  assert.equal(expired.state, 'failed')
  assert.equal(expired.reason, 'timeout')
  assert.equal(expired.turnId, undefined)
  assert.equal((await launch(b, id)).replayed, true)

  const { task: retry } = open().call('task_continue', { ...follow(id), operation: 'three' })
  assert.equal(retry.resume.turnId, current.turnId)
  assert.equal(retry.state, 'pending')
  await assert.rejects(launch(b, retry.id), { code: 'not_approved' })
  approve(b, retry.id)
  assert.equal((await launch(b, retry.id)).current.historyVerified, true)
})
