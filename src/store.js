import { existsSync, closeSync, lstatSync, mkdirSync, openSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { BridgeError } from './contract.js'

function ensurePrivate(path, directory) {
  const stat = lstatSync(path)
  if ((directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) ||
      stat.uid !== process.getuid() || (stat.mode & 0o077)) {
    throw new BridgeError('unsafe_state')
  }
}

function createIfAbsent(create) {
  try {
    create()
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
  }
}

function stateFile(directory, existing) {
  if (typeof directory !== 'string' || !directory || typeof process.getuid !== 'function') {
    throw new BridgeError('invalid_state')
  }
  const path = resolve(directory)
  if (!existing) createIfAbsent(() => mkdirSync(path, { mode: 0o700 }))
  if (existing && !existsSync(path)) throw new BridgeError('state_not_found')
  ensurePrivate(path, true)
  const legacy = join(path, 'runbridge.sqlite')
  const preferred = join(path, 'agent-session-bridge-mcp.sqlite')
  if (existsSync(legacy) && existsSync(preferred)) throw new BridgeError('ambiguous_state')
  const file = existsSync(legacy) ? legacy : preferred
  if (existing && !existsSync(file)) throw new BridgeError('state_not_found')
  if (!existing) createIfAbsent(() => closeSync(openSync(file, 'wx', 0o600)))
  ensurePrivate(file, false)
  return file
}

export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const value = fn()
    db.exec('COMMIT')
    return value
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

const applicationId = 1380075341

function indexSessions(db) {
  db.exec(`
    CREATE INDEX by_session ON tasks(owner, json_extract(snapshot, '$.sessionId'), seq);
    PRAGMA user_version = 3;
  `)
}

function initialize(db) {
  const { application_id: id } = db.prepare('PRAGMA application_id').get()
  const { user_version: version } = db.prepare('PRAGMA user_version').get()
  if (id === applicationId && version === 3) return
  if (id === applicationId && version === 2) return indexSessions(db)
  const migrate = id === applicationId && version === 1
  if (migrate) {
    db.exec('ALTER TABLE tasks RENAME TO legacy_tasks')
  } else if (id || version || db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get()) {
    throw new BridgeError('incompatible_state')
  }
  db.exec(`
    CREATE TABLE tasks (
      seq INTEGER PRIMARY KEY,
      id TEXT UNIQUE NOT NULL,
      owner TEXT NOT NULL,
      workspace TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN
        ('pending', 'running', 'approved', 'preparing', 'active', 'cancelling',
         'interrupted', 'unknown', 'completed', 'failed', 'denied', 'cancelled')),
      snapshot TEXT NOT NULL
    ) STRICT;
  `)
  if (migrate) {
    // The caller wraps every DDL and row copy in the same transaction.
    db.exec(`
      INSERT INTO tasks SELECT seq, id, owner, workspace, state, snapshot FROM legacy_tasks;
      DROP TABLE legacy_tasks;
    `)
  }
  db.exec(`
    CREATE INDEX by_owner ON tasks(owner, seq);
    CREATE UNIQUE INDEX occupied ON tasks(workspace) WHERE state = 'running';
    CREATE TABLE IF NOT EXISTS receipts (
      owner TEXT NOT NULL,
      operation TEXT NOT NULL,
      request TEXT NOT NULL,
      response TEXT NOT NULL,
      PRIMARY KEY(owner, operation)
    ) STRICT;
    PRAGMA application_id = ${applicationId};
  `)
  indexSessions(db)
}

export function openStore(directory, existing = false) {
  const db = new DatabaseSync(directory === undefined ? ':memory:' : stateFile(directory, existing), {
    timeout: 3000
  })
  try {
    db.exec('PRAGMA trusted_schema = OFF; PRAGMA synchronous = FULL')
    transaction(db, () => initialize(db))
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function sessionDirectory(directory, id, resume) {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new BridgeError('invalid_session')
  const parent = join(directory, 'sessions')
  if (!resume) createIfAbsent(() => mkdirSync(parent, { mode: 0o700 }))
  ensurePrivate(parent, true)
  const root = join(parent, id)
  if (!resume) mkdirSync(root, { mode: 0o700 })
  ensurePrivate(root, true)
  for (const sub of ['home', 'codex', 'work', 'tmp']) {
    const path = join(root, sub)
    if (!resume) mkdirSync(path, { mode: 0o700 })
    ensurePrivate(path, true)
  }
  return root
}
