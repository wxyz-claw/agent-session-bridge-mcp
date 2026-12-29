import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { serve } from '../src/mcp.js'

const cli = fileURLToPath(new URL('../src/cli.js', import.meta.url))
const proposal = { operation: 'start-1', workspace: 'w', driver: 'echo', input: 'hello', steps: 1 }

function client(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bridge-test-'))
  const options = ['--state', dir, '--owner', 'demo']
  const server = spawn(process.execPath, [cli, 'serve', ...options], {
    stdio: ['pipe', 'pipe', 'inherit'],
  })
  const closed = once(server, 'close')
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL')
    await closed
    rmSync(dir, { recursive: true, force: true })
  })

  const replies = createInterface({ input: server.stdout })[Symbol.asyncIterator]()
  function send(message) {
    server.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  }
  function wait(requestId, id) {
    send({ method: 'tools/call', id: requestId,
      params: { name: 'task_wait', arguments: { id, timeout: 30000 } } })
  }
  async function read() {
    const reply = await replies.next()
    assert.equal(reply.done, false, 'server closed before replying')
    const response = JSON.parse(reply.value)
    assert.equal(response.jsonrpc, '2.0')
    return response
  }
  function exchange(line) {
    server.stdin.write(line + '\n')
    return read()
  }

  let serial = 0
  async function rpc(method, params = {}) {
    const id = ++serial
    const response = await exchange(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    assert.equal(response.id, id)
    return response
  }

  async function initialize() {
    const { result } = await rpc('initialize', {
      protocolVersion: '2025-11-25',
      capabilities: {},
      clientInfo: { name: 'test', version: '1.0.0' },
    })
    assert.equal(result.protocolVersion, '2025-11-25')
    assert.ok(result.capabilities.tools)
    send({ method: 'notifications/initialized' })
  }

  const invoke = (name, args) => rpc('tools/call', { name, arguments: args })
  async function call(name, args) {
    const { result, error } = await invoke(name, args)
    assert.equal(error, undefined)
    assert.ok(!result.isError, JSON.stringify(result.content))
    assert.equal(result.content[0].type, 'text')
    return JSON.parse(result.content[0].text)
  }

  async function shutdown() {
    server.stdin.end()
    const [code] = await closed
    assert.equal(code, 0)
    assert.equal((await replies.next()).done, true, 'unexpected trailing response')
  }
  return { send, wait, read, exchange, rpc, initialize, invoke, call, options, shutdown }
}

test('stdio rejects malformed requests and survives to negotiate tools', { timeout: 15000 }, async t => {
  const c = client(t)
  assert.equal((await c.exchange('{')).error.code, -32700)
  assert.equal((await c.exchange('{"jsonrpc":"1.0","id":0,"method":"ping"}')).error.code, -32600)
  assert.ok((await c.rpc('tools/list')).error)
  await c.initialize()
  const { result } = await c.rpc('tools/list')
  assert.deepEqual(result.tools.map(tool => tool.name).sort(), [
    'operation_status', 'session_read', 'task_cancel', 'task_continue', 'task_list',
    'task_start', 'task_status', 'task_step', 'task_wait',
  ])
  await c.shutdown()
})

test('a pending wait allows status and cancellation on the same stream', { timeout: 15000 }, async t => {
  const c = client(t)
  await c.initialize()
  const { task } = await c.call('task_start', proposal)
  const { id } = task
  c.wait('watch', id)
  assert.deepEqual((await c.call('task_status', { id })).task, task)
  c.send({ method: 'tools/call', id: 'stop',
    params: { name: 'task_cancel', arguments: { id, operation: 'stop' } } })
  // Either response may arrive first once cancellation commits.
  const replies = [await c.read(), await c.read()]
  const result = key => JSON.parse(replies.find(reply => reply.id === key).result.content[0].text)
  const cancelled = result('stop')
  assert.equal(cancelled.task.state, 'cancelled')
  assert.deepEqual(result('watch'), { task: cancelled.task, timedOut: false })
  await c.shutdown()
})

test('timeout and RPC cancellation leave the underlying task pending', { timeout: 15000 }, async t => {
  const c = client(t)
  await c.initialize()
  const { task } = await c.call('task_start', proposal)
  const { id } = task
  assert.deepEqual(await c.call('task_wait', { id, timeout: 0 }), { task, timedOut: true })
  c.wait(0, id)
  c.send({ method: 'notifications/cancelled', params: { requestId: 0 } })
  assert.deepEqual((await c.call('task_status', { id })).task, task)
  await c.call('task_cancel', { id, operation: 'stop' })
  assert.equal((await c.call('task_wait', { id })).timedOut, false)
  await c.shutdown()
})

test('full wait capacity still allows reads and EOF discards pending waits', { timeout: 15000 }, async t => {
  const c = client(t)
  await c.initialize()
  const { task } = await c.call('task_start', proposal)
  for (let i = 0; i < 16; i++) c.wait('watch-' + i, task.id)
  const busy = await c.invoke('task_wait', { id: task.id, timeout: 30000 })
  assert.equal(busy.error.code, -32003)
  assert.deepEqual((await c.call('task_status', { id: task.id })).task, task)
  c.send({ method: 'notifications/cancelled', params: { requestId: 'watch-0' } })
  await c.rpc('ping')
  assert.equal((await c.call('task_wait', { id: task.id, timeout: 0 })).timedOut, true)
  await c.shutdown()
})

test('a blocked output stream drains before the next reply', { timeout: 5000 }, async () => {
  const ping = id => JSON.stringify({ jsonrpc: '2.0', id, method: 'ping' }) + '\n'
  const input = Readable.from([Buffer.from(ping(1) + ping(2))])
  const output = new PassThrough({ highWaterMark: 1 })
  const server = serve({}, input, output)
  for (const id of [1, 2]) {
    await once(output, 'readable')
    await setImmediate()
    assert.equal(output.writableNeedDrain, true)
    assert.equal(JSON.parse(output.read().toString()).id, id)
  }
  await server
})

test('only the separate operator CLI can approve a pending task', { timeout: 15000 }, async t => {
  const c = client(t)
  await c.initialize()
  const { task } = await c.call('task_start', proposal)
  assert.equal(task.state, 'pending')
  const { id } = task
  assert.ok(id)
  assert.equal((await c.call('task_start', proposal)).task.id, id)
  const page = await c.call('task_list', {})
  assert.deepEqual(page.tasks.map(item => item.id), [id])
  assert.equal(page.next, null)
  const receipt = await c.call('operation_status', { operation: proposal.operation })
  assert.equal(receipt.action, 'task_start')
  assert.equal(receipt.operation, proposal.operation)
  assert.equal(receipt.task.id, id)
  assert.equal(receipt.task.state, 'pending')

  const decision = { id, operation: 'grant', decision: 'approve' }
  assert.equal((await c.invoke('task_decide', decision)).error.code, -32602)
  assert.equal((await c.invoke('task_step', { id, operation: 'early' })).result.isError, true)
  assert.equal((await c.call('task_status', { id })).task.state, 'pending')

  const output = execFileSync(process.execPath, [
    cli, 'call', 'task_decide', JSON.stringify(decision), ...c.options,
  ], { encoding: 'utf8', timeout: 5000 })
  assert.equal(JSON.parse(output).task.state, 'running')
  assert.equal((await c.call('task_status', { id })).task.state, 'running')
  const { task: finished } = await c.call('task_step', { id, operation: 'step' })
  assert.equal(finished.state, 'completed')
  assert.equal(finished.result, 'hello')

  const { task: next } = await c.call('task_start', { ...proposal, operation: 'start-2' })
  const cancelled = await c.call('task_cancel', { id: next.id, operation: 'cancel-2' })
  assert.equal(cancelled.task.state, 'cancelled')
  await c.shutdown()
})

test('oversize frames and notification-shaped calls leave the store usable', { timeout: 15000 }, async t => {
  const c = client(t)
  await c.initialize()
  assert.equal((await c.exchange('x'.repeat(70000))).error.code, -32600)
  const message = { jsonrpc: '2.0', method: 'tools/call', params: { name: 'task_start', arguments: proposal } }
  const ping = { jsonrpc: '2.0', method: 'ping', id: 'probe' }
  const reply = await c.exchange(JSON.stringify(message) + '\n' + JSON.stringify(ping))
  assert.equal(reply.id, 'probe')
  assert.deepEqual((await c.call('task_list', {})).tasks, [])
  assert.equal((await c.invoke('task_start', { ...proposal, owner: 'other' })).result.isError, true)
  assert.deepEqual((await c.call('task_list', {})).tasks, [])
  await c.shutdown()
})
