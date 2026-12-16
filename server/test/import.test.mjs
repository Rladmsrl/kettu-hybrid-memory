import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { MemoryDatabase } from '../src/db.mjs'
import { HybridMemoryService } from '../src/service.mjs'
import { loadConfig, validateServerUrl } from '../src/config.mjs'
import { collectKettuMemories, importBatches } from '../../scripts/import-kettu-memories.mjs'

function temp(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hybrid-test-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('same-name projects require distinct exact host keys before any upload', (t) => {
  const dir = temp(t)
  for (const folder of ['app-111', 'app-222']) {
    const project = path.join(dir, 'projects', folder)
    fs.mkdirSync(project, { recursive: true })
    fs.writeFileSync(
      path.join(project, 'project.json'),
      JSON.stringify({ path: '/' + folder + '/app' }),
    )
    fs.writeFileSync(path.join(project, 'same.md'), 'body')
  }
  assert.throws(() => collectKettuMemories(dir), /Missing projectKey/)
  assert.throws(() => collectKettuMemories(dir, { 'app-111': 'a', 'app-222': 'a' }), /Duplicate/)
  const entries = collectKettuMemories(dir, { 'app-111': 'A  B', 'app-222': 'A B' })
  assert.deepEqual(entries.map((x) => x.scope.projectKey).sort(), ['A  B', 'A B'])
})

test('Markdown Unicode length, byte batches, and deletion state survive import retries', async (t) => {
  const dir = temp(t)
  fs.mkdirSync(path.join(dir, 'global'))
  const file = path.join(dir, 'global', 'x.md')
  fs.writeFileSync(file, 'a'.repeat(8003))
  assert.throws(() => collectKettuMemories(dir), /8000/)
  const body = '🐳'.repeat(4001)
  fs.writeFileSync(file, '---\ntitle: "鲸"\ndeletedAt: 123\n---\n\n' + body)
  const [item] = collectKettuMemories(dir)
  assert.equal(item.body, body)
  const entries = Array.from({ length: 40 }, (_, i) => ({ ...item, id: 'item-' + i }))
  const batches = importBatches(entries)
  assert.equal(batches.length, 2)
  assert.ok(batches.every((b) => Buffer.byteLength(b) <= 512 * 1024))
  assert.deepEqual(
    batches.flatMap((b) => JSON.parse(b).entries),
    entries,
  )
  const db = new MemoryDatabase(':memory:')
  t.after(() => db.close())
  const svc = new HybridMemoryService({ db, config: {} })
  assert.equal((await svc.importEntries([item])).created, 1)
  assert.equal(
    (await svc.importEntries([{ ...item, deletedAt: null }], { overwrite: true })).skipped,
    1,
  )
  assert.equal(svc.listTrash()[0].deletedAt, 123)
  assert.equal(svc.get(item), null)
  assert.equal(svc.exportEntries({ includeDeleted: true })[0].body, body)
  assert.equal((await svc.importEntries([{ ...item, deletedAt: 'bad' }])).errors.length, 1)
})

test('schema upgrade removes orphaned and reused-ID history, survives reopen', async (t) => {
  const file = path.join(temp(t), 'old.db')
  const old = new DatabaseSync(file)
  old.exec(`
    CREATE TABLE memory_revisions (rev_id INTEGER PRIMARY KEY, scope_key TEXT, memory_id TEXT,
      version INTEGER, title TEXT, description TEXT, body TEXT, agent_id TEXT, session_id TEXT,
      changed_at INTEGER, change_type TEXT);
    INSERT INTO memory_revisions VALUES
      (1,'global','old',1,'old','','private',NULL,NULL,1,'create'),
      (2,'global','x',1,'old','','private',NULL,NULL,1,'create'),
      (3,'global','x',1,'new','','kept',NULL,NULL,2,'create');
    CREATE TABLE memories (pk INTEGER PRIMARY KEY AUTOINCREMENT, scope_key TEXT, id TEXT,
      layer TEXT, title TEXT, description TEXT, body TEXT, updated_at INTEGER, created_at INTEGER,
      version INTEGER, deleted_at INTEGER, embedding BLOB, embedding_model TEXT, UNIQUE(scope_key,id));
    INSERT INTO memories VALUES (1,'global','x','global','new','','kept',2,2,1,3,NULL,NULL);
  `)
  old.close()
  const first = new MemoryDatabase(file)
  assert.deepEqual(
    first.listRevisions('global', 'x').map((x) => x.body),
    ['kept'],
  )
  assert.equal(first.db.prepare('SELECT count(*) n FROM memory_revisions').get().n, 1)
  assert.ok(first.listTrash()[0].trash_id)
  first.purgeExpiredTrash(3)
  first.close()
  const db = new MemoryDatabase(file)
  t.after(() => db.close())
  assert.equal(db.db.prepare('SELECT count(*) n FROM memory_revisions').get().n, 0)
  assert.equal(db.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
})

test('reject example secrets, unprotected listeners and non-local plaintext URLs', () => {
  assert.throws(() => loadConfig({ apiToken: 'change-me-to-a-long-random-secret' }), /example/)
  assert.throws(
    () => loadConfig({ host: '0.0.0.0', apiToken: '', allowUnauthenticated: true }),
    /authentication/,
  )
  assert.throws(() => validateServerUrl('http://example.org'))
  validateServerUrl('http://127.0.0.1:8787')
  validateServerUrl('https://example.org')
})
