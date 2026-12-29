import { names } from './drivers.js'

export class BridgeError extends Error {
  constructor(code) {
    super(code)
    this.code = code
  }
}

export const isRecord = value =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const label = { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$' }
const id = { type: 'string', pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' }
const operation = { ...label, description: 'Stable key for a single operation within this owner.' }

function tool(name, description, properties, defaults = {}) {
  const required = Object.keys(properties).filter(k => !Object.hasOwn(defaults, k))
  const inputSchema = { type: 'object', properties, required, additionalProperties: false }
  return { definition: { name, description, inputSchema }, defaults }
}

export const modelSpec = {
  type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9._:/-]{0,95}$',
  description: 'Codex only. Defaults to the configured local model or runtime default.'
}

const commands = [
  tool('task_start', 'Request a coding task or simulation. Codex uses one turn and requires operator approval and launch.', {
    operation,
    workspace: label,
    driver: { type: 'string', enum: [...names, 'codex'] },
    model: modelSpec,
    input: { type: 'string', minLength: 1, maxLength: 8192 },
    steps: { type: 'integer', minimum: 1, maximum: 20, default: 1 }
  }, { steps: 1, model: undefined }),
  tool('task_continue', 'Request another turn after the latest task in this session. Requires fresh approval.', {
    operation, id, input: { type: 'string', minLength: 1, maxLength: 8192 },
    model: { ...modelSpec, description: 'Defaults to the preceding proposal’s model.' }
  }, { model: undefined }),
  tool('session_read', 'Read a session by any member task ID, five tasks per page, including denied proposals.', {
    id, after: id
  }, { after: undefined }),
  tool('task_wait', 'Wait for terminal status without dispatching. Timeout is milliseconds.', {
    id, timeout: { type: 'integer', minimum: 0, maximum: 30000, default: 5000 }
  }, { timeout: 5000 }),
  tool('task_status', 'Read the current snapshot by task ID.', { id }),
  tool('task_list', 'List this owner’s tasks in creation order, ten per page.', {
    after: id
  }, { after: undefined }),
  tool('task_step', 'Advance one approved simulation by one tick.', { operation, id }),
  tool('task_cancel', 'Cancel queued work or request an interrupt for an active turn.', { operation, id }),
  tool('operation_status', 'Read the original receipt for a committed mutation.', { operation }),
  tool('task_decide', 'Record the local operator decision.', {
    operation, id, decision: { type: 'string', enum: ['approve', 'deny'] }
  }),
  tool('task_run', 'Start an approved local turn.', {
    operation, id, port: { type: 'integer', minimum: 1024, maximum: 65535 },
    timeout: { type: 'integer', minimum: 500, maximum: 1800000 }
  }, { port: 11434, timeout: 120000 }),
  tool('task_recover', 'Reconcile an expired dispatch.', { operation, id })
]

const operatorOnly = new Set(['task_decide', 'task_run', 'task_recover'])

export function isPublic(name) {
  return !operatorOnly.has(name) && commands.some(c => c.definition.name === name)
}

export function publicTools() {
  return structuredClone(commands.map(c => c.definition).filter(t => isPublic(t.name)))
}

function matches(value, spec) {
  if (spec.type === 'integer') {
    return Number.isSafeInteger(value) && value >= spec.minimum && value <= spec.maximum
  }
  if (typeof value !== 'string' || !value.isWellFormed() || value.includes('\0')) return false
  if (spec.enum && !spec.enum.includes(value)) return false
  if (spec.pattern && !new RegExp(spec.pattern).test(value)) return false
  if (spec.minLength && [...value].length < spec.minLength) return false
  if (spec.maxLength && [...value].length > spec.maxLength) return false
  return true
}

export function checkModel(model) {
  if (!matches(model, modelSpec)) throw new BridgeError('invalid_model')
  return model
}

export function checkOwner(owner) {
  if (!matches(owner, label)) throw new BridgeError('invalid_owner')
}

// Build a canonical object in schema order so property order and defaults never
// change the identity of an otherwise identical retry.
export function validate(name, args) {
  const command = commands.find(c => c.definition.name === name)
  if (!command) throw new BridgeError('unknown_tool')
  const { properties } = command.definition.inputSchema
  if (!isRecord(args) || Object.keys(args).some(k => !Object.hasOwn(properties, k))) {
    throw new BridgeError('invalid_argument')
  }
  const value = {}
  for (const [key, spec] of Object.entries(properties)) {
    if (!Object.hasOwn(args, key) && Object.hasOwn(command.defaults, key)) {
      value[key] = command.defaults[key]
    } else {
      if (!Object.hasOwn(args, key) || !matches(args[key], spec)) {
        throw new BridgeError('invalid_argument')
      }
      value[key] = args[key]
    }
  }
  if (name === 'task_start') {
    if (value.driver === 'codex') {
      if (value.steps !== 1) throw new BridgeError('invalid_argument')
    } else if (value.model !== undefined || [...value.input].length > 512) {
      throw new BridgeError('invalid_argument')
    }
  }
  return value
}
