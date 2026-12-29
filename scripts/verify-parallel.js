// Run the installed bridge against two official CLI processes and one
// synthetic Responses endpoint. Only the first stream stays open.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { promisify } from 'node:util'

const [binary, cli] = process.argv.slice(2)
assert.ok(binary && cli && isAbsolute(binary) && isAbsolute(cli),
  'Pass absolute paths to Codex and the installed agent-session-bridge-mcp executable')
const model = 'loopback-test'
const prompts = ['Keep the first example open.', 'Return the second example.']
const answer = 'Second example returned.'
const arrivals = []
const started = Promise.withResolvers()
let held, protocolError

const server = createServer(async (request, response) => {
  try {
    if (['authorization', 'cookie', 'x-api-key'].some(name => name in request.headers)) {
      throw Error('Unexpected credentials')
    }
    if (request.method !== 'POST' || request.url !== '/v1/responses') throw Error('Unexpected route')
    let body = ''
    request.setEncoding('utf8')
    for await (const chunk of request) {
      body += chunk
      if (body.length > 2000000) throw Error('Request too large')
    }
    const data = JSON.parse(body)
    const slot = arrivals.length
    if (slot > 1 || data.model !== model || !Array.isArray(data.input) ||
        !data.input.some(item => item.role === 'user' &&
          JSON.stringify(item.content ?? '').includes(prompts[slot])) ||
        body.includes(prompts[1 - slot])) throw Error('Unexpected or mixed session input')
    arrivals.push(slot)
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    const emit = (type, fields) => response.write(
      'event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
    const base = { id: 'resp_' + slot, object: 'response', model, created_at: 1 }
    emit('response.created', { response: { ...base, status: 'in_progress', output: [] } })
    if (slot === 0) {
      held = response
      started.resolve()
      return
    }
    const item = {
      type: 'message', id: 'msg_second', role: 'assistant', phase: 'final_answer',
      status: 'completed', content: [{ type: 'output_text', text: answer, annotations: [] }]
    }
    emit('response.output_item.added', {
      output_index: 0, item: { ...item, status: 'in_progress', content: [] }
    })
    emit('response.output_text.delta', {
      item_id: item.id, output_index: 0, content_index: 0, delta: answer
    })
    emit('response.output_item.done', { output_index: 0, item })
    emit('response.completed', { response: { ...base, status: 'completed', output: [item] } })
    response.end()
  } catch (error) {
    protocolError = error instanceof SyntaxError ? 'Invalid fixture payload' : error.message
    if (!response.headersSent) response.writeHead(400)
    response.end()
  }
})

const work = mkdtempSync(join(tmpdir(), 'bridge-parallel-'))
const env = { HOME: work, TMPDIR: work, PATH: dirname(process.execPath) + ':/usr/bin:/bin' }
const deadline = Date.now() + 35000
async function call(name, input) {
  const args = ['call', name, JSON.stringify(input), '--state', join(work, 'state')]
  if (name === 'task_run') args.push('--codex', binary)
  const timeout = deadline - Date.now()
  assert.ok(timeout > 0, 'Fixture budget exhausted')
  const { stdout } = await promisify(execFile)(cli, args, { cwd: work, env, timeout })
  return JSON.parse(stdout)
}

async function prepare(slot) {
  const { task } = await call('task_start', {
    operation: 'start-' + slot, workspace: 'same', driver: 'codex', input: prompts[slot], model
  })
  assert.equal(task.state, 'pending')
  const { id } = task
  const decision = await call('task_decide', { operation: 'grant-' + slot, id, decision: 'approve' })
  assert.equal(decision.task.state, 'approved')
  return { operation: 'run-' + slot, id, port: server.address().port, timeout: slot ? 11000 : 23000 }
}

let firstRun
try {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const first = await prepare(0)
  const second = await prepare(1)
  firstRun = call('task_run', first)
  await Promise.race([
    started.promise,
    firstRun.then(({ current }) => assert.fail(protocolError ?? current.reason ?? 'First turn ended early')),
    wait(9000, null, { ref: false }).then(() => assert.fail('First request timed out'))
  ])
  const { current: completed } = await call('task_run', second)
  assert.equal(protocolError, undefined)
  assert.equal(completed.state, 'completed', completed.reason)
  assert.equal(completed.result, answer)
  assert.equal(held.destroyed, false)
  const { task: active } = await call('task_status', { id: first.id })
  assert.equal(active.state, 'active')
  assert.equal(active.workspace, completed.workspace)
  assert.ok(active.sessionId && active.threadId && completed.sessionId && completed.threadId)
  assert.notEqual(active.sessionId, completed.sessionId)
  assert.notEqual(active.threadId, completed.threadId)
  const stop = await call('task_cancel', { id: first.id, operation: 'stop-first' })
  assert.equal(stop.task.state, 'cancelling')
  const { current: interrupted } = await firstRun
  assert.equal(interrupted.state, 'cancelled')
  assert.equal(interrupted.nativeStatus, 'interrupted')
  assert.equal(interrupted.reason, 'cancel')
  assert.equal(interrupted.threadId, active.threadId)
  assert.equal(interrupted.result, null)
  for (const [request, outcome] of [[first, interrupted], [second, completed]]) {
    const replay = await call('task_run', request)
    assert.equal(replay.replayed, true)
    assert.deepEqual(replay.current, outcome)
    assert.deepEqual((await call('session_read', { id: request.id })).tasks, [outcome])
  }
  assert.equal(protocolError, undefined)
  assert.deepEqual(arrivals, [0, 1])
  console.log('PASS installed CLI, two native sessions, one workspace label, isolated cancellation, two synthetic requests')
} finally {
  server.close()
  server.closeAllConnections()
  await Promise.allSettled([firstRun])
  rmSync(work, { recursive: true, force: true })
}
