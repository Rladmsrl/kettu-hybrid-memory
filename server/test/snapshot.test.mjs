import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { MemoryDatabase } from '../src/db.mjs'
import { HybridMemoryService } from '../src/service.mjs'
import { createEmbeddingClient } from '../src/embeddings.mjs'

test('online WAL snapshot restores scopes, trash, history, vectors and FTS to a fresh directory only', async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  const run = (...args) => execFileSync(process.execPath,
    [path.resolve('scripts/snapshot.mjs'), ...args], { cwd, stdio: 'pipe' })
  const db = new MemoryDatabase(path.join(cwd, 'test.db'))
  t.after(() => db.close())
  const embeddings = createEmbeddingClient({}, { embedFn: () => [1,0] })
  const svc = new HybridMemoryService({ db, config: {}, embeddings })
  const scopes = [{ layer: 'global' }, { layer: 'project', projectKey: 'P' }, { layer: 'bot', botId: 'B' }]
  for (const scope of scopes) await svc.create({ scope, id: 'x', draft: { title: '文档检索' } })
  svc.delete({ scope: scopes[2], id: 'x' })
  run('backup', 'test.db', 'snap')
  run('verify', 'snap')
  run('restore', 'snap', 'copy')
  assert.throws(() => run('restore', 'snap', 'copy'), /EEXIST/)
  const copy = new MemoryDatabase(path.join(cwd, 'copy/memory.db'))
  t.after(() => copy.close())
  const next = new HybridMemoryService({ db: copy, config: {}, embeddings })
  assert.deepEqual(next.listTrash(), svc.listTrash())
  assert.deepEqual(next.getStatus(), svc.getStatus())
  assert.equal(next.getStatus().embeddedCount, 2)
  assert.deepEqual(copy.listRevisions('bot:B', 'x'), db.listRevisions('bot:B', 'x'))
  assert.equal(copy.searchFts('project:P', '检索').length, 1)
  fs.appendFileSync(path.join(cwd, 'snap/memory.db'), 'tamper')
  assert.throws(() => run('restore', 'snap', 'bad'))
  assert.equal(fs.existsSync(path.join(cwd, 'bad')), false)
})
