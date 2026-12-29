#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { Bridge, BridgeError } from './bridge.js'
import { probe } from './codex.js'
import { serve } from './mcp.js'

const usage = `agent-session-bridge-mcp demo
agent-session-bridge-mcp probe [MODEL] --codex ABSOLUTE_PATH
agent-session-bridge-mcp serve --state DIR [--owner NAME] [--default-model MODEL]
agent-session-bridge-mcp call TOOL JSON --state DIR [--owner NAME] [--default-model MODEL] [--codex ABSOLUTE_PATH]

Tools: task_start, task_continue, session_read, task_status, task_wait, task_list,
       task_step, task_cancel, operation_status
Local operator only: task_decide, task_run (requires --codex), task_recover.
Use a dedicated private directory. The native adapter uses a local Responses endpoint only.`

function demo() {
  const bridge = new Bridge()
  try {
    const request = {
      operation: 'request', workspace: 'sample', driver: 'word-count',
      input: 'one two three', steps: 2
    }
    const { task } = bridge.call('task_start', request)
    const { id } = task
    const repeat = bridge.call('task_start', request)
    const accepted = bridge.decide({ id, operation: 'approve', decision: 'approve' })
    const tick = bridge.call('task_step', { id, operation: 'tick-1' })
    const finish = bridge.call('task_step', { id, operation: 'tick-2' })
    return {
      driver: task.driver,
      input: task.input,
      retryReusedTask: repeat.replayed && repeat.task.id === id,
      states: [task.state, accepted.task.state, tick.task.state, finish.task.state],
      result: finish.task.result
    }
  } finally {
    bridge.close()
  }
}

function parse() {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        state: { type: 'string' }, owner: { type: 'string' },
        'default-model': { type: 'string' }, codex: { type: 'string' }, help: { type: 'boolean' }
      }
    })
    const [command, tool, json] = positionals
    if (values.help || !command) return { command: 'help' }
    if (command === 'demo' && positionals.length === 1 && !Object.keys(values).length) {
      return { command }
    }
    const binary = values.codex
    if (command === 'probe' && positionals.length <= 2 && binary && !values['default-model'] && !values.state && !values.owner) {
      return { command, binary, tool }
    }
    if (!values.state || (tool === 'task_run') !== (binary !== undefined)) throw new Error()
    const config = { directory: values.state, owner: values.owner, defaultModel: values['default-model'] }
    if (command === 'serve' && positionals.length === 1) return { command, config }
    if (command === 'call' && positionals.length === 3) {
      return { command, config, tool, binary, args: JSON.parse(json) }
    }
  } catch {
    throw new BridgeError('usage')
  }
  throw new BridgeError('usage')
}

async function main() {
  const { command, config, tool, binary, args } = parse()
  if (command === 'help') return console.log(usage)
  if (command === 'demo') return console.log(JSON.stringify(demo(), null, 2))
  if (command === 'probe') {
    const result = await probe(binary, tool)
    if (result.state !== 'ready') throw new BridgeError(result.reason)
    return console.log(JSON.stringify(result))
  }
  const bridge = new Bridge(config)
  try {
    if (command === 'serve') return await serve(bridge, process.stdin, process.stdout)
    let result
    switch (tool) {
      case 'task_decide': result = bridge.decide(args); break
      case 'task_run': result = await bridge.run(args, binary); break
      case 'task_recover': result = bridge.recover(args); break
      default: result = await bridge.call(tool, args)
    }
    console.log(JSON.stringify(result))
  } finally {
    bridge.close()
  }
}

try {
  await main()
} catch (error) {
  const code = error instanceof BridgeError ? error.code : 'storage_or_io_error'
  console.error(JSON.stringify({ code }))
  if (code === 'usage') console.error(usage)
  process.exitCode = 1
}
