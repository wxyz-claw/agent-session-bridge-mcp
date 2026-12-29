// A driver is a pure transformation. No shell, network, timers or credentials.
const drivers = new Map([
  ['echo', input => ({ state: 'completed', result: input })],
  ['word-count', input => ({
    state: 'completed',
    result: (input.match(/\S+/gu) ?? []).length
  })],
  ['fail', () => ({ state: 'failed', result: 'simulated_failure' })]
])

export const names = [...drivers.keys()]

export function advance(task) {
  const progress = task.progress + 1
  if (progress < task.steps) return { progress }
  return { progress, ...drivers.get(task.driver)(task.input) }
}
