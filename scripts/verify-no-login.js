// Run only with the reviewed CLI on an isolated host. The scratch account
// starts empty. Do not import credentials, create a thread or request a model.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const [cli, bin] = process.argv.slice(2).map(path => realpathSync(path))
const dir = realpathSync(mkdtempSync(join(tmpdir(), 'bridge-no-login-')))
try {
  const root = join(dir, 'repo')
  const home = join(dir, 'empty')
  const state = join(dir, 'state')
  for (const path of [root, home]) mkdirSync(path, { mode: 0o700 })
  function run(...args) {
    const child = spawnSync(process.execPath, [bin, ...args, '--state', state], {
      cwd: dir, encoding: 'utf8', timeout: 18000,
      env: { HOME: dir, TMPDIR: dir, PATH: dirname(process.execPath) + ':/usr/bin:/bin' }
    })
    assert.ifError(child.error)
    return child
  }
  assert.equal(run('init', '--root', root, '--project', 'empty',
    '--codex', cli, '--chatgpt-home', home).status, 0)
  for (let attempt = 1; attempt <= 2; attempt++) {
    const result = run('check-login')
    assert.equal(result.status, 1)
    assert.equal(result.stdout.length, 0)
    const reason = result.stderr.match(/"code":"([a-z_]+)"/)?.[1]
    assert.equal(reason, 'chatgpt_login_required', 'empty CLI home, attempt ' + attempt)
  }
  console.log('Empty CLI home rejected twice. No thread or turn requested.')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
