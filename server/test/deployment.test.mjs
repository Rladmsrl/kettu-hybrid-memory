import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { HybridMemoryService } from '../src/service.mjs'
import { MemoryDatabase } from '../src/db.mjs'

test('setup checks port before writes, protects secrets and stages an upgrade as a copy', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-'))
  t.after(() => fs.rmSync(cwd, { force: true, recursive: true }))
  fs.mkdirSync(path.join(cwd, 'scripts'))
  fs.copyFileSync('scripts/snapshot.mjs', path.join(cwd, 'scripts/snapshot.mjs'))
  const run = (script, ...args) =>
    execFileSync(process.execPath, [path.resolve(script), ...args], {
      cwd,
      env: { API_TOKEN: 'inherited' },
      encoding: 'utf8',
      stdio: 'pipe',
    })
  const env = path.join(cwd, '.env')
  const server = net.createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = String(server.address().port)
  const setup = (...args) => run('scripts/setup.mjs', ...args, '--port', port)
  try {
    assert.throws(() => setup(), /EADDRINUSE/)
    assert.equal(fs.existsSync(env), false)
  } finally {
    server.close()
  }
  const db = new MemoryDatabase(path.join(cwd, 'source.db'))
  const service = new HybridMemoryService({ db, config: {} })
  const scope = { layer: 'global' }
  const policy = {
    ...service.manage('settings', { scope }).policy,
    autoMerge: true,
    autoArchive: true,
    autoCleanup: true,
    ttlDays: 14,
  }
  const { proof } = service.manage('preview', { scope, policy })
  service.manage('save', { scope, policy, proof })
  db.close()
  run('scripts/snapshot.mjs', 'backup', 'source.db', 'snap')
  const out = setup('--from', 'snap')
  assert.ok(fs.existsSync(path.join(cwd, 'data/memory.db')))
  const staged = new MemoryDatabase(path.join(cwd, 'data/memory.db'))
  const copy = new HybridMemoryService({ db: staged, config: {} })
  assert.deepEqual(copy.manage('settings', { scope }).policy, {
    ...policy,
    autoMerge: false,
    autoArchive: false,
    autoCleanup: false,
    revision: 2,
  })
  staged.close()
  const original = fs.readFileSync(env, 'utf8')
  const token = original.match(/^API_TOKEN=([a-f0-9]{64})$/m)[1]
  assert.ok(!out.includes(token))
  assert.equal(fs.statSync(env).mode & 0o777, 0o600)
  setup()
  assert.throws(() => setup('--from', 'snap'))
  assert.equal(fs.readFileSync(env, 'utf8'), original)
})

test('explicit Markdown preview, interrupted retry and verification across three scopes', async (t) => {
  const { createMemoryHttpServer } = await import('../src/http.mjs')
  const { HybridMemoryService } = await import('../src/service.mjs')
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  for (const folder of ['global', 'projects/repo', 'bots/demo']) {
    const dir = path.join(root, folder)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'one.md'), '---\ntitle: Testing\n---\nHello')
  }
  fs.writeFileSync(path.join(root, 'projects/repo/project.json'), '{"projectKey":"p"}')
  const config = { apiToken: 'test-only' }
  const db = new MemoryDatabase(':memory:')
  const service = new HybridMemoryService({ db, config })
  const server = createMemoryHttpServer({ service, config })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    db.close()
  })
  const run = (...args) =>
    promisify(execFile)(
      process.execPath,
      [path.resolve('scripts/import-kettu-memories.mjs'), '--memory-root', root, ...args],
      { cwd: root, env: { API_TOKEN: config.apiToken } },
    )
  await run('--dry-run')
  assert.equal(service.exportEntries().length, 0)
  await assert.rejects(run('--apply'))
  const url = ['--url', 'http://127.0.0.1:' + server.address().port]
  await service.create({
    scope: { layer: 'global' },
    id: 'one',
    draft: { title: 'Testing', body: 'Hello' },
  })
  await run('--apply', ...url)
  await run('--verify', ...url)
  fs.writeFileSync(path.join(root, 'global/one.md'), 'change')
  await run('--apply', ...url)
  await assert.rejects(run('--verify', ...url))
  assert.equal(service.exportEntries().length, 3)
})
