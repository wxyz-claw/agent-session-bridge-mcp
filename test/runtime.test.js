import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Bridge } from '../src/bridge.js'

const binary = fileURLToPath(new URL('./fixture/codex-double.js', import.meta.url))
const proposal = { workspace: 'shared', driver: 'codex', input: 'synthetic', operation: 'start' }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'runtime-test-'))
  const b = new Bridge({ directory })
  t.after(() => {
    b.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function start(model, approve = true) {
    const { task: { id } } = b.call('task_start', { ...proposal, model, operation: 'start-' + model })
    if (approve) b.decide({ id, operation: 'allow-' + model, decision: 'approve' })
    return id
  }
  const run = (id, options = {}, path = binary) =>
    b.run({ id, operation: id, timeout: 8000, ...options }, path)
  const status = id => b.call('task_status', { id }).task
  const cancel = id => b.call('task_cancel', { id, operation: 'stop-' + id }).task
  return { b, directory, start, run, status, cancel }
}

test('only the operator can launch an explicitly approved single-turn proposal', async t => {
  const { b, start, run, status, cancel } = fixture(t)
  for (const extra of [{ model: 'ok', steps: 2 }, { model: 'ok', driver: 'echo' },
    { model: 'bad name' }, { model: 'ok', input: 'x'.repeat(8193) }]) {
    assert.throws(() => b.call('task_start', { ...proposal, ...extra }), { code: 'invalid_argument' })
  }
  const id = start('ok', false)
  for (const op of ['task_run', 'task_recover', 'task_decide']) {
    assert.throws(() => b.call(op, { id }), { code: 'unknown_tool' })
  }
  await assert.rejects(run(id), { code: 'not_approved' })
  assert.equal(cancel(id).state, 'cancelled')
  await assert.rejects(run(id), { code: 'not_approved' })
  const approved = start('slow')
  await assert.rejects(run(approved, { port: 1 }), { code: 'invalid_argument' })
  await assert.rejects(run(approved, {}, 'relative'), { code: 'invalid_binary' })
  assert.equal(status(approved).state, 'approved')
  assert.equal(cancel(approved).state, 'cancelled')
  const preparing = start('setup-hang')
  const worker = run(preparing)
  assert.equal(status(preparing).state, 'preparing')
  assert.equal(cancel(preparing).state, 'cancelled')
  assert.equal((await worker).current.state, 'cancelled')
})

test('a concurrent retry launches once and only the matching turn completes', async t => {
  const { b, start, run, status } = fixture(t)
  const id = start('ok')
  const children = []
  const spawns = channel('child_process')
  const track = event => children.push(event.process)
  spawns.subscribe(track)
  t.after(() => spawns.unsubscribe(track))
  const [first, duplicate] = await Promise.all([run(id), run(id)])
  assert.equal(first.replayed, false)
  assert.equal(duplicate.replayed, true)
  assert.deepEqual(duplicate.task, first.task)
  assert.equal(first.task.state, 'preparing')
  assert.deepEqual(first.current, status(id))
  assert.equal(first.current.state, 'completed')
  assert.equal(first.current.result, proposal.input)
  assert.equal(first.current.threadId, 'sim-thread')
  assert.equal(first.current.turnId, 'sim-turn')
  assert.equal(b.call('operation_status', { operation: id }).task.state, 'preparing')
  await assert.rejects(run(id, { timeout: 9000 }), { code: 'operation_conflict' })
  assert.equal(children.filter(child => child.spawnfile === binary).length, 1)
})

test('setup failures stop before submission', async t => {
  const { directory, start, run } = fixture(t)
  for (const [id, args, path, reason] of [
    [start('missing'), {}, join(directory, 'absent'), 'binary_unavailable'],
    [start('ok'), { port: 11435 }, binary, 'unexpected_config'],
    [start('unsafe'), {}, binary, 'unexpected_thread']
  ]) {
    const { current } = await run(id, args, path)
    assert.equal(current.state, 'failed')
    assert.equal(current.reason, reason)
    assert.equal(current.threadId, undefined)
  }
})

test('declines all runtime permissions and retains only a stable failure code', async t => {
  const { start, run } = fixture(t)
  assert.equal((await run(start('approval'))).current.result, 'declined')
  const failure = await run(start('fail'))
  assert.equal(failure.current.state, 'failed')
  assert.equal(failure.current.reason, 'turn_failed')
  assert.doesNotMatch(JSON.stringify(failure), /synthetic_private_error/)
})

test('lost reply after submission stays unknown across retries', async t => {
  const { b, start, run } = fixture(t)
  const id = start('crash')
  const { current } = await run(id)
  assert.equal(current.state, 'unknown')
  assert.equal(current.threadId, 'sim-thread')
  assert.equal(current.turnId, undefined)
  const retry = await run(id)
  assert.equal(retry.replayed, true)
  assert.deepEqual(retry.current, current)
  await assert.rejects(run(id, { operation: 'again' }), { code: 'not_approved' })
  assert.throws(() => b.recover({ id, operation: 'recover' }), { code: 'not_in_flight' })
})

test('same-workspace turns run independently and interrupt acknowledgements can race completion', async t => {
  const { b, start, run, status, cancel } = fixture(t)
  const ids = [start('slow'), start('race')]
  const both = Promise.all(ids.map(id => run(id)))
  const deadline = Date.now() + 5000
  while (Date.now() < deadline && !ids.every(id => status(id).turnId)) await delay(10)
  assert.ok(ids.every(id => status(id).turnId))
  assert.deepEqual(ids.map(id => status(id).state), ['active', 'active'])
  assert.throws(() => b.recover({ id: ids[0], operation: 'early' }), { code: 'not_expired' })
  assert.deepEqual(ids.map(id => cancel(id).state), ['cancelling', 'cancelling'])
  const [slow, race] = await both
  assert.equal(slow.current.state, 'cancelled')
  assert.equal(race.current.state, 'completed')
  assert.equal(race.current.result, 'won')
})

test('timeouts distinguish setup failure, interrupted turn and unconfirmed submission', async t => {
  const { start, run } = fixture(t)
  const results = await Promise.all(['setup-hang', 'slow', 'hang'].map(model =>
    run(start(model), { timeout: 2000 })))
  assert.deepEqual(results.map(({ current }) => [current.state, current.reason]), [
    ['failed', 'timeout'], ['interrupted', 'timeout'], ['unknown', 'timeout_unconfirmed']
  ])
})

test('terminal evidence can precede the turn reply or follow an interrupt error', async t => {
  const { start, run, status, cancel } = fixture(t)
  assert.equal((await run(start('early'))).current.result, 'early reply')
  const id = start('late')
  const running = run(id)
  const limit = Date.now() + 4000
  while (!status(id).turnId && Date.now() < limit) await delay(10)
  assert.equal(cancel(id).state, 'cancelling')
  assert.equal((await running).current.result, 'late reply')
})
