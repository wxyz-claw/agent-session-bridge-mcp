// Local operator interface. Neither filesystem selection nor consent is an MCP tool.
import {
  accessSync, closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync,
  readSync, realpathSync, fstatSync, writeFileSync
} from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BridgeError, checkModel, checkOwner, isRecord } from './contract.js'
import { Bridge, routeFor } from './bridge.js'
import { checkChatGptHome, checkLogin } from './codex.js'

const settings = 'project.json'
const binding = 'login-binding.json'
const database = 'agent-session-bridge-mcp.sqlite'
const fail = code => { throw new BridgeError(code) }
const digest = data => createHash('sha256').update(data).digest('hex')
const contains = (root, path) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)

function check(profile) {
  if (!isRecord(profile) || ![1, 2].includes(profile.version) || typeof profile.binary !== 'string' ||
      typeof profile.root !== 'string' || !isAbsolute(profile.binary) || !isAbsolute(profile.root)) fail('invalid_project')
  if (profile.version === 2) {
    if (profile.port !== null || typeof profile.chatgptHome !== 'string' ||
        !isAbsolute(profile.chatgptHome)) fail('invalid_project')
  } else if (profile.chatgptHome !== undefined || !Number.isInteger(profile.port) ||
      profile.port < 1024 || profile.port > 65535) fail('invalid_project')
  checkOwner(profile.project)
  if (profile.defaultModel !== undefined) checkModel(profile.defaultModel)
}

function ready(profile, directory) {
  if (profile.version === 2) {
    const home = profile.chatgptHome
    checkChatGptHome(home)
    if ([directory, profile.root].some(path => contains(path, home) || contains(home, path))) {
      fail('unsafe_chatgpt_home')
    }
  }
  try {
    const { binary, root } = profile
    if (realpathSync(binary) !== binary || realpathSync(root) !== root ||
        !lstatSync(binary).isFile() || !lstatSync(root).isDirectory()) fail('project_unavailable')
    accessSync(binary, constants.X_OK)
  } catch { fail('project_unavailable') }
}

export function init(values) {
  const { state, project, root, codex } = values
  if (![state, root, codex].every(s => typeof s === 'string' && isAbsolute(s)) || !project) {
    fail('absolute_paths_required')
  }
  const chatgptHome = values['chatgpt-home']
  const native = chatgptHome !== undefined
  if (native && (!isAbsolute(chatgptHome) || values.port !== undefined)) fail('invalid_project')
  let profile
  try {
    profile = { version: native ? 2 : 1, project, root: realpathSync(root), binary: realpathSync(codex),
      ...(native ? { chatgptHome: resolve(chatgptHome), port: null } : { port: Number(values.port ?? 11434) }),
      defaultModel: values['default-model'] }
  } catch { fail('project_unavailable') }
  check(profile)
  const directory = join(realpathSync(resolve(state, '..')), resolve(state).split(sep).at(-1))
  ready(profile, directory)
  if (contains(profile.root, directory) || contains(directory, profile.root)) fail('state_inside_project')
  try { mkdirSync(directory, { mode: 0o700 }) } catch (error) {
    if (error.code === 'EEXIST') fail('state_exists')
    throw error
  }
  new Bridge({ directory }).close()
  writeFileSync(join(directory, settings), JSON.stringify(profile) + '\n', { flag: 'wx', mode: 0o600 })
  return host(directory, profile)
}

export function projectAt(directory, required = false) {
  const file = join(directory, settings)
  const stat = lstatSync(file, { throwIfNoEntry: false })
  if (!stat && !required) return
  if (!stat) fail('project_not_found')
  for (const [path, dir] of [[directory, true], [file, false], [join(directory, database), false]]) {
    const st = lstatSync(path, { throwIfNoEntry: false })
    if (!st || st.uid !== process.getuid() || (st.mode & 0o077) ||
        !(dir ? st.isDirectory() : st.isFile() && st.nlink === 1)) fail('unsafe_state')
  }
  const profile = JSON.parse(readFileSync(file, 'utf8'))
  check(profile)
  if (Object.hasOwn(profile, 'loginPin')) fail('invalid_project')
  if (profile.version === 2) {
    const path = join(directory, binding)
    const st = lstatSync(path, { throwIfNoEntry: false })
    if (st) {
      if (!st.isFile() || st.nlink !== 1 || st.uid !== process.getuid() || st.mode & 0o077) fail('unsafe_state')
      const pin = JSON.parse(readFileSync(path, 'utf8'))
      if (![pin?.salt, pin?.tag].every(x => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x))) fail('invalid_project')
      profile.loginPin = pin
    }
  }
  return profile
}

export async function loginStatus(directory, profile) {
  if (profile.version !== 2) fail('not_native_project')
  ready(profile, realpathSync(directory))
  const pin = profile.loginPin ?? { salt: randomBytes(32).toString('hex') }
  const result = await checkLogin(profile.binary, profile.chatgptHome, pin)
  if (result.state !== 'ready') fail(result.reason)
  if (!profile.loginPin) {
    // Exclusive creation prevents concurrent checks from replacing a binding.
    writeFileSync(join(directory, binding), JSON.stringify({ salt: pin.salt, tag: result.tag }) + '\n',
      { flag: 'wx', mode: 0o600 })
  }
  return { state: 'ready', provider: 'openai', turnSubmitted: false }
}

export function host(directory, profile) {
  return { mcpServers: { 'agent-session-bridge-mcp': {
    command: process.execPath,
    args: [fileURLToPath(new URL('./cli.js', import.meta.url)),
      'serve', '--state', realpathSync(directory), '--project', profile.project]
  } } }
}

// Accept a single operator-selected regular file from a trusted local checkout.
// No recursion, hidden components, links, binary data or device reads.
function attachment(root, file) {
  const parts = file.split('/')
  if (parts.some(part => !part || part.startsWith('.') || /[\x00-\x1f\\\x7f]/u.test(part))) fail('unsafe_file')
  const path = join(root, file)
  const limit = 16384
  try {
    if (realpathSync(path) !== path || !contains(root, path)) fail('unsafe_file')
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) fail('unsafe_file')
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const actual = fstatSync(fd)
      if (!actual.isFile() || actual.ino !== stat.ino || actual.dev !== stat.dev || actual.nlink !== 1 ||
          realpathSync(path) !== path) fail('unsafe_file')
      const data = Buffer.alloc(limit + 1)
      let size = 0
      while (size <= limit) {
        const n = readSync(fd, data, size, data.length - size, null)
        if (!n) break
        size += n
      }
      if (size > limit || size !== actual.size) fail('unsafe_file')
      const text = new TextDecoder('utf8', { fatal: true, ignoreBOM: true }).decode(data.subarray(0, size))
      if (text.includes('\0')) fail('unsafe_file')
      return text
    } finally { closeSync(fd) }
  } catch { fail('unsafe_file') }
}

export async function operate(bridge, profile, command, id, options) {
  const { task } = bridge.call('task_status', { id })
  if (task.workspace !== profile.project) fail('wrong_project')
  if (command === 'deny') return bridge.decide({ id, operation: 'deny-' + id, decision: 'deny' })
  if (!['pending', 'approved'].includes(task.state)) fail('check_task_status')
  if (task.driver !== 'codex') fail('expected_native_task')
  ready(profile, realpathSync(options.state))
  if (profile.version === 2 && !profile.loginPin) fail('check_login_first')
  if (task.route !== routeFor(profile)) fail('session_endpoint_changed')
  const file = options.file
  const input = file === undefined ? task.input :
    task.input + '\n\nOperator-selected text from ' + JSON.stringify(file) + ':\n' + attachment(profile.root, file)
  const preview = { id, sessionId: task.sessionId, parentId: task.parentId ?? null,
    priorTurn: task.resume?.turnId ?? null, project: profile.project, root: profile.root,
    binary: profile.binary, port: profile.port, model: task.model ?? null, file: file ?? null, input }
  if (profile.version === 2) Object.assign(preview, {
    provider: 'openai', chatgptHome: profile.chatgptHome,
    destination: 'Online via your Codex ChatGPT login. Sends the input and prior context. Usage limits may apply.'
  })
  const approval = digest(JSON.stringify(preview))
  if (command === 'review') return { ...preview, confirm: approval }
  if (options.confirm !== approval) fail('review_required')
  // No second read between comparison and submission. A crash between these
  // two commits can only be resumed with the identical reviewed snapshot.
  bridge.decide({ id, operation: 'grant-' + approval.slice(0, 48), decision: 'approve' }, approval)
  return bridge.run({ id, operation: 'launch-' + approval.slice(0, 48), ...(profile.version === 1 && { port: profile.port }) },
    profile.binary, preview)
}
