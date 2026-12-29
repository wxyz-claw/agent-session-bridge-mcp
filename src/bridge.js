import { randomUUID, createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { BridgeError, checkOwner, checkModel, validate, isPublic } from './contract.js'
import { execute, checkBinary } from './codex.js'
import core from '../core/index.cjs'
import { advance } from './drivers.js'
import { openStore, transaction } from './store.js'

export { BridgeError } from './contract.js'

const terminal = state => Boolean(core.rank(state)) || core.uncertain(state) ||
  state === 'denied' || state === 'cancelled'

function fail(code) {
  throw new BridgeError(code)
}

// Bind submissions and continuations to the reviewed transport, without
// putting an operator's local home or executable path in a task snapshot.
export function routeFor({ binary, chatgptHome, loginPin }) {
  if (chatgptHome === undefined) return undefined
  return createHash('sha256').update(JSON.stringify(['openai', binary, chatgptHome, loginPin?.tag])).digest('hex')
}

function transition(db, task, name, args) {
  if (name === 'task_run') {
    if (task.driver !== 'codex' || task.state !== 'approved') fail('not_approved')
    if (task.route !== args.route) fail('session_endpoint_changed')
    if (task.approval !== args.approval) fail('review_required')
    if (task.resume && task.resume.port !== args.port) fail('session_endpoint_changed')
    const deadline = Date.now() + args.timeout
    return {
      state: 'preparing', attempt: args.operation, port: args.port,
      deadline, recoverAfter: deadline + 5000
    }
  }
  if (name === 'task_recover') {
    if (!['preparing', 'active', 'cancelling'].includes(task.state)) fail('not_in_flight')
    if (Date.now() < task.recoverAfter) fail('not_expired')
    return { state: task.state === 'preparing' ? 'failed' : 'unknown', reason: 'worker_lost' }
  }
  if (name === 'task_cancel') {
    if (task.state === 'active') return { state: 'cancelling' }
    if (task.state === 'cancelling') fail('cancel_pending')
    if (['preparing', 'approved'].includes(task.state)) return { state: 'cancelled' }
    if (!['pending', 'running'].includes(task.state)) fail('terminal')
    return { state: 'cancelled' }
  }
  if (name === 'task_step') {
    if (task.state !== 'running') fail('not_running')
    return advance(task)
  }
  if (name !== 'task_decide' || task.state !== 'pending') fail('not_pending')
  if (args.decision === 'deny') return { state: 'denied' }

  if (task.driver === 'codex') return { state: 'approved', ...(args.approval && { approval: args.approval }) }

  const active = db.prepare("SELECT id AS threadId, workspace FROM tasks WHERE state = 'running' LIMIT 2").all()
  const conflict = core.admission(task.id, task.workspace, 'simulation', active,
    () => ({ kind: 'exclusive' }), 2)
  if (conflict) fail(conflict === 'capacity' ? 'capacity' : 'workspace_busy')
  return { state: 'running' }
}

export class Bridge {
  #db
  #owner
  #directory
  #defaultModel
  #project
  #route
  #loginPin

  constructor({ owner = 'local', directory, defaultModel, project, route, loginPin, existing = false } = {}) {
    if (project !== undefined) checkOwner(project)
    this.#project = project
    this.#route = route
    this.#loginPin = loginPin
    checkOwner(owner)
    this.#owner = owner
    if (defaultModel !== undefined) this.#defaultModel = checkModel(defaultModel)
    if (directory) this.#directory = resolve(directory)
    this.#db = openStore(directory, existing)
  }

  close() {
    this.#db.close()
  }

  #lookup(id) {
    const row = this.#db.prepare('SELECT seq, owner, snapshot FROM tasks WHERE owner = ? AND id = ?')
      .get(this.#owner, id)
    if (!row) fail('not_found')
    return row
  }

  #list(after) {
    const cursor = after === undefined ? 0 : this.#lookup(after).seq
    const rows = this.#db.prepare(
      'SELECT snapshot FROM tasks WHERE owner = ? AND seq > ? ORDER BY seq LIMIT 11'
    ).all(this.#owner, cursor)
    const tasks = rows.slice(0, 10).map(row => JSON.parse(row.snapshot))
    return { tasks, next: rows.length > 10 ? tasks.at(-1).id : null }
  }

  async #wait({ id, timeout }, signal) {
    const until = performance.now() + timeout
    for (;;) {
      signal?.throwIfAborted()
      const task = JSON.parse(this.#lookup(id).snapshot)
      if (terminal(task.state)) return { task, timedOut: false }
      const remaining = until - performance.now()
      if (remaining <= 0) return { task, timedOut: true }
      await pause(Math.min(200, remaining), undefined, { signal })
    }
  }

  #head(sessionId) {
    return this.#db.prepare(`SELECT id FROM tasks
      WHERE owner = ? AND json_extract(snapshot, '$.sessionId') = ?
      ORDER BY seq DESC LIMIT 1`).get(this.#owner, sessionId).id
  }

  #session({ id, after }) {
    const { sessionId } = JSON.parse(this.#lookup(id).snapshot)
    if (!sessionId) fail('not_persistent')
    const cursor = after ? this.#lookup(after) : null
    if (cursor && JSON.parse(cursor.snapshot).sessionId !== sessionId) fail('not_found')
    const rows = this.#db.prepare(`SELECT snapshot FROM tasks
      WHERE owner = ? AND json_extract(snapshot, '$.sessionId') = ? AND seq > ?
      ORDER BY seq LIMIT 6`).all(this.#owner, sessionId, cursor?.seq ?? 0)
    const tasks = rows.slice(0, 5).map(row => JSON.parse(row.snapshot))
    return { sessionId, latestId: this.#head(sessionId), tasks,
      next: rows.length > 5 ? tasks.at(-1).id : null }
  }

  #proposal(name, args) {
    const id = randomUUID()
    let { workspace, driver, model, input, steps = 1 } = args
    if (name === 'task_start' && this.#project && workspace !== this.#project) fail('wrong_project')
    const task = { id, input, steps, state: 'pending', progress: 0, result: null }
    if (name === 'task_continue') {
      const prev = JSON.parse(this.#lookup(args.id).snapshot)
      if (!prev.sessionId) fail('not_persistent')
      if (prev.route !== this.#route) fail('session_endpoint_changed')
      if (prev.route) task.route = prev.route
      if (prev.id !== this.#head(prev.sessionId)) fail('stale_parent')
      if (!terminal(prev.state)) fail('session_busy')
      if (core.uncertain(prev.state)) fail('session_uncertain')
      // A deadline can expire after recording the thread but before sending
      // the turn. Only this confirmed pre-send failure can reuse earlier history.
      const unsent = prev.state === 'failed' && prev.reason === 'timeout' && !prev.turnId
      const resume = prev.threadId && !unsent ? {
        threadId: prev.threadId, turnId: prev.turnId, port: prev.port,
        status: prev.nativeStatus
      } : prev.resume
      if (!resume?.turnId || !resume.status) fail('no_history')
      return { ...task, driver: 'codex', sessionId: prev.sessionId, parentId: prev.id,
        workspace: prev.workspace, model: model ?? prev.model, resume }
    }
    if (driver === 'codex') {
      if (this.#route && !this.#loginPin) fail('check_login_first')
      if (this.#route) task.route = this.#route
      if (this.#directory) task.sessionId = id
      if (model ?? this.#defaultModel) task.model = model ?? this.#defaultModel
    }
    return { ...task, workspace, driver }
  }

  #receipt(operation) {
    return this.#db.prepare('SELECT request, response FROM receipts WHERE owner = ? AND operation = ?')
      .get(this.#owner, operation)
  }

  #save(task) {
    this.#db.prepare('UPDATE tasks SET state = ?, snapshot = ? WHERE owner = ? AND id = ?')
      .run(task.state, JSON.stringify(task), this.#owner, task.id)
  }

  #change(name, args) {
    const db = this.#db
    const { operation } = args
    const request = JSON.stringify([name, args])
    return transaction(db, () => {
      const previous = this.#receipt(operation)
      // The request already includes action and target. Compare exact canonical
      // bytes instead of relying on object identity or property insertion order.
      const intent = inputDigest => ({ kind: name, target: this.#owner, inputDigest })
      const replay = core.classifyReplay(previous && intent(previous.request), intent(request), Date.now())
      if (replay === 'conflict') fail('operation_conflict')
      if (replay === 'replay') return { ...JSON.parse(previous.response), replayed: true }

      let task
      if (name === 'task_start' || name === 'task_continue') {
        task = this.#proposal(name, args)
        db.prepare('INSERT INTO tasks (id, owner, workspace, state, snapshot) VALUES (?, ?, ?, ?, ?)')
          .run(task.id, this.#owner, task.workspace, task.state, JSON.stringify(task))
      } else {
        task = JSON.parse(this.#lookup(args.id).snapshot)
        Object.assign(task, transition(db, task, name, args))
        this.#save(task)
      }
      const receipt = { operation, action: name, task }
      db.prepare('INSERT INTO receipts VALUES (?, ?, ?, ?)')
        .run(this.#owner, operation, request, JSON.stringify(receipt))
      return { ...receipt, replayed: false }
    })
  }

  // Approval is an operator action. There is no decision tool on the wire.
  decide(args, approval) {
    const value = validate('task_decide', args)
    if (approval !== undefined) value.approval = approval
    return this.#change('task_decide', value)
  }

  recover(input) {
    return this.#change('task_recover', validate('task_recover', input))
  }

  // Commit intent before opening a subprocess. Commit the submission boundary
  // separately, immediately before sending the turn. Never repeat either step.
  async run(input, binary, reviewed) {
    const args = validate('task_run', input)
    checkBinary(binary)
    if (reviewed?.chatgptHome !== undefined) {
      if (reviewed.provider !== 'openai' || Object.hasOwn(input, 'port') || !this.#directory) fail('review_required')
      args.port = null
      args.route = routeFor({ ...reviewed, loginPin: this.#loginPin })
    }
    if (reviewed !== undefined) {
      if (!reviewed || typeof reviewed.input !== 'string' || reviewed.id !== args.id ||
          reviewed.port !== args.port || reviewed.binary !== binary) fail('review_required')
      args.approval = createHash('sha256').update(JSON.stringify(reviewed)).digest('hex')
    }
    const fingerprint = createHash('sha256').update(binary).digest('hex')
    const receipt = this.#change('task_run', { ...args, fingerprint })
    const current = () => JSON.parse(this.#lookup(args.id).snapshot)
    if (receipt.replayed) return { ...receipt, current: current() }
    const update = (allowed, changes) => transaction(this.#db, () => {
      const row = this.#lookup(args.id)
      const task = JSON.parse(row.snapshot)
      const claim = core.claimStatus(task.attempt === args.operation, Infinity, Date.now(),
        () => allowed.includes(task.state), row.owner, this.#owner)
      if (claim !== 'ok') return false
      Object.assign(task, changes)
      this.#save(task)
      return true
    })
    const turn = reviewed ? { ...receipt.task, input: reviewed.input } : receipt.task
    if (args.route) {
      turn.chatgptHome = reviewed.chatgptHome
      turn.loginPin = this.#loginPin
    }
    const result = await execute(binary, turn, {
      directory: this.#directory,
      submit: (threadId, model) => update(['preparing'], { state: 'active', threadId, model }),
      started: turnId => update(['active', 'cancelling'], { turnId }),
      cancelled: () => !['preparing', 'active'].includes(current().state)
    })
    update(['preparing', 'active', 'cancelling'], result)
    return { ...receipt, current: current() }
  }

  call(name, input = {}, { signal } = {}) {
    if (!isPublic(name)) fail('unknown_tool')
    const args = validate(name, input)
    switch (name) {
      case 'task_wait': return this.#wait(args, signal)
      case 'session_read': return this.#session(args)
      case 'task_status': return { task: JSON.parse(this.#lookup(args.id).snapshot) }
      case 'task_list': return this.#list(args.after)
      case 'operation_status': {
        const row = this.#receipt(args.operation)
        if (!row) fail('not_found')
        return JSON.parse(row.response)
      }
      default: return this.#change(name, args)
    }
  }
}
