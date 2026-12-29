'use strict'

const { isAbsolute, relative, sep } = require('node:path')

// Record lookup must already be scoped to a verified caller and operation key.
// Storage adapters decide how to normalize or digest an input, and when to retire it.
function classifyReplay(record, intent, now) {
  if (!record) return 'new'
  if (record.retryUntil != null && Date.parse(record.retryUntil) < now) return 'expired'
  const equal = ['kind', 'target', 'inputDigest'].every(field => record[field] === intent[field])
  return equal ? 'replay' : 'conflict'
}

function rank(stage) {
  switch (stage) {
    case 'failed': return 3
    case 'interrupted': return 2
    case 'completed': return 1
    default: return 0
  }
}

function strongest(stages) {
  let best = null
  for (const stage of stages) if (rank(stage) > rank(best)) best = stage
  return best
}

function uncertain(stage) {
  return stage === 'unknown' || stage === 'partial' || stage === 'outcome_unknown'
}

// Merge evidence only within a single run. A change of identity is a new run.
// Preserve the first settlement time even when stronger evidence arrives later.
function mergeEvidence(record, patch, stamp) {
  const next = { ...record, ...patch }
  if (record.threadId === next.threadId && record.turnId === next.turnId) {
    const prior = rank(record.stage)
    if (prior > rank(next.stage)) {
      next.stage = record.stage
      next.failureCode = record.failureCode
    }
    if (prior === 3 && next.stage === 'failed') next.failureCode ??= record.failureCode
  }
  if (rank(record.stage) === 0 && rank(next.stage)) next.settledAt = stamp()
  return next
}

function recoveryAction(stage, hasTurn, observation) {
  if (stage === 'rejected') return 'inspect_rejection'
  if (uncertain(stage)) return 'inspect_effects'
  if (observation === undefined) {
    if (hasTurn || rank(stage) || stage === 'turn_started') return 'reconcile'
    return 'recheck_receipt'
  }
  if (rank(stage) || rank(observation)) {
    if (stage !== observation) return 'reconcile'
    return stage === 'completed' ? 'read_exact_result' : 'inspect_effects'
  }
  if (['needs_approval', 'needs_input'].includes(observation)) return 'inspect_pending_requests'
  return observation === 'timeout' ? 'wait_exact_run' : 'reconcile'
}

// Evaluate the owner after validating that the pending entry is still current.
function claimStatus(sameEntry, expires, now, active, owner, principal) {
  if (!sameEntry || expires <= now || !active()) return 'stale'
  return owner === null || owner === principal ? 'ok' : 'foreign'
}

function upsertSession(records, record) {
  const out = records.slice()
  let slot = -1
  for (let i = 0; i < out.length; i++) {
    if (out[i].session === record.session) {
      if (slot < 0) slot = i
    } else if (record.alias && out[i].alias === record.alias) return null
  }
  out[slot < 0 ? out.length : slot] = { ...record }
  return out
}

function pathsOverlap(a, b) {
  const below = path => !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)
  return below(relative(a, b)) || below(relative(b, a))
}

// The caller owns its resources and passes a trusted capability mapping.
// A shared owner must attest to each incumbent again just before dispatch.
function admission(threadId, workspace, mode, entries, policy, maxConcurrent, held) {
  if (!threadId || !workspace) return 'session'
  const incumbents = Array.from(entries)
  if (!held && incumbents.some(entry => entry.threadId === threadId)) return 'session'
  const requested = policy(mode)
  let paired = false
  for (const entry of incumbents) {
    if (held && entry.threadId === threadId) continue
    if (!pathsOverlap(workspace, entry.workspace)) continue
    const other = policy(entry.mode)
    if (requested.kind !== other.kind) return 'workspace'
    if (requested.kind === 'pair') {
      if (paired || incumbents.some(peer => peer !== entry &&
          pathsOverlap(entry.workspace, peer.workspace))) return 'pair'
      paired = true
      continue
    }
    const compatible = (requested.kind === 'shared' && entry.references === 1) ||
      (requested.kind === 'reader' && entry.workspace === workspace)
    if (!compatible || !requested.owner || requested.owner !== other.owner ||
        !other.shareable?.(held ?? 'claim')) return 'workspace'
  }
  return !held && maxConcurrent !== undefined && incumbents.length >= maxConcurrent
    ? 'capacity' : null
}

module.exports = {
  admission, claimStatus, classifyReplay, mergeEvidence, pathsOverlap, rank,
  recoveryAction, strongest, uncertain, upsertSession
}
