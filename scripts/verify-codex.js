// Optional integration test. A real, separately installed CLI talks to an
// ephemeral loopback Responses fixture. No provider or model is contacted.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const binary = process.argv[2]
assert.ok(binary && isAbsolute(binary), 'Pass an absolute path to the official Codex executable')
const cli = process.argv[3] ?? fileURLToPath(new URL('../src/cli.js', import.meta.url))
const work = mkdtempSync(join(tmpdir(), 'agent-session-bridge-mcp-wire-'))
const model = 'loopback-test'
const prompt = 'Explain why a pure function is easy to test.'
const answer = 'The same input gives the same output.'
const followPrompt = 'Give a numeric example of that property.'
const followAnswer = 'Doubling 3 always returns 6.'
const calls = []
let mode = 'complete'
let reason

function respond(response) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  const emit = (type, fields) => response.write(
    'event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n')
  const base = { id: 'resp_' + mode, object: 'response', model, created_at: 1 }
  emit('response.created', { response: { ...base, status: 'in_progress', output: [] } })
  if (mode === 'pause') return
  const text = mode === 'follow' ? followAnswer : answer
  const item = {
    type: 'message', id: 'msg_' + mode, role: 'assistant', phase: 'final_answer',
    status: 'completed', content: [{ type: 'output_text', text, annotations: [] }]
  }
  emit('response.output_item.added', {
    output_index: 0, item: { ...item, status: 'in_progress', content: [] }
  })
  emit('response.output_text.delta', {
    item_id: item.id, output_index: 0, content_index: 0, delta: text
  })
  emit('response.output_item.done', { output_index: 0, item })
  emit('response.completed', { response: { ...base, status: 'completed', output: [item] } })
  response.end()
}

const server = createServer(async (request, response) => {
  try {
    if (request.headers.authorization || request.headers.cookie) throw new Error('unexpected auth')
    if (request.method !== 'POST' || request.url !== '/v1/responses') throw new Error('wrong route')
    let body = ''
    request.setEncoding('utf8')
    for await (const chunk of request) {
      body += chunk
      if (body.length > 2000000) throw new Error('oversize request')
    }
    const parsed = JSON.parse(body)
    if (parsed.model !== model || !Array.isArray(parsed.input)) throw new Error('request mismatch')
    const expected = mode === 'follow'
      ? [['user', prompt], ['assistant', answer], ['user', followPrompt]]
      : [['user', prompt]]
    let cursor = -1
    for (const [role, text] of expected) {
      cursor = parsed.input.findIndex((item, i) => i > cursor && item.role === role &&
        JSON.stringify(item.content ?? '').includes(text))
      if (cursor < 0) throw new Error('missing or out-of-order ' + role + ' message')
    }
    calls.push(mode)
    if (mode === 'auth') {
      response.writeHead(401, { 'Content-Type': 'application/json' })
      response.end('{"error":{"message":"fixture requires credentials"}}')
    } else respond(response)
  } catch (err) {
    reason = err instanceof SyntaxError ? 'invalid JSON' : err.message
    response.writeHead(400)
    response.end()
  }
})

async function invoke(...args) {
  const { stdout } = await promisify(execFile)(process.execPath, [cli, ...args], {
    cwd: work, env: { PATH: '/usr/bin:/bin', HOME: work, TMPDIR: work },
    timeout: 26000
  })
  return JSON.parse(stdout)
}

try {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  const probe = await invoke('probe', model, '--codex', binary)
  assert.equal(probe.turnSubmitted, false)
  console.log('probe', probe)
  const call = (name, args) => invoke('call', name, JSON.stringify(args),
    '--state', join(work, 'state'), ...(name === 'task_run' ? ['--codex', binary] : []))
  let first
  for (mode of ['complete', 'follow', 'pause', 'auth']) {
    const { task } = mode === 'follow'
      ? await call('task_continue', { id: first.id, operation: 'follow', input: followPrompt })
      : await call('task_start', {
        operation: 'start-' + mode, workspace: 'sample', driver: 'codex', input: prompt, model
      })
    const { id } = task
    assert.equal(task.state, 'pending')
    await call('task_decide', { operation: 'grant-' + mode, decision: 'approve', id })
    const args = { id, operation: 'run-' + mode, port, timeout: 15000 }
    const running = call('task_run', args)
    if (mode === 'pause') {
      for (let i = 0; i < 100 && !calls.includes('pause'); i++) await wait(50)
      await call('task_cancel', { id, operation: 'stop' })
    }
    const { current } = await running
    console.log(mode, current.state, current.reason, calls.length, reason)
    assert.equal(reason, undefined)
    assert.ok(current.threadId && current.turnId)
    assert.equal(current.state, {
      complete: 'completed', follow: 'completed', pause: 'cancelled', auth: 'failed'
    }[mode])
    if (mode === 'complete') {
      assert.equal(current.result, answer)
      first = current
    }
    if (mode === 'follow') {
      assert.equal(current.result, followAnswer)
      assert.equal(current.threadId, first.threadId)
      assert.notEqual(current.turnId, first.turnId)
      assert.equal(current.historyVerified, true)
      assert.equal(current.parentId, first.id)
      assert.equal(current.sessionId, first.sessionId)
      assert.deepEqual(await call('session_read', { id: first.id }), {
        sessionId: first.sessionId, latestId: id, tasks: [first, current], next: null
      })
    }
    if (mode === 'auth') assert.equal(current.reason, 'turn_failed')
    const replay = await call('task_run', args)
    assert.equal(replay.replayed, true)
    assert.deepEqual(replay.current, current)
    assert.deepEqual((await call('task_status', { id })).task, current)
  }
  assert.deepEqual(calls, ['complete', 'follow', 'pause', 'auth'])
  console.log('PASS real app-server, synthetic Responses, thread resume, cancel, unauthenticated rejection, replay')
} finally {
  server.close()
  server.closeAllConnections()
  rmSync(work, { recursive: true, force: true })
}
