import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { Bridge } from '../src/bridge.js'

const binary = fileURLToPath(new URL('./fixture/codex-double.js', import.meta.url))
const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))

function workspace(t) {
  const directory = mkdtempSync(join(tmpdir(), 'bridge-crash-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

test('worker death after submission fences the task and preserves the original receipt', async t => {
  const directory = workspace(t)
  const b = new Bridge({ directory })
  const { task: { id } } = b.call('task_start', {
    operation: 'start', driver: 'codex', model: 'hang', workspace: 'shared', input: 'sample'
  })
  b.decide({ id, operation: 'permit', decision: 'approve' })
  const args = { id, operation: 'run', timeout: 15000 }
  const worker = spawn(process.execPath, [cli, 'call', 'task_run', JSON.stringify(args),
    '--state', directory, '--codex', binary], {
    env: { HOME: directory, TMPDIR: directory, PATH: '/usr/bin:/bin' }, stdio: 'ignore'
  })
  const closed = once(worker, 'close')
  let active
  try {
    const limit = Date.now() + 6000
    do {
      await wait(20)
      active = b.call('task_status', { id }).task
    } while (Date.now() < limit && !active.turnId)
    assert.equal(active.state, 'active')
    assert.equal(active.turnId, 'sim-turn')
  } finally {
    worker.kill('SIGKILL')
    await closed
    b.close()
  }
  const fresh = new Bridge({ directory })
  t.after(() => fresh.close())
  const recovery = { id, operation: 'recover' }
  assert.throws(() => fresh.recover(recovery), { code: 'not_expired' })
  t.mock.method(Date, 'now', () => active.recoverAfter + 1)
  const recovered = fresh.recover(recovery)
  assert.equal(recovered.task.state, 'unknown')
  assert.equal(recovered.task.reason, 'worker_lost')
  assert.equal(fresh.recover(recovery).replayed, true)
  const retry = await fresh.run(args, binary)
  assert.equal(retry.replayed, true)
  assert.equal(retry.task.state, 'preparing')
  assert.deepEqual(retry.current, recovered.task)
  await assert.rejects(fresh.run({ ...args, operation: 'second' }, binary), { code: 'not_approved' })
})

test('the previous store format upgrades in place and preserves pending simulation receipts', t => {
  const directory = workspace(t)
  const request = { operation: 'request', workspace: 'sample', driver: 'echo', input: 'hello' }
  const previous = new Bridge({ directory })
  const { task } = previous.call('task_start', request)
  previous.close()

  // Reconstruct the narrower v1 state constraint using synthetic rows only.
  const db = new DatabaseSync(join(directory, 'agent-session-bridge-mcp.sqlite'))
  db.exec(`
    BEGIN;
    ALTER TABLE tasks RENAME TO newer;
    CREATE TABLE tasks (
      seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, owner TEXT NOT NULL, workspace TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','running','completed','failed','denied','cancelled')),
      snapshot TEXT NOT NULL
    ) STRICT;
    INSERT INTO tasks SELECT * FROM newer;
    DROP TABLE newer;
    CREATE INDEX by_owner ON tasks(owner, seq);
    CREATE UNIQUE INDEX occupied ON tasks(workspace) WHERE state = 'running';
    PRAGMA user_version = 1;
    COMMIT;
  `)
  db.close()
  const upgraded = new Bridge({ directory })
  t.after(() => upgraded.close())
  assert.deepEqual(upgraded.call('task_status', { id: task.id }).task, task)
  assert.equal(upgraded.call('task_start', request).replayed, true)
  const native = upgraded.call('task_start', {
    ...request, operation: 'second', driver: 'codex', model: 'ok'
  })
  const decision = upgraded.decide({ id: native.task.id, operation: 'go', decision: 'approve' })
  assert.equal(decision.task.state, 'approved')
})

test('expired preparation and a late worker cannot reverse a recovery decision', async t => {
  const directory = workspace(t)
  const b = new Bridge({ directory })
  t.after(() => b.close())
  const { task: { id } } = b.call('task_start', {
    operation: 'begin', driver: 'codex', model: 'setup-hang', workspace: 'lab', input: 'sample'
  })
  b.decide({ id, operation: 'allow', decision: 'approve' })
  const args = { id, operation: 'launch', timeout: 10000 }
  const pending = b.run(args, binary)
  const preparing = b.call('task_status', { id }).task
  assert.equal(preparing.state, 'preparing')
  t.mock.method(Date, 'now', () => preparing.recoverAfter + 1)
  const { task } = b.recover({ id, operation: 'recover' })
  assert.equal(task.state, 'failed')
  assert.equal(task.reason, 'worker_lost')
  assert.deepEqual((await pending).current, task)
  const retry = await b.run(args, binary)
  assert.equal(retry.replayed, true)
  assert.deepEqual(retry.current, task)
})

test('a late interrupt after operator recovery cannot replace an unknown outcome', async t => {
  const directory = workspace(t)
  const b = new Bridge({ directory })
  t.after(() => b.close())
  const { task: { id } } = b.call('task_start', {
    operation: 'begin', driver: 'codex', model: 'slow', workspace: 'lab', input: 'sample'
  })
  b.decide({ id, operation: 'allow', decision: 'approve' })
  const pending = b.run({ id, operation: 'launch', timeout: 10000 }, binary)
  let task
  const limit = Date.now() + 5000
  do {
    await wait(10)
    task = b.call('task_status', { id }).task
  } while (!task.turnId && Date.now() < limit)
  assert.ok(task.turnId)
  assert.equal(b.call('task_cancel', { id, operation: 'stop' }).task.state, 'cancelling')
  t.mock.method(Date, 'now', () => task.recoverAfter + 1)
  const recovered = b.recover({ id, operation: 'recover' }).task
  assert.equal(recovered.state, 'unknown')
  assert.deepEqual((await pending).current, recovered)
  assert.throws(() => b.call('task_continue', { id, operation: 'follow', input: 'sample' }),
    { code: 'session_uncertain' })
})
