import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const cli = fileURLToPath(new URL('./cli.js', import.meta.url))
const protocolVersion = '2025-11-25'

// Exercise the installed entry point and disk store without using operator state.
export function smoke() {
  const cwd = mkdtempSync(join(tmpdir(), 'bridge smoke-'))
  const state = join(cwd, 'private state')
  function run(args, input) {
    return execFileSync(process.execPath, [cli, ...args, '--state', state], {
      cwd, env: { HOME: cwd, TMPDIR: cwd, PATH: '/usr/bin:/bin' },
      input, encoding: 'utf8', timeout: 10000, maxBuffer: 65536, stdio: 'pipe'
    })
  }
  function connect(calls) {
    const frames = [
      { id: 1, method: 'initialize', params: {
        protocolVersion, capabilities: {}, clientInfo: { name: 'smoke', version: '1' }
      } },
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/list' },
      ...calls.map(([name, args], index) => ({
        id: index + 3, method: 'tools/call', params: { name, arguments: args }
      }))
    ]
    const input = frames.map(frame => JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n').join('')
    const replies = run(['serve'], input).trimEnd().split('\n').map(line => JSON.parse(line))
    assert.equal(replies.length, calls.length + 2)
    for (const [index, reply] of replies.entries()) {
      assert.equal(reply.jsonrpc, '2.0')
      assert.equal(reply.id, index + 1)
    }
    const [hello, catalog, ...results] = replies
    assert.equal(hello.result.protocolVersion, protocolVersion)
    assert.ok(hello.result.capabilities.tools)
    const names = catalog.result.tools.map(tool => tool.name)
    for (const name of ['task_decide', 'task_run', 'task_recover']) assert(!names.includes(name))
    return results.map(({ result, error }, i) => {
      if (calls[i][0] === 'task_decide') {
        assert.equal(error.code, -32602)
        return
      }
      assert(names.includes(calls[i][0]))
      assert(!error && !result.isError)
      return JSON.parse(result.content[0].text)
    })
  }

  try {
    const request = { operation: 'start', workspace: 'sample', driver: 'echo', input: 'hello' }
    const [start] = connect([['task_start', request]])
    assert.equal(start.task.state, 'pending')
    const { id } = start.task
    const decision = { operation: 'grant', decision: 'approve', id }
    const [, pending] = connect([['task_decide', decision], ['task_status', { id }]])
    assert.equal(pending.task.state, 'pending')
    const approved = JSON.parse(run(['call', 'task_decide', JSON.stringify(decision)]))
    assert.equal(approved.task.state, 'running')
    const step = { id, operation: 'step' }
    const [done, retry, status, receipt] = connect([
      ['task_step', step], ['task_step', step], ['task_status', { id }],
      ['operation_status', { operation: 'start' }]
    ])
    assert.equal(done.task.state, 'completed')
    assert.equal(done.task.result, request.input)
    assert.deepEqual(retry, { ...done, replayed: true })
    assert.deepEqual(status.task, done.task)
    assert.deepEqual(receipt.task, start.task)
    return { result: 'pass', transport: 'stdio', offline: true, reconnected: true, replayed: true }
  } finally {
    rmSync(cwd, { recursive: true, force: true })
  }
}
