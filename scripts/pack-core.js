// Both distributions consume the same files. The release archive includes the
// root MIT grant without keeping a second license or building generated JS.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const pkg = JSON.parse(readFileSync(join(root, 'core', 'package.json')))
const files = ['index.cjs', 'index.d.ts', 'README.md', 'package.json']
const names = [...files, 'LICENSE'].sort()
const work = mkdtempSync(join(tmpdir(), 'control-core-'))
const dest = process.argv[2] ? resolve(process.argv[2]) : join(work, 'dist')
const env = {
  HOME: work, PATH: process.env.PATH, npm_config_offline: 'true',
  npm_config_ignore_scripts: 'true', npm_config_cache: join(work, 'cache'),
  npm_config_audit: 'false', npm_config_fund: 'false', npm_config_update_notifier: 'false'
}
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, env, encoding: 'utf8', timeout: 30000 })

try {
  const stage = join(work, 'package')
  const consumer = join(work, 'consumer')
  mkdirSync(stage)
  mkdirSync(consumer)
  // A custom TMPDIR can sit inside a different npm project. Give this
  // installation its own package boundary before resolving local dependencies.
  writeFileSync(join(consumer, 'package.json'), '{"name":"core-consumer","version":"0.0.0","private":true}')
  assert.equal(realpathSync(run('npm', ['prefix'], consumer).trim()), realpathSync(consumer))
  mkdirSync(dest, { recursive: true })
  for (const name of files) copyFileSync(join(root, 'core', name), join(stage, name))
  copyFileSync(join(root, 'LICENSE'), join(stage, 'LICENSE'))
  const [item] = JSON.parse(run('npm', ['pack', '--json', '--pack-destination', dest], stage))
  assert.equal(item.name, 'agent-session-bridge-core')
  assert.equal(item.version, pkg.version)
  assert.deepEqual(item.files.map(f => f.path).sort(), names)
  const archive = join(dest, item.filename)
  run('npm', ['install', '--no-save', archive], consumer)
  for (const name of names) {
    assert.deepEqual(readFileSync(join(consumer, 'node_modules', item.name, name)),
      readFileSync(join(stage, name)))
  }
  run(process.execPath, ['-e',
    "const c=require('agent-session-bridge-core'); if(c.strongest(['failed','completed'])!=='failed')process.exit(1)"],
  consumer)
  console.log(JSON.stringify({ name: item.name, version: item.version, filename: item.filename,
    integrity: item.integrity, sha256: createHash('sha256').update(readFileSync(archive)).digest('hex'),
    files: names }))
} finally {
  rmSync(work, { recursive: true, force: true })
}
