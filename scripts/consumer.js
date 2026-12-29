// Build the same tarball a consumer would receive. Never contact a registry.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import pkg from '../package.json' with { type: 'json' }

const root = fileURLToPath(new URL('../', import.meta.url))
const work = mkdtempSync(join(tmpdir(), 'agent-session-bridge-mcp-install-'))
const env = {
  PATH: process.env.PATH, HOME: work, npm_config_offline: 'true',
  npm_config_ignore_scripts: 'true', npm_config_audit: 'false', npm_config_fund: 'false',
  npm_config_update_notifier: 'false', npm_config_cache: join(work, 'cache')
}
function run(program, args, cwd = work) {
  return execFileSync(program, args, { encoding: 'utf8', cwd, env, timeout: 30000 })
}

try {
  const [pack] = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', work], root))
  const paths = pack.files.map(f => f.path).sort()
  assert.deepEqual(paths, [...pkg.files, 'package.json', 'README.md'].sort())
  assert.equal(pkg.private, true)
  assert.equal(pkg.license, 'MIT')
  for (const kind of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundledDependencies']) {
    assert.deepEqual(Object.keys(pkg[kind] ?? {}), [])
  }
  writeFileSync(join(work, 'package.json'), '{"name":"fixture","version":"0.0.0","private":true}')
  run('npm', ['install', '--no-save', './' + pack.filename])
  const bin = join(work, 'node_modules/.bin/agent-session-bridge-mcp')
  assert.equal(run(bin, ['--version']).trim(), pkg.version)
  assert.deepEqual(JSON.parse(run(bin, ['self-test'])), {
    result: 'pass', transport: 'stdio', offline: true, reconnected: true, replayed: true
  })
  const demo = JSON.parse(run(bin, ['demo']))
  assert.equal(demo.result, 3)
  assert.equal(demo.retryReusedTask, true)
  assert.deepEqual(demo.states, ['pending', 'running', 'running', 'completed'])
  const call = (name, args) => JSON.parse(run(bin, [
    'call', name, JSON.stringify(args), '--state', join(work, 'example')
  ]))
  const spec = { operation: 'one', driver: 'echo', input: 'hello', workspace: 'sample' }
  const { task } = call('task_start', spec)
  assert.equal(task.state, 'pending')
  assert.equal(call('task_start', spec).task.id, task.id)
  call('task_decide', { operation: 'grant', id: task.id, decision: 'approve' })
  assert.equal(call('task_step', { operation: 'tick', id: task.id }).task.result, 'hello')
  assert.equal(call('task_status', { id: task.id }).task.state, 'completed')
  run(process.execPath, ['--input-type=module', '-e',
    "import { Bridge } from 'agent-session-bridge-mcp'; new Bridge().close()"])
  console.log(JSON.stringify({ installed: pack.id, files: paths, offline: true, result: 'pass' }))
} finally {
  rmSync(work, { recursive: true, force: true })
}
