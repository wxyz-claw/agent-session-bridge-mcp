import { once } from 'node:events'
import { BridgeError, isRecord, publicTools } from './contract.js'
import pkg from '../package.json' with { type: 'json' }

const tools = publicTools()
const maxBytes = 65536
const maxWaits = 16
const utf8 = new TextDecoder('utf-8', { fatal: true })

function error(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

function session(bridge, waits, write) {
  let phase = 'new'

  return frame => {
    let request
    if (!frame) return error(null, -32600, 'Frame too large')
    try {
      request = JSON.parse(utf8.decode(frame))
    } catch {
      return error(null, -32700, 'Parse error')
    }
    if (!isRecord(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string' ||
        'result' in request || 'error' in request) {
      return error(null, -32600, 'Invalid request')
    }
    const { id, method, params = {} } = request
    if (id === undefined) {
      if (method === 'notifications/initialized' && phase === 'negotiated' && isRecord(params)) {
        phase = 'ready'
      }
      if (method === 'notifications/cancelled' && isRecord(params)) {
        waits.get(params.requestId)?.controller.abort()
      }
      return
    }
    if (!Number.isSafeInteger(id) && typeof id !== 'string') {
      return error(null, -32600, 'Invalid ID')
    }
    const reply = result => ({ jsonrpc: '2.0', id, result })
    const invalid = () => error(id, -32602, 'Invalid parameters')
    if (!isRecord(params) || waits.has(id)) return invalid()
    if (method === 'ping') return reply({})
    if (method === 'initialize') {
      if (phase !== 'new' || typeof params.protocolVersion !== 'string' ||
          !isRecord(params.capabilities) || !isRecord(params.clientInfo) ||
          typeof params.clientInfo.name !== 'string' || typeof params.clientInfo.version !== 'string') {
        return invalid()
      }
      phase = 'negotiated'
      return reply({
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: pkg.name, version: pkg.version }
      })
    }
    if (phase !== 'ready') return error(id, -32002, 'Not initialized')
    if (method === 'tools/list') return reply({ tools })
    if (method !== 'tools/call') return error(id, -32601, 'Method not found')
    if (!tools.some(tool => tool.name === params.name) || 'task' in params) return invalid()
    const content = value => [{ type: 'text', text: JSON.stringify(value) }]
    async function invoke(signal) {
      try {
        const value = await bridge.call(params.name, params.arguments, { signal })
        return reply({ content: content(value) })
      } catch (err) {
        if (!(err instanceof BridgeError)) return error(id, -32603, 'Storage error, check receipt')
        return reply({ isError: true, content: content({ code: err.code }) })
      }
    }
    // Only waits may finish out of order. Cancelling an RPC never mutates its task.
    if (params.name !== 'task_wait') return invoke()
    if (waits.size >= maxWaits) return error(id, -32003, 'Too many pending waits')
    const controller = new AbortController()
    const done = invoke(controller.signal)
      .then(result => write(result, controller.signal))
      .finally(() => waits.delete(id))
    waits.set(id, { controller, done })
  }
}

// Cap buffering before decoding. Discard an oversized frame through its newline.
async function readFrames(input, handle, write, signal) {
  const buffer = Buffer.alloc(maxBytes)
  let size = 0
  for await (const chunk of input) {
    let start = 0
    while (start < chunk.length) {
      if (signal.aborted) return
      const newline = chunk.indexOf(10, start)
      const end = newline < 0 ? chunk.length : newline
      if (size + end - start <= maxBytes) chunk.copy(buffer, size, start, end)
      size = Math.min(maxBytes + 1, size + end - start)
      if (newline < 0) break
      const response = await handle(size > maxBytes ? null : buffer.subarray(0, size))
      if (response) await write(response)
      size = 0
      start = newline + 1
    }
  }
}

export async function serve(bridge, input, output) {
  const waits = new Map()
  const closed = new AbortController()
  function disconnect() {
    closed.abort()
    input.destroy()
  }
  // A blocked pipe holds at most one foreground reply plus the bounded waits.
  let tail = Promise.resolve()
  function write(response, signal) {
    tail = tail.then(async () => {
      if (closed.signal.aborted || signal?.aborted) return
      if (!output.write(JSON.stringify(response) + '\n')) {
        await once(output, 'drain', { signal: closed.signal })
      }
    }).catch(disconnect)
    return tail
  }
  output.once('close', disconnect)
  output.once('error', disconnect)
  try {
    await readFrames(input, session(bridge, waits, write), write, closed.signal)
  } finally {
    closed.abort()
    for (const { controller } of waits.values()) controller.abort()
    await Promise.all(Array.from(waits.values(), entry => entry.done))
    output.off('close', disconnect)
    output.off('error', disconnect)
  }
}
