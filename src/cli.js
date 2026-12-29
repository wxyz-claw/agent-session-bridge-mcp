#!/usr/bin/env node
import { parseArgs } from 'node:util'
import { Bridge, BridgeError, routeFor } from './bridge.js'
import { probe } from './codex.js'
import { serve } from './mcp.js'
import { host, init, loginStatus, operate, projectAt } from './project.js'
import { smoke } from './smoke.js'
import pkg from '../package.json' with { type: 'json' }

const usage = `agent-session-bridge-mcp --version
agent-session-bridge-mcp self-test
agent-session-bridge-mcp init --state NEW_DIR --project NAME --root DIR --codex ABSOLUTE_PATH [--port NUMBER | --chatgpt-home DIR] [--default-model MODEL]
agent-session-bridge-mcp check-login --state DIR
agent-session-bridge-mcp config --state DIR
agent-session-bridge-mcp review ID --state DIR [--file RELATIVE_PATH]
agent-session-bridge-mcp approve ID --state DIR [--file RELATIVE_PATH] --confirm DIGEST
agent-session-bridge-mcp deny ID --state DIR
agent-session-bridge-mcp demo
agent-session-bridge-mcp probe [MODEL] --codex ABSOLUTE_PATH
agent-session-bridge-mcp serve --state DIR [--project NAME] [--owner NAME] [--default-model MODEL]
agent-session-bridge-mcp call TOOL JSON --state DIR [--owner NAME] [--default-model MODEL] [--codex ABSOLUTE_PATH]

Tools: task_start, task_continue, session_read, task_status, task_wait, task_list,
       task_step, task_cancel, operation_status
Local operator only: task_decide, task_run (requires --codex), task_recover.
Use a dedicated private directory. Loopback is the default. Online use requires a dedicated CLI-managed login.`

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

// Keep untrusted text and invisible direction controls escaped in a terminal.
function print(value) {
  console.log(JSON.stringify(value, null, 2).replace(/[\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g,
    ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0')))
}

function parse() {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        'chatgpt-home': { type: 'string' }, version: { type: 'boolean' }, project: { type: 'string' }, root: { type: 'string' },
        file: { type: 'string' }, confirm: { type: 'string' }, port: { type: 'string' },
        state: { type: 'string' }, owner: { type: 'string' },
        'default-model': { type: 'string' }, codex: { type: 'string' }, help: { type: 'boolean' }
      }
    })
    const [command, tool, json] = positionals
    const only = (...keys) => Object.keys(values).every(k => keys.includes(k))
    if (values.version && only('version') && !command) return { command: 'version' }
    if (values.help || !command) return { command: 'help' }
    if (['demo', 'self-test'].includes(command) && positionals.length === 1 && only()) {
      return { command }
    }
    if (command === 'init' && positionals.length === 1 &&
        only('state', 'project', 'root', 'codex', 'port', 'default-model', 'chatgpt-home')) return { command, values }
    if (['config', 'check-login'].includes(command) && values.state && positionals.length === 1 && only('state')) return { command, values }
    if (values.state && positionals.length === 2 && (
      (command === 'review' && only('state', 'file')) || (command === 'deny' && only('state')) ||
      (command === 'approve' && values.confirm && only('state', 'file', 'confirm'))
    )) return { command, tool, values }
    if (!only('state', 'owner', 'default-model', 'codex', 'project')) throw new Error()
    const binary = values.codex
    if (command === 'probe' && positionals.length <= 2 && binary && only('codex')) {
      return { command, binary, tool }
    }
    if (!values.state || (tool === 'task_run') !== (binary !== undefined)) throw new Error()
    const config = { directory: values.state, project: values.project, owner: values.owner, defaultModel: values['default-model'] }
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
  const { command, config, tool, binary, args, values } = parse()
  if (command === 'version') return console.log(pkg.version)
  if (command === 'self-test') return print(smoke())
  if (command === 'init') return print(init(values))
  if (command === 'help') return console.log(usage)
  if (command === 'demo') return console.log(JSON.stringify(demo(), null, 2))
  if (command === 'probe') {
    const result = await probe(binary, tool)
    if (result.state !== 'ready') throw new BridgeError(result.reason)
    return console.log(JSON.stringify(result))
  }
  const directory = config?.directory ?? values.state
  const profile = projectAt(directory, !config || config.project !== undefined)
  if (command === 'check-login') return print(await loginStatus(directory, profile))
  if (command === 'config') return print(host(directory, profile))
  if (profile) {
    if (config?.project !== undefined && profile.project !== config.project) throw new BridgeError('wrong_project')
    if (config?.owner !== undefined || config?.defaultModel !== undefined || binary) {
      throw new BridgeError('project_override')
    }
  }
  const bridge = new Bridge(profile
    ? { directory, project: profile.project, defaultModel: profile.defaultModel,
        route: routeFor(profile), loginPin: profile.loginPin, existing: true }
    : { ...config, existing: command === 'call' && tool !== 'task_start' })
  try {
    if (command === 'call' && profile && tool === 'task_decide' && args?.decision === 'approve' &&
        bridge.call('task_status', { id: args.id }).task.driver === 'codex') throw new BridgeError('review_required')
    if (values) return print(await operate(bridge, profile, command, tool, values))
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
