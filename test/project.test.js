import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Bridge } from '../src/bridge.js'

const executable = fileURLToPath(new URL('../src/cli.js', import.meta.url))
const binary = fileURLToPath(new URL('./fixture/codex-double.js', import.meta.url))
const task = { driver: 'codex', input: 'Explain the sample.', operation: 'first', workspace: 'lesson' }

function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'example project-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const state = join(dir, 'state')
  const root = join(dir, 'repo')
  mkdirSync(root)
  function cli(args, error) {
    const run = spawnSync(process.execPath, [executable, ...args], {
      cwd: dir, env: { HOME: dir, TMPDIR: dir, PATH: '/usr/bin:/bin' },
      encoding: 'utf8', timeout: 10000
    })
    assert.ifError(run.error)
    assert.equal(run.status, error ? 1 : 0, run.stderr)
    if (error) {
      assert.equal(run.stdout, '')
      assert.ok(run.stderr.includes(JSON.stringify({ code: error })), run.stderr)
    } else return JSON.parse(run.stdout)
  }
  const setup = ['init', '--root', root, '--project', 'lesson', '--default-model', 'ok', '--codex', binary]
  const config = cli([...setup, '--state', state])
  const command = (args, error) => cli([...args, '--state', state], error)
  const call = (name, args, error) => command(['call', name, JSON.stringify(args)], error)
  return { dir, state, root, config, cli, call, setup, command }
}

test('operator init emits a usable host command, refuses missing state and pins one project', t => {
  const { dir, state, root, config, cli, call, setup, command } = fixture(t)
  const missing = join(dir, 'typo')
  cli(['config', '--state', missing], 'project_not_found')
  cli(['serve', '--state', missing, '--project', 'lesson'], 'project_not_found')
  cli(['call', 'task_list', '{}', '--state', missing], 'state_not_found')
  assert.equal(existsSync(missing), false)
  cli([...setup, '--state', join(root, 'db')], 'state_inside_project')
  command(setup, 'state_exists')
  command(['serve', '--project', 'other'], 'wrong_project')
  command(['serve', '--owner', 'another'], 'project_override')
  assert.deepEqual(command(['config']), config)
  const { command: program, args } = config.mcpServers['agent-session-bridge-mcp']
  const frames = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25',
      capabilities: {}, clientInfo: { name: 'sample', version: '1' } } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/call', params: { name: 'task_start', arguments: task } }
  ]
  const result = spawnSync(program, args, {
    cwd: root, env: { PATH: '', HOME: dir }, encoding: 'utf8', timeout: 5000,
    input: frames.map(frame => JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n').join('')
  })
  assert.equal(result.status, 0, result.stderr)
  const { result: reply } = JSON.parse(result.stdout.trim().split('\n').at(-1))
  const { task: pending } = JSON.parse(reply.content[0].text)
  assert.equal(pending.model, 'ok')
  assert.equal(pending.state, 'pending')
  assert.deepEqual(call('operation_status', { operation: task.operation }).task, pending)
  call('task_start', { ...task, operation: 'bad', workspace: 'other' }, 'wrong_project')
  call('task_start', { ...task, file: 'main.js' }, 'invalid_argument')
  call('task_decide', { id: pending.id, decision: 'approve', operation: 'bad' }, 'review_required')
  assert.equal(command(['deny', pending.id]).task.state, 'denied')
  command(['review', pending.id], 'check_task_status')
  assert.ok(existsSync(join(state, 'project.json')))
})

test('only reviewed bytes reach a turn, a follow-up needs a new decision', t => {
  const { root, call, command } = fixture(t)
  const { task: { id } } = call('task_start', task)
  const path = join(root, 'sample.js')
  const file = ['--file', 'sample.js']
  writeFileSync(path, 'return 42\n')
  const review = command(['review', id, ...file])
  assert.ok(review.input.includes('return 42'))
  writeFileSync(path, 'return 43\n')
  const approve = ['approve', id, ...file, '--confirm', review.confirm]
  command(approve, 'review_required')
  assert.equal(call('task_status', { id }).task.state, 'pending')
  writeFileSync(path, 'return 42\n')
  const { current } = command(approve)
  assert.equal(current.state, 'completed')
  assert.equal(current.result, review.input)
  assert.equal(current.input, task.input)
  command(approve, 'check_task_status')
  const { task: next } = call('task_continue', { id, operation: 'more', input: 'One more.' })
  command(['approve', next.id, '--confirm', review.confirm], 'review_required')
  const grant = command(['review', next.id])
  assert.equal(grant.priorTurn, current.turnId)
  assert.equal(grant.file, null)
  const result = command(['approve', next.id, '--confirm', grant.confirm])
  assert.equal(result.current.result, 'One more.')
  assert.equal(result.current.threadId, current.threadId)
  assert.equal(call('session_read', { id }).latestId, next.id)
})

test('operator context excludes hidden files, links, binary data, large files and escapes', t => {
  const { root, dir, call, command } = fixture(t)
  const { task: { id } } = call('task_start', task)
  writeFileSync(join(dir, 'outside'), 'other')
  writeFileSync(join(root, '.env'), 'hidden')
  symlinkSync(join(dir, 'outside'), join(root, 'link'))
  linkSync(join(dir, 'outside'), join(root, 'hard'))
  writeFileSync(join(root, 'large'), 'x'.repeat(16385))
  writeFileSync(join(root, 'binary'), Buffer.from([0, 255]))
  for (const name of ['../outside', '.env', 'link', 'hard', 'large', 'binary', join(dir, 'outside')]) {
    command(['review', id, '--file', name], 'unsafe_file')
  }
  assert.equal(call('task_status', { id }).task.state, 'pending')
})

test('restart after consent keeps the approval bound to the reviewed input', async t => {
  const { state, command, call } = fixture(t)
  const { task: { id } } = call('task_start', task)
  const { confirm, ...preview } = command(['review', id])
  const bridge = new Bridge({ directory: state })
  try {
    bridge.decide({ id, operation: 'grant-' + confirm.slice(0, 48), decision: 'approve' }, confirm)
    await assert.rejects(bridge.run({ id, operation: 'mismatch' }, binary), { code: 'review_required' })
    await assert.rejects(bridge.run({ id, operation: 'changed' }, binary,
      { ...preview, input: 'different text' }), { code: 'review_required' })
  } finally { bridge.close() }
  assert.equal(command(['approve', id, '--confirm', confirm]).current.state, 'completed')
})

test('operator preview preserves readable Unicode and escapes terminal direction controls', t => {
  const { state, dir, call } = fixture(t)
  const input = '请检查空输入。 \u202e line\u2028separator \u001b[31m'
  const { task: { id } } = call('task_start', { ...task, input })
  const result = spawnSync(process.execPath, [executable, 'review', id, '--state', state], {
    cwd: dir, env: { HOME: dir, PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 5000
  })
  assert.equal(result.status, 0)
  assert.ok(result.stdout.includes('请检查空输入。'))
  assert.doesNotMatch(result.stdout, /[\u202e\u2028\u001b]/u)
  assert.equal(JSON.parse(result.stdout).input, input)
})
