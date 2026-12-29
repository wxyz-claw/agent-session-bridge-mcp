#!/usr/bin/env node
import { existsSync } from 'node:fs'
import { createInterface } from 'node:readline'

const config = {
  cli_auth_credentials_store: 'ephemeral', model_provider: 'bridge_local',
  sandbox_mode: 'read-only', approval_policy: 'never', web_search: 'disabled',
  project_doc_max_bytes: 0, mcp_servers: {},
  features: {
    apps: false, plugins: false, hooks: false, unified_exec: false, shell_tool: false,
    shell_snapshot: false, memories: false, multi_agent: false, multi_agent_v2: false,
    skill_mcp_dependency_install: false, mcp_connection_sharing: false,
    view_image: false, remote_plugin: false, code_mode: false, browser_use: false,
    computer_use: false, image_generation: false, api_key_model_discovery: false
  },
  model_providers: {
    bridge_local: {
      name: 'Loopback', base_url: 'http://127.0.0.1:11434/v1', wire_api: 'responses',
      requires_openai_auth: false, request_max_retries: 0, stream_max_retries: 0
    }
  }
}

const threadId = 'sim-thread'
let turnId = 'sim-turn'
let latest = 'completed'
const send = message => console.log(JSON.stringify(message))
const reply = (id, result) => send({ id, result })
const turn = (status, id = turnId) => ({
  id, status, items: [], error: status === 'failed' ? { message: 'synthetic_private_error' } : null
})

function finish(status, text, id = turnId) {
  if (id === turnId) latest = status
  if (text !== undefined) {
    const item = { type: 'agentMessage', id: 'sim-answer', phase: 'final_answer', text }
    send({ method: 'item/completed', params: { threadId, turnId: id, item } })
  }
  send({ method: 'turn/completed', params: { threadId, turn: turn(status, id) } })
}

const pending = new Map()
function approvals() {
  for (const [id, kind] of ['commandExecution', 'fileChange', 'permissions'].entries()) {
    pending.set(id, kind)
    const params = { threadId, turnId, itemId: 'sim-' + id }
    if (kind === 'permissions') params.permissions = { network: { enabled: true } }
    send({ id, method: 'item/' + kind + '/requestApproval', params })
  }
}

function checkDecision(id, result) {
  const kind = pending.get(id)
  const denied = kind === 'permissions'
    ? result?.scope === 'turn' && JSON.stringify(result.permissions) === '{}'
    : result?.decision === 'decline'
  if (!kind || !denied) process.exit(2)
  pending.delete(id)
  if (!pending.size) finish('completed', 'declined')
}

let model
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result } = JSON.parse(line)
  if (!method) {
    checkDecision(id, result)
  } else if (method === 'initialize') {
    reply(id, { codexHome: process.env.CODEX_HOME, userAgent: 'synthetic/0.173.0' })
  } else if (method === 'config/read') {
    reply(id, { layers: [{ name: { type: 'sessionFlags' }, config: {} }], config })
  } else if (method === 'thread/turns/list') {
    reply(id, { data: [turn(existsSync('mismatch') ? 'failed' : latest)] })
  } else if (method === 'thread/start' || method === 'thread/resume') {
    if (method === 'thread/resume') turnId = 'next-turn'
    model = params.model ?? 'ok'
    if (model === 'setup-hang') continue
    const cwd = params.cwd
    reply(id, {
      thread: { id: threadId, cwd, ephemeral: params.ephemeral ?? false, cliVersion: '0.173.0' },
      model, modelProvider: 'bridge_local', approvalPolicy: 'never', approvalsReviewer: 'user',
      cwd, instructionSources: [],
      sandbox: { type: model === 'unsafe' ? 'workspaceWrite' : 'readOnly', networkAccess: false }
    })
  } else if (method === 'turn/start') {
    if (model === 'crash') process.exit(1)
    if (model === 'early') finish('completed', 'early reply')
    reply(id, { turn: turn('inProgress') })
    if (model === 'ok') {
      finish('completed', undefined, 'other-turn')
      finish('completed', params.input[0].text)
    } else if (model === 'approval') approvals()
    else if (model === 'fail') finish('failed')
  } else if (method === 'turn/interrupt' && ['slow', 'race', 'late'].includes(model)) {
    if (model === 'late') {
      send({ id, error: { code: -32600, message: 'already done' } })
      finish('completed', 'late reply')
      continue
    }
    reply(id, {})
    if (model === 'race') finish('completed', 'won')
    else finish('interrupted')
  }
}
