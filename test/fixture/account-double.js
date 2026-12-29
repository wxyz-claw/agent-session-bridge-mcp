#!/usr/bin/env node
import assert from 'node:assert/strict'
import { appendFileSync, existsSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'

const flags = process.argv.slice(2)
if (flags[0] === '--version') {
  console.log('codex-cli 0.173.0')
  process.exit(0)
}
const home = process.env.CODEX_HOME
const dir = dirname(home)
const mode = basename(home)
assert.match(basename(dir), /^bridge-account-/)
assert.ok(['signed', 'out', 'other', 'custom', 'expired', 'switch', 'redirect', 'email', 'workspace'].includes(mode))
const record = method => appendFileSync(join(dir, 'observed'), method + '\n')
record('launch')
assert.equal(flags[0], 'app-server')
assert.ok(flags.includes('model_provider="openai"'))
assert.doesNotMatch(flags.join(' '), /cli_auth_credentials_store|base_url|model_providers\.|https?:/)
assert.equal(process.env.BRIDGE_TEST_INHERIT, undefined)
assert.equal(process.env.OPENAI_BASE_URL, undefined)
assert.notEqual(process.env.HOME, dir)
assert.notEqual(process.cwd(), join(dir, 'repo'))
console.error('synthetic-metadata')

const features = Object.fromEntries(flags.filter(x => /^features\.\w+=false$/.test(x))
  .map(x => [x.slice(9, -6), false]))
for (const key of ['hooks', 'shell_tool', 'apps', 'plugins']) assert.equal(features[key], false)
const config = {
  cli_auth_credentials_store: 'file', model_provider: 'openai', features,
  chatgpt_base_url: mode === 'redirect' ? 'https://example.invalid/' : 'https://chatgpt.com/backend-api/',
  sandbox_mode: 'read-only', approval_policy: 'never', web_search: 'disabled',
  project_doc_max_bytes: 0, mcp_servers: {},
  model_providers: mode === 'custom' ? { alternate: { name: 'Example' } } : {}
}
const account = mode === 'out' ? null : mode === 'other' ? { type: 'apiKey' } :
  { type: 'chatgpt', email: 'synthetic-metadata@example.invalid', planType: 'plus' }
const send = message => console.log(JSON.stringify(message))
const threadId = 'account-thread'
let turnId = 'first-turn'
const turn = status => ({ id: turnId, status, items: [], error: null })
let configured = false
let checked = false
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line)
  record(method)
  const reply = result => send({ id, result })
  if (method === 'initialize') {
    assert.equal(params.capabilities.experimentalApi, true)
    reply({ codexHome: home, userAgent: 'synthetic/0.173.0' })
  } else if (method === 'initialized') continue
  else if (method === 'config/read') {
    assert.equal(params.includeLayers, true)
    configured = true
    reply({ layers: [{ name: { type: 'sessionFlags' }, config: {} }], config })
  } else if (method === 'account/read') {
    assert.ok(configured)
    assert.equal(params.refreshToken, false)
    const changed = (mode === 'switch' && checked) || existsSync(join(dir, 'changed'))
    let userId = changed ? 'synthetic-other' : 'synthetic-metadata'
    if (mode === 'email') {
      userId = null
      if (changed) account.email = 'changed@example.invalid'
    }
    if (mode === 'workspace') {
      userId = 'synthetic-metadata'
      account.workspaceName = changed ? 'alternate' : 'original'
    }
    reply({ account: mode === 'expired' && checked ? null : account, userId, requiresOpenaiAuth: true })
    checked = true
  } else if (method === 'thread/turns/list') {
    assert.equal(params.threadId, threadId)
    reply({ data: [turn('completed')] })
  } else if (method === 'thread/start' || method === 'thread/resume') {
    assert.ok(checked)
    assert.equal(params.approvalPolicy, 'never')
    assert.equal(params.sandbox, 'read-only')
    assert.equal(params.modelProvider, 'openai')
    if (method === 'thread/resume') {
      assert.equal(params.threadId, threadId)
      turnId = 'next-turn'
    } else assert.deepEqual(params.environments, [])
    const cwd = params.cwd
    reply({
      thread: { id: threadId, cwd, ephemeral: false, cliVersion: '0.173.0' },
      model: params.model ?? 'ok', modelProvider: 'openai', approvalPolicy: 'never',
      approvalsReviewer: 'user', cwd, instructionSources: [],
      sandbox: { type: 'readOnly', networkAccess: false }
    })
  } else if (method === 'turn/start') {
    assert.equal(params.threadId, threadId)
    assert.equal(params.approvalPolicy, 'never')
    assert.deepEqual(params.environments, [])
    assert.deepEqual(params.sandboxPolicy, { type: 'readOnly', networkAccess: false })
    reply({ turn: turn('inProgress') })
    const item = { type: 'agentMessage', id: 'reply', phase: 'final_answer', text: params.input[0].text }
    send({ method: 'item/completed', params: { threadId, turnId, item } })
    send({ method: 'turn/completed', params: { threadId, turn: turn('completed') } })
  } else assert.fail('Unexpected method')
}
