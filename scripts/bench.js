import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { Bridge } from '../src/bridge.js'

function sample(count) {
  const b = new Bridge()
  const begin = performance.now()
  let receipts = 0
  let retries = 0
  let reads = 0
  const ids = []
  try {
    for (let i = 0; i < count; i++) {
      const { task } = b.call('task_start', {
        operation: 's' + i, input: 'two words', driver: 'word-count', steps: 2, workspace: 'x'
      })
      const { id } = task
      ids.push(id)
      b.decide({ operation: 'a' + i, decision: 'approve', id })
      const tick = { id, operation: 't' + i }
      assert.equal(b.call('task_step', tick).task.progress, 1)
      const retry = b.call('task_step', tick)
      assert.ok(retry.replayed)
      assert.equal(retry.task.progress, 1)
      retries++
      const done = b.call('task_step', { id, operation: 'f' + i })
      assert.equal(done.task.result, 2)
      receipts += 4
      assert.equal(b.call('task_status', { id }).task.state, 'completed')
      reads++
    }
    const listed = []
    let page
    let pages = 0
    do {
      page = b.call('task_list', page ? { after: page.next } : {})
      assert.ok(page.tasks.length <= 10)
      listed.push(...page.tasks.map(t => t.id))
      pages++
      assert.ok(pages <= Math.ceil(count / 10))
    } while (page.next)
    assert.deepEqual(listed, ids)
    assert.equal(pages, Math.ceil(count / 10))
    return { tasks: count, receipts, retries, reads, pages, ms: performance.now() - begin }
  } finally {
    b.close()
  }
}

sample(20)
const runs = Array.from({ length: 5 }, () => sample(200))
const samples = runs.map(r => Number(r.ms.toFixed(2))).sort((a, b) => a - b)
const { tasks, receipts, retries, reads, pages } = runs[0]
console.log(JSON.stringify({
  backend: 'in-memory', tasks, receipts, retries, reads, pages, samples, medianMs: samples[2]
}))
