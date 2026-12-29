import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const executable = fileURLToPath(new URL('../src/cli.js', import.meta.url))
const binary = fileURLToPath(new URL('./fixture/account-double.js', import.meta.url))
const task = { driver: 'codex', workspace: 'lesson', operation: 'first', input: 'Explain the example.' }

function fixture(t, mode = 'signed') {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-account-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const state = join(dir, 'state')
  const root = join(dir, 'repo')
  const home = join(dir, mode)
  const log = join(dir, 'observed')
  mkdirSync(root)
  mkdirSync(home, { mode: 0o700 })
  function command(args, error) {
    const run = spawnSync(process.execPath, [executable, ...args, '--state', state], {
      cwd: dir, encoding: 'utf8', timeout: 10000,
      env: { HOME: dir, TMPDIR: dir, PATH: '/usr/bin:/bin',
        BRIDGE_TEST_INHERIT: 'synthetic-metadata', OPENAI_BASE_URL: 'https://example.invalid' }
    })
    assert.ifError(run.error)
    assert.doesNotMatch(run.stdout + run.stderr, /synthetic-metadata/)
    assert.equal(run.status, error ? 1 : 0, run.stderr)
    if (error) {
      assert.equal(run.stdout, '')
      assert.ok(run.stderr.includes(JSON.stringify({ code: error })), run.stderr)
    } else return JSON.parse(run.stdout)
  }
  const init = error => command(['init', '--root', root, '--project', 'lesson',
    '--codex', binary, '--chatgpt-home', home, '--default-model', 'ok'], error)
  const call = (name, args, error) => command(['call', name, JSON.stringify(args)], error)
  const observed = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
  return { init, call, command, home, observed, state, dir, root }
}

test('login check stops before a thread and each online turn needs its own approval', t => {
  const { init, command, call, home, observed, state } = fixture(t)
  init()
  const check = command(['check-login'])
  assert.equal(check.state, 'ready')
  assert.equal(check.provider, 'openai')
  assert.equal(check.turnSubmitted, false)
  assert.equal(observed().at(-1), 'account/read')
  for (const extra of [{ chatgptHome: home }, { port: 11434 }, { provider: 'openai' }]) {
    call('task_start', { ...task, ...extra }, 'invalid_argument')
  }
  const { task: { id } } = call('task_start', task)
  const review = command(['review', id])
  assert.equal(review.provider, 'openai')
  assert.equal(review.chatgptHome, home)
  assert.equal(review.port, null)
  assert.equal(observed().some(m => /^(thread|turn)\//.test(m)), false)
  const approve = (id, confirm, error) => command(['approve', id, '--confirm', confirm], error)
  const { current } = approve(id, review.confirm)
  assert.equal(current.state, 'completed')
  assert.equal(current.result, task.input)
  const { task: next } = call('task_continue', { id, operation: 'again', input: 'What else?' })
  approve(next.id, review.confirm, 'review_required')
  const follow = command(['review', next.id])
  assert.equal(follow.priorTurn, current.turnId)
  const result = approve(next.id, follow.confirm).current
  assert.equal(result.threadId, current.threadId)
  assert.equal(result.turnId, 'next-turn')
  assert.equal(result.result, 'What else?')
  assert.deepEqual(observed().filter(m => ['thread/start', 'thread/resume', 'turn/start'].includes(m)),
    ['thread/start', 'turn/start', 'thread/resume', 'turn/start'])
  assert.equal(JSON.stringify(call('task_status', { id })).includes(home), false)
  assert.equal(readFileSync(join(state, 'agent-session-bridge-mcp.sqlite')).includes('synthetic-metadata'), false)
})

for (const mode of ['out', 'other', 'custom', 'redirect']) {
  test('no dispatch with incompatible CLI account or provider configuration (' + mode + ')', t => {
    const { init, command, call, observed } = fixture(t, mode)
    init()
    const reason = ['custom', 'redirect'].includes(mode) ? 'unexpected_config' : 'chatgpt_login_required'
    command(['check-login'], reason)
    call('task_start', task, 'check_login_first')
    assert.equal(observed().filter(m => m === 'account/read').length, ['custom', 'redirect'].includes(mode) ? 0 : 1)
    assert.equal(observed().some(m => /^(thread|turn)\//.test(m)), false)
  })
}

test('losing the login after thread creation prevents the turn from being sent', t => {
  const { init, command, call, observed } = fixture(t, 'expired')
  init()
  command(['check-login'])
  const { task: { id } } = call('task_start', task)
  const { confirm } = command(['review', id])
  const { current } = command(['approve', id, '--confirm', confirm])
  assert.equal(current.state, 'failed')
  assert.equal(current.reason, 'chatgpt_login_required')
  assert.deepEqual(observed().slice(-3), ['account/read', 'thread/start', 'account/read'])
})

test('a private login directory without dotenv or custom config is required before launch', t => {
  for (const name of ['.env', 'config.toml', null]) {
    const { home, init, observed } = fixture(t)
    if (name) writeFileSync(join(home, name), '# synthetic\n')
    else chmodSync(home, 0o755)
    init('unsafe_chatgpt_home')
    assert.deepEqual(observed(), [])
  }
})

test('a proposal cannot be approved or continued with a different login directory', t => {
  const { init, command, call, observed, state, home } = fixture(t)
  assert.equal(JSON.stringify(init()).includes(home), false)
  command(['check-login'])
  const prior = observed()
  const { task: { id } } = call('task_start', task)
  const review = command(['review', id])
  const file = join(state, 'project.json')
  const profile = JSON.parse(readFileSync(file, 'utf8'))
  const nextHome = home + '-changed'
  mkdirSync(nextHome, { mode: 0o700 })
  const rebind = chatgptHome => writeFileSync(file, JSON.stringify({ ...profile, chatgptHome }))
  rebind(nextHome)
  command(['approve', id, '--confirm', review.confirm], 'session_endpoint_changed')
  assert.deepEqual(observed(), prior)
  rebind(home)
  assert.equal(command(['approve', id, '--confirm', review.confirm]).current.state, 'completed')
  rebind(nextHome)
  call('task_continue', { id, input: 'Continue.', operation: 'more' }, 'session_endpoint_changed')
  assert.equal(observed().filter(m => m === 'turn/start').length, 1)
})

test('new startup configuration blocks even a previously reviewed task', t => {
  const { init, command, call, observed, home } = fixture(t)
  init()
  command(['check-login'])
  const { task: { id } } = call('task_start', task)
  const { confirm } = command(['review', id])
  const prior = observed()
  writeFileSync(join(home, '.env'), '# synthetic\n')
  command(['approve', id, '--confirm', confirm], 'unsafe_chatgpt_home')
  command(['check-login'], 'unsafe_chatgpt_home')
  assert.equal(call('task_status', { id }).task.state, 'pending')
  assert.deepEqual(observed(), prior)
})

for (const mode of ['signed', 'switch', 'email', 'workspace']) {
  test('a changed identity blocks the same home before dispatch (' + mode + ')', t => {
    const { init, command, call, observed, home, state } = fixture(t, mode)
    init()
    command(['check-login'])
    const pin = join(state, 'login-binding.json')
    const before = readFileSync(pin, 'utf8')
    assert.doesNotMatch(before, /synthetic-metadata/)
    const { task: { id } } = call('task_start', task)
    const { confirm } = command(['review', id])
    if (mode !== 'switch') {
      writeFileSync(join(home, '..', 'changed'), '')
      command(['check-login'], 'login_changed')
    }
    const { current } = command(['approve', id, '--confirm', confirm])
    assert.equal(current.state, 'failed')
    assert.equal(current.reason, 'login_changed')
    assert.equal(observed().includes('turn/start'), false)
    assert.equal(readFileSync(pin, 'utf8'), before)
    assert.equal(JSON.stringify(current).includes(JSON.parse(before).tag), false)
  })
}

test('a home alias, overlapping path or mixed provider is rejected before launch', t => {
  const { dir, home, init, command, observed, root } = fixture(t)
  const common = ['init', '--root', root, '--project', 'lesson', '--codex', binary, '--chatgpt-home']
  command([...common, home, '--port', '11434'], 'invalid_project')
  mkdirSync(join(root, 'login'), { mode: 0o700 })
  command([...common, join(root, 'login')], 'unsafe_chatgpt_home')
  symlinkSync(home, join(dir, '.codex'))
  init('unsafe_chatgpt_home')
  assert.deepEqual(observed(), [])
})

test('a different CLI version never receives the login home', t => {
  const { dir, home, command, root } = fixture(t)
  const wrong = join(dir, 'wrong-cli')
  writeFileSync(wrong, '#!/bin/sh\n[ "$1" = --version ] && [ "$(basename "$CODEX_HOME")" = codex ] && echo "codex-cli 0.0.1"\n', { mode: 0o700 })
  command(['init', '--root', root, '--project', 'lesson', '--codex', wrong, '--chatgpt-home', home])
  command(['check-login'], 'unsupported_cli')
})
