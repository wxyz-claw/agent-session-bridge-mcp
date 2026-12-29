import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmodSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Bridge, BridgeError } from '../src/bridge.js'

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
const proposal = { operation: 'create', workspace: 'docs', driver: 'word-count', input: 'a b c' }
const rejects = (fn, code) => assert.throws(fn, e => e instanceof BridgeError && e.code === code)
const approve = (b, id, operation = 'approve') => b.decide({ operation, id, decision: 'approve' })
const step = (b, id, operation = 'step') => b.call('task_step', { operation, id })
const cancel = (b, id, operation = 'cancel') => b.call('task_cancel', { operation, id })
const start = (b, args = {}) => b.call('task_start', { ...proposal, ...args }).task.id
const status = (b, id) => b.call('task_status', { id }).task

function temp(t) {
  const directory = mkdtempSync(join(tmpdir(), 'agent-session-bridge-mcp-test-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

function open(t, directory, owner) {
  const b = new Bridge({ directory, owner })
  t.after(() => b.close())
  return b
}

test('no implicit approval, changed request or second decision', t => {
  const b = open(t)
  const id = start(b)
  rejects(() => step(b, id), 'not_running')
  rejects(() => b.call('task_decide', { id, operation: 'x', decision: 'approve' }), 'unknown_tool')
  rejects(() => b.decide({ id, operation: 'x', decision: 'yes' }), 'invalid_argument')
  rejects(() => start(b, { input: 'changed' }), 'operation_conflict')
  rejects(() => cancel(b, id, 'create'), 'operation_conflict')
  const denied = b.decide({ id, operation: 'no', decision: 'deny' })
  assert.equal(denied.task.state, 'denied')
  rejects(() => approve(b, id), 'not_pending')
  rejects(() => step(b, id), 'not_running')
  rejects(() => cancel(b, id), 'terminal')
  assert.deepEqual(status(b, id), denied.task)
})

test('retries return the original receipt, including after a restart', t => {
  const dir = temp(t)
  const b = new Bridge({ directory: dir })
  const id = start(b, { steps: 2 })
  approve(b, id)
  const first = step(b, id)
  assert.equal(first.task.progress, 1)
  b.close()
  const next = open(t, dir)
  assert.equal(status(next, id).state, 'running')
  assert.deepEqual(step(next, id), { ...first, replayed: true })
  assert.equal(step(next, id, 'finish').task.result, 3)
  const replay = next.call('task_start', { steps: 2, ...proposal })
  assert.equal(replay.task.state, 'pending')
  assert.equal(replay.task.id, id)
  assert.equal(replay.replayed, true)
  assert.equal(next.call('operation_status', { operation: 'approve' }).task.state, 'running')
  rejects(() => cancel(next, id), 'terminal')
  rejects(() => step(next, id, 'extra'), 'not_running')
  assert.equal(status(next, id).state, 'completed')
  assert.equal(statSync(join(dir, 'agent-session-bridge-mcp.sqlite')).mode & 0o077, 0)
})

test('defaults canonicalize, snapshots are isolated, failure releases workspace', t => {
  const b = open(t)
  const { task } = b.call('task_start', { ...proposal, driver: 'fail' })
  task.input = 'mutated'
  assert.equal(status(b, task.id).input, proposal.input)
  assert.equal(start(b, { steps: 1, driver: 'fail' }), task.id)
  approve(b, task.id)
  const failed = step(b, task.id).task
  assert.equal(failed.state, 'failed')
  assert.equal(failed.result, 'simulated_failure')
  const replacement = start(b, { operation: 'new' })
  assert.equal(approve(b, replacement, 'next').task.state, 'running')
})

test('owner namespaces include reads, mutations, operation keys and cursors', t => {
  const dir = temp(t)
  const a = open(t, dir, 'a')
  const b = open(t, dir, 'b')
  const id = start(a)
  rejects(() => b.call('operation_status', { operation: 'create' }), 'not_found')
  const other = start(b)
  assert.notEqual(id, other)
  rejects(() => status(b, id), 'not_found')
  rejects(() => b.call('task_list', { after: id }), 'not_found')
  rejects(() => approve(b, id), 'not_found')
  rejects(() => cancel(b, id), 'not_found')
  rejects(() => step(b, id), 'not_found')
  approve(a, id)
  rejects(() => approve(b, other), 'workspace_busy')
  assert.equal(cancel(a, id).task.state, 'cancelled')
  assert.equal(approve(b, other).task.state, 'running')
  assert.deepEqual(b.call('task_list').tasks.map(task => task.id), [other])
})

test('capacity and workspace are shared across owners, no implicit queue', t => {
  const dir = temp(t)
  const a = open(t, dir, 'a')
  const b = open(t, dir, 'b')
  const first = start(a)
  const second = start(b, { workspace: 'other' })
  const third = start(b, { workspace: 'third', operation: 'three' })
  approve(a, first)
  approve(b, second)
  rejects(() => approve(b, third, 'wait'), 'capacity')
  rejects(() => b.call('operation_status', { operation: 'wait' }), 'not_found')
  step(b, second)
  assert.equal(status(b, third).state, 'pending')
  assert.equal(approve(b, third, 'wait').task.state, 'running')
  assert.equal(cancel(b, third).task.state, 'cancelled')
  assert.equal(cancel(b, third).replayed, true)
  rejects(() => step(b, third, 'late'), 'not_running')
})

test('listing uses a bounded creation cursor across state changes', t => {
  const b = open(t)
  const ids = Array.from({ length: 23 }, (_, i) => start(b, { operation: 'create-' + i }))
  const page = b.call('task_list')
  assert.equal(page.next, ids[9])
  cancel(b, ids[9])
  const second = b.call('task_list', { after: page.next })
  const third = b.call('task_list', { after: second.next })
  assert.equal(third.next, null)
  assert.deepEqual([...page.tasks, ...second.tasks, ...third.tasks].map(t => t.id), ids)
})

test('rejects out-of-contract inputs before recording any work', t => {
  const b = open(t)
  for (const fields of [
    { owner: 'b' }, { driver: 'shell' }, { workspace: '../somewhere' },
    { operation: '' }, { operation: 'x'.repeat(65) }, { steps: 0 }, { steps: 21 },
    { steps: 1.5 }, { steps: '1' }, { input: null }, { input: 'x'.repeat(513) },
    { input: '\0' }, { input: '\ud800' }, { approved: true }
  ]) rejects(() => start(b, fields), 'invalid_argument')
  rejects(() => new Bridge({ owner: 'bad owner' }), 'invalid_owner')
  assert.deepEqual(b.call('task_list'), { tasks: [], next: null })
  const id = start(b, { input: '🌱'.repeat(512) })
  assert.equal(status(b, id).input.length, 1024)
})

test('a failed receipt write rolls back the transition and admission', t => {
  const dir = temp(t)
  const b = open(t, dir)
  const id = start(b)
  const disk = new DatabaseSync(join(dir, 'agent-session-bridge-mcp.sqlite'))
  t.after(() => disk.close())
  disk.exec(`CREATE TRIGGER fail_commit BEFORE INSERT ON receipts
    BEGIN SELECT RAISE(ABORT, 'synthetic_write_failure'); END`)
  assert.throws(() => approve(b, id), /synthetic_write_failure/)
  assert.equal(status(b, id).state, 'pending')
  rejects(() => b.call('operation_status', { operation: 'approve' }), 'not_found')
  disk.exec('DROP TRIGGER fail_commit')
  assert.equal(approve(b, id).replayed, false)
})

test('refuses shared, symlinked and unrelated state', t => {
  const directory = temp(t)
  chmodSync(directory, 0o755)
  rejects(() => new Bridge({ directory }), 'unsafe_state')
  chmodSync(directory, 0o700)
  const link = join(directory, 'shortcut')
  symlinkSync(directory, link)
  rejects(() => new Bridge({ directory: link }), 'unsafe_state')
  const file = join(directory, 'agent-session-bridge-mcp.sqlite')
  const db = new DatabaseSync(file)
  db.exec('CREATE TABLE unrelated (value TEXT)')
  db.close()
  chmodSync(file, 0o600)
  rejects(() => new Bridge({ directory }), 'incompatible_state')
})

test('parallel CLI processes share one receipt and one workspace slot', { timeout: 20000 }, async t => {
  const directory = temp(t)
  async function cliCall(name, args) {
    const { stdout } = await promisify(execFile)(process.execPath,
      [cli, 'call', name, JSON.stringify(args), '--state', directory], { timeout: 6000 })
    return JSON.parse(stdout)
  }
  const receipts = await Promise.all(Array.from({ length: 6 }, () => cliCall('task_start', proposal)))
  assert.equal(receipts.filter(r => !r.replayed).length, 1)
  assert.equal(new Set(receipts.map(r => r.task.id)).size, 1)
  const b = open(t, directory)
  const ids = [receipts[0].task.id, start(b, { operation: 'second' })]
  const results = await Promise.allSettled(ids.map((id, i) => cliCall('task_decide', {
    id, decision: 'approve', operation: 'grant-' + i
  })))
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  const { stderr } = results.find(r => r.status === 'rejected').reason
  assert.equal(JSON.parse(stderr.split('\n').find(s => s.startsWith('{'))).code, 'workspace_busy')
  assert.deepEqual(ids.map(id => status(b, id).state).sort(), ['pending', 'running'])
})
