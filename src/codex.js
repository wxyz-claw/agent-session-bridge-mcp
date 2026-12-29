import { createHash } from 'node:crypto'
import { execFileSync, spawn } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, sep } from 'node:path'
import core from '../core/index.cjs'
import { sessionDirectory } from './store.js'
import { BridgeError, checkModel, isRecord } from './contract.js'
import pkg from '../package.json' with { type: 'json' }

const disabled = [
  'apps', 'plugins', 'hooks', 'unified_exec', 'shell_tool', 'shell_snapshot',
  'memories', 'multi_agent', 'multi_agent_v2', 'skill_mcp_dependency_install',
  'mcp_connection_sharing', 'view_image', 'remote_plugin', 'code_mode',
  'browser_use', 'computer_use', 'image_generation', 'api_key_model_discovery'
]

export function checkBinary(binary) {
  if (typeof binary !== 'string' || !isAbsolute(binary) || binary.includes('\0')) {
    throw new BridgeError('invalid_binary')
  }
}

// Inspect only directory metadata. Never open a credential file or import
// configuration from the operator's everyday CLI home.
export function checkChatGptHome(path) {
  try {
    const st = lstatSync(path)
    if (!st.isDirectory() || st.uid !== process.getuid() || st.mode & 0o077 ||
        realpathSync(path) !== path) throw Error()
    for (const other of [process.env.CODEX_HOME, process.env.HOME && join(process.env.HOME, '.codex')]) {
      if (!other) continue
      let identity
      try { identity = realpathSync(other) } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
      if (identity && (identity === path || path.startsWith(identity + sep) || identity.startsWith(path + sep))) throw Error()
    }
    for (const name of ['.env', 'config.toml', 'managed_config.toml', 'AGENTS.md',
      'AGENTS.override.md', 'hooks.json', 'rules', 'instructions.md']) {
      if (lstatSync(join(path, name), { throwIfNoEntry: false })) throw Error()
    }
    const skills = join(path, 'skills')
    const entry = lstatSync(skills, { throwIfNoEntry: false })
    if (entry && (!entry.isDirectory() || readdirSync(skills).some(name => name !== '.system'))) throw Error()
    const system = lstatSync(join(skills, '.system'), { throwIfNoEntry: false })
    if (system && !system.isDirectory()) throw Error()
  } catch { throw new BridgeError('unsafe_chatgpt_home') }
}

// account/read exposes account metadata, never a credential. Bind
// the observable identity to one installation. Routing may be discovered
// asynchronously, so use the stable account fields, not the backend origin.
function identityTag({ userId, account }, salt) {
  const id = userId || account.email
  if (!salt || typeof id !== 'string' || !id) return
  return createHash('sha256').update(JSON.stringify([
    salt, userId ? 'userId' : 'email', id, account.workspaceName ?? null
  ])).digest('hex')
}

function launch(binary, root, url, persistent, chatgptHome) {
  const cwd = join(root, 'work')
  const home = join(root, 'home')
  const isolatedHome = join(root, 'codex')
  const codexHome = chatgptHome ?? isolatedHome
  const tmp = join(root, 'tmp')
  if (!persistent) {
    for (const path of [cwd, home, isolatedHome, tmp]) mkdirSync(path, { mode: 0o700 })
  }
  const env = {
    HOME: home, CODEX_HOME: isolatedHome, TMPDIR: tmp,
    PATH: dirname(process.execPath) + ':/usr/bin:/bin',
    CODEX_INTERNAL_APP_SERVER_REMOTE_CONTROL_DISABLED: '1'
  }
  if (chatgptHome !== undefined) {
    checkChatGptHome(chatgptHome)
    let version
    try {
      version = execFileSync(binary, ['--version'], {
        cwd, env, encoding: 'utf8', timeout: 3000, maxBuffer: 512, stdio: ['ignore', 'pipe', 'ignore']
      }).trim()
    } catch { throw new BridgeError('binary_unavailable') }
    if (version !== 'codex-cli 0.173.0') throw new BridgeError('unsupported_cli')
    env.CODEX_HOME = chatgptHome
  }
  const provider = url === null ? ['model_provider="openai"'] : [
    'model_provider="bridge_local"',
    `model_providers.bridge_local={name="Loopback",base_url="${url}",wire_api="responses",request_max_retries=0,stream_max_retries=0}`,
    'cli_auth_credentials_store="ephemeral"'
  ]
  const settings = [
    ...provider, 'project_root_markers=[]', 'shell_environment_policy.inherit="none"',
    'sandbox_mode="read-only"', 'approval_policy="never"', 'web_search="disabled"',
    'analytics.enabled=false', 'check_for_update_on_startup=false', 'mcp_servers={}',
    'project_doc_max_bytes=0', 'allow_login_shell=false', 'include_environment_context=false',
    ...disabled.map(name => 'features.' + name + '=false')
  ]
  const child = spawn(binary, ['app-server', '--listen', 'stdio://',
    ...settings.flatMap(value => ['-c', value])], {
    cwd, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
    env
  })
  return { child, codexHome, cwd }
}

function isolated({ config: c, layers }, url) {
  const provider = c?.model_providers?.bridge_local
  const guarded = Array.isArray(layers) && layers.length > 0 && layers.every(layer =>
    layer.name?.type === 'sessionFlags' ||
    (isRecord(layer.config) && Object.keys(layer.config).length === 0)
  ) && c &&
    c.sandbox_mode === 'read-only' && c.approval_policy === 'never' &&
    c.web_search === 'disabled' && c.project_doc_max_bytes === 0 &&
    isRecord(c.mcp_servers) && Object.keys(c.mcp_servers).length === 0 &&
    disabled.every(name => c.features?.[name] === false)
  if (!guarded) return false
  if (url === null) {
    // Match the pinned CLI's config/defaults.toml. Embedded defaults are
    // part of the effective config but omitted from the list of layers.
    return c.model_provider === 'openai' && Object.keys(c.model_providers ?? {}).length === 0 &&
      c.cli_auth_credentials_store === 'file' &&
      c.chatgpt_base_url === 'https://chatgpt.com/backend-api/' &&
      ['openai_base_url', 'model_instructions_file', 'notify',
        'profile', 'developer_instructions'].every(key => c[key] == null)
  }
  return c.cli_auth_credentials_store === 'ephemeral' && c.model_provider === 'bridge_local' &&
    provider?.base_url === url && provider.wire_api === 'responses' &&
    provider.requires_openai_auth === false && provider.request_max_retries === 0 &&
    provider.stream_max_retries === 0 && !provider.supports_websockets &&
    !['env_key', 'auth', 'credential_file', 'experimental_bearer_token', 'gateway_oauth',
      'http_headers', 'env_http_headers'].some(key => provider[key] != null)
}

const validId = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(id)

function validThread(r, cwd, task) {
  return r.thread?.ephemeral === !task.sessionId && validId(r.thread.id) &&
    (!task.resume || r.thread.id === task.resume.threadId) &&
    r.thread.cwd === cwd && r.cwd === cwd && typeof r.model === 'string' &&
    (!task.model || r.model === task.model) &&
    r.modelProvider === (task.chatgptHome ? 'openai' : 'bridge_local') &&
    (!task.chatgptHome || r.thread.cliVersion === '0.173.0') && r.approvalPolicy === 'never' &&
    r.approvalsReviewer === 'user' && r.sandbox?.type === 'readOnly' &&
    r.sandbox.networkAccess === false && Array.isArray(r.instructionSources) &&
    r.instructionSources.length === 0
}

function decline(id, method) {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval': return { id, result: { decision: 'decline' } }
    case 'item/permissions/requestApproval': return { id, result: { permissions: {}, scope: 'turn' } }
    case 'mcpServer/elicitation/request': return { id, result: { action: 'decline', content: null } }
    default: return { id, error: { code: -32601, message: 'Unsupported request' } }
  }
}

// One process per turn in a dedicated session directory. Diagnostic probes stop
// after thread creation. Only correlated terminal notifications settle a turn.
function conversation({ child, codexHome, cwd }, url, task, control) {
  return new Promise(resolve => {
    let threadId, turnId, answer, interrupt, interruptAt, settled, killTimer
    let completed, proofTimer, proofDeadline, selectedThread
    const early = []
    let earlyBytes = 0
    let expected = 1
    let submitted = false
    let buffer = Buffer.alloc(0)
    const send = message => child.stdin.write(JSON.stringify(message) + '\n')
    function finish(result) {
      if (settled) return
      settled = completed ? { ...completed, historyVerified: result.historyVerified === true } : result
      clearTimeout(proofTimer)
      clearInterval(poll)
      child.stdin.end()
      killTimer = setTimeout(() => child.kill('SIGKILL'), 2500)
    }
    function lost(reason) {
      finish({ state: submitted ? 'unknown' : 'failed', reason })
    }
    function check() {
      // A buffered completion may already be waiting for its history readback.
      if (settled || completed) return
      const now = Date.now()
      if (!interrupt) {
        const cancelled = control?.cancelled()
        if (!cancelled && now < task.deadline) return
        interrupt = cancelled ? 'cancel' : 'timeout'
        interruptAt = now
      }
      if (!submitted) return lost(interrupt)
      if (now >= interruptAt + 2000) return lost(interrupt + '_unconfirmed')
      if (turnId && expected !== 5) {
        expected = 5
        send({ id: 5, method: 'turn/interrupt', params: { threadId, turnId } })
      }
    }
    const poll = setInterval(() => {
      try { check() } catch { lost('monitor_error') }
    }, 100)
    child.once('error', () => lost('binary_unavailable'))
    child.stdin.on('error', () => lost('pipe_closed'))
    child.stdout.on('error', () => lost('pipe_closed'))
    child.once('close', () => {
      clearInterval(poll)
      clearTimeout(killTimer)
      clearTimeout(proofTimer)
      resolve(settled ?? completed ?? { state: submitted ? 'unknown' : 'failed', reason: 'runtime_closed' })
    })

    function latest(id, threadId) {
      expected = id
      send({ id, method: 'thread/turns/list', params: {
        threadId, sortDirection: 'desc', limit: 1, itemsView: 'summary'
      } })
    }

    function beginThread() {
      expected = 3
      const params = {
        model: task.model, modelProvider: url === null ? 'openai' : 'bridge_local', cwd,
        sandbox: 'read-only', approvalPolicy: 'never', approvalsReviewer: 'user'
      }
      if (task.resume) {
        send({ id: 3, method: 'thread/resume', params: {
          ...params, threadId: task.resume.threadId, excludeTurns: true
        } })
      } else {
        send({ id: 3, method: 'thread/start', params: { ...params, environments: [], ephemeral: !task.sessionId } })
      }
    }

    // A terminal event can precede the local history flush. Keep the actual
    // outcome even when persistence cannot be confirmed. Recheck on cold resume.
    function terminal(status, outcome) {
      if (!task.sessionId) return finish(outcome)
      completed = { ...outcome, nativeStatus: status, historyVerified: false }
      clearInterval(poll)
      proofDeadline = Date.now() + 1400
      proofTimer = setTimeout(() => finish(completed), 1500)
      latest(7, threadId)
    }

    function account(id) {
      expected = id
      send({ id, method: 'account/read', params: { refreshToken: false } })
    }

    function submit(result) {
      threadId = result.thread.id
      check()
      if (settled || !control.submit(threadId, result.model)) return lost('withdrawn')
      if (Date.now() >= task.deadline) return lost('timeout')
      submitted = true
      expected = 4
      return send({ id: 4, method: 'turn/start', params: {
        threadId, cwd, approvalPolicy: 'never', environments: [],
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
        input: [{ type: 'text', text: task.input, text_elements: [] }]
      } })
    }

    function response({ id, result, error }) {
      if (id !== expected || id === 5) return // A raced interrupt may fail before completion arrives.
      if (error || !isRecord(result)) return lost(id === 6 ? 'history_unavailable' : 'rpc_error')
      switch (id) {
        case 1:
          if (result.codexHome !== codexHome) return lost('unexpected_home')
          send({ method: 'initialized' })
          expected = 2
          return send({ id: 2, method: 'config/read', params: { cwd, includeLayers: true } })
        case 2:
          if (!isolated(result, url)) return lost('unexpected_config')
          if (url === null) return account(8)
          return task.resume ? latest(6, task.resume.threadId) : beginThread()
        case 8:
        case 9: {
          // Keep only a local salted comparison tag. Never request a token.
          if (result.requiresOpenaiAuth !== true || result.account?.type !== 'chatgpt') {
            return lost('chatgpt_login_required')
          }
          const tag = identityTag(result, task.loginPin?.salt)
          if (!tag) return lost('account_identity_unavailable')
          if ((control || task.loginPin.tag) && tag !== task.loginPin.tag) return lost('login_changed')
          if (!control) return finish({ state: 'ready', tag })
          if (id === 9) return submit(selectedThread)
          return task.resume ? latest(6, task.resume.threadId) : beginThread()
        }
        case 6: {
          const last = result.data?.[0]
          if (last?.id !== task.resume.turnId || !core.rank(task.resume.status) ||
              core.recoveryAction(task.resume.status, true, last.status) === 'reconcile') {
            return lost('history_mismatch')
          }
          return beginThread()
        }
        case 7: {
          const last = result.data?.[0]
          if (last?.id === turnId && last.status === completed.nativeStatus) {
            return finish({ historyVerified: true })
          }
          if (Date.now() >= proofDeadline) return finish(completed)
          setTimeout(() => { if (!settled) latest(7, threadId) }, 75)
          return
        }
        case 3:
          if (!validThread(result, cwd, task)) return lost('unexpected_thread')
          if (!control) return finish({
            state: 'ready', cliVersion: result.thread.cliVersion,
            model: result.model, ephemeral: true, sandbox: 'readOnly', turnSubmitted: false
          })
          if (url === null) {
            selectedThread = { thread: { id: result.thread.id }, model: result.model }
            return account(9)
          }
          return submit(result)
        case 4:
          if (!validId(result.turn?.id)) return lost('missing_turn')
          turnId = result.turn.id
          expected = null
          if (!control.started(turnId)) return lost('claim_lost')
          for (const event of early) {
            if (settled) break
            receive(event)
          }
          early.length = 0
          return check()
      }
    }

    function receive(message) {
      if (!isRecord(message)) return lost('invalid_frame')
      const { method, params: p, id } = message
      if (!method) return response(message)
      if (id !== undefined) return send(decline(id, method))
      if (url === null && method === 'account/updated' && (selectedThread || submitted) &&
          p?.authMode !== 'chatgpt') return lost('login_changed')
      if (completed || !threadId || p?.threadId !== threadId) return
      if (!turnId) {
        // A notification can precede the corresponding RPC reply.
        if (method !== 'turn/completed' && method !== 'item/completed') return
        earlyBytes += Buffer.byteLength(JSON.stringify(message))
        if (earlyBytes > 1048576 || early.length >= 128) return lost('early_event_limit')
        early.push(message)
        return
      }
      if (method === 'item/completed' && p.turnId === turnId) {
        const item = p.item
        if (item?.type === 'agentMessage' && (item.phase == null || item.phase === 'final_answer') &&
            typeof item.text === 'string') answer = item.text
      }
      if (method !== 'turn/completed' || p.turn?.id !== turnId) return
      const turn = p.turn
      if (turn.status === 'interrupted') {
        return terminal(turn.status, { state: interrupt === 'cancel' ? 'cancelled' : 'interrupted',
          reason: interrupt ?? 'runtime_interrupted' })
      }
      if (turn.status === 'failed') return terminal(turn.status, { state: 'failed', reason: 'turn_failed' })
      if (turn.status !== 'completed' || turn.error != null) return lost('unexpected_terminal')
      if (!answer?.trim()) return terminal(turn.status, { state: 'failed', reason: 'no_final_message' })
      const chars = [...answer]
      terminal(turn.status, { state: 'completed', progress: 1, result: chars.slice(0, 16384).join(''),
        truncated: chars.length > 16384 })
    }

    child.stdout.on('data', chunk => {
      if (settled) return
      try {
        buffer = Buffer.concat([buffer, chunk])
        let end
        while (!settled && (end = buffer.indexOf(10)) !== -1) {
          if (end > 1048576) return lost('oversize_frame')
          const line = buffer.subarray(0, end)
          buffer = buffer.subarray(end + 1)
          receive(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line)))
        }
        if (buffer.length > 1048576) lost('oversize_frame')
      } catch { lost('protocol_or_storage_error') }
    })
    send({ id: 1, method: 'initialize', params: {
      clientInfo: { name: 'agent-session-bridge-mcp', version: pkg.version },
      capabilities: { experimentalApi: true }
    } })
  })
}

export async function execute(binary, task, control) {
  const url = task.chatgptHome === undefined ? 'http://127.0.0.1:' + task.port + '/v1' : null
  let root, session, result
  try {
    root = task.sessionId
      ? sessionDirectory(control.directory, task.sessionId, Boolean(task.resume))
      : mkdtempSync(join(tmpdir(), 'agent-session-bridge-'))
    session = launch(binary, realpathSync(root), url, Boolean(task.sessionId), task.chatgptHome)
    result = await conversation(session, url, task, control)
  } catch (error) {
    result = session && control ? { state: 'unknown', reason: 'runtime_lost' }
      : { state: 'failed', reason: error instanceof BridgeError ? error.code : 'launch_failed' }
  }
  try {
    if (root && !task.sessionId) rmSync(root, { recursive: true, force: true, maxRetries: 2 })
  } catch {
    result.cleanupWarning = true
  }
  return result
}

export function probe(binary, model) {
  checkBinary(binary)
  if (model !== undefined) checkModel(model)
  return execute(binary, { model, port: 11434, deadline: Date.now() + 15000 })
}

export function checkLogin(binary, chatgptHome, loginPin) {
  checkBinary(binary)
  checkChatGptHome(chatgptHome)
  return execute(binary, { chatgptHome, loginPin, deadline: Date.now() + 15000 })
}
