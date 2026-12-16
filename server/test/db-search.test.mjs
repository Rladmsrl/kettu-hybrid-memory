import assert from 'node:assert/strict'
import test from 'node:test'
import { loadConfig } from '../src/config.mjs'
import { MemoryDatabase, buildCjkTokens, buildFtsQuery } from '../src/db.mjs'
import { createEmbeddingClient } from '../src/embeddings.mjs'
import { HybridMemoryService } from '../src/service.mjs'

function makeService(options = {}) {
  const config = loadConfig({
    host: '127.0.0.1',
    embeddingMode: 'off',
    dbPath: ':memory:',
    apiToken: 'test-token',
    embeddingApiKey: '',
    publicBaseUrl: options.publicBaseUrl ?? '',
    trashRetentionDays: options.trashRetentionDays ?? 90,
  })
  const db = new MemoryDatabase(':memory:')
  const embeddings = createEmbeddingClient(config.embedding, {
    embedFn: options.embedFn,
  })
  let clock = options.startTime ?? 1_700_000_000_000
  const service = new HybridMemoryService({
    db,
    embeddings,
    config,
    now: () => {
      clock += 1000
      return clock
    },
  })
  return { db, service, advanceClock: (ms) => (clock += ms) }
}

test('CJK bigram tokenization and FTS query building', () => {
  assert.equal(buildCjkTokens('全仓检索优先用'), '全仓 仓检 检索 索优 优先 先用')
  const q = buildFtsQuery('git grep 检索')
  assert.ok(q.includes('"git"'))
  assert.ok(q.includes('"grep"'))
  assert.ok(q.includes('"检索"'))
})

test('CRUD, scope isolation, CJK FTS5 search, revisions, and soft-delete trash', async () => {
  const { db, service } = makeService()
  try {
    const projScope = {
      layer: 'project',
      projectKey: 'sample_project',
      projectName: 'sample_project',
    }
    const globalScope = { layer: 'global' }

    const c1 = await service.create({
      scope: projScope,
      id: 'git-grep',
      draft: {
        title: '全仓检索优先用 git grep',
        description: '检索已跟踪代码从仓库根目录用 git grep -n，避免扫描缓存目录。',
        body: '优先使用 git grep -n 检索代码，不要扫描 node_modules。',
      },
      source: { agentId: 'test-agent-a', sessionId: 's1' },
    })
    assert.equal(c1.ok, true)
    assert.equal(c1.entry.id, 'git-grep')

    // Duplicate check
    const dup = await service.create({
      scope: projScope,
      id: 'git-grep',
      draft: { title: 'Dup', description: '', body: 'x' },
      source: { agentId: null, sessionId: null },
    })
    assert.equal(dup.ok, false)
    assert.equal(dup.code, 'duplicate')

    // Different scope allows same ID cleanly
    const cGlobal = await service.create({
      scope: globalScope,
      id: 'git-grep',
      draft: { title: 'Global git grep', description: 'global note', body: 'global body' },
      source: { agentId: 'test-agent-b', sessionId: 's2' },
    })
    assert.equal(cGlobal.ok, true)

    // CJK substring FTS5 search
    const foundZh = await service.list({ scope: projScope, query: '检索', offset: 0, limit: 10 })
    assert.equal(foundZh.mode, 'keyword')
    assert.equal(foundZh.items.length, 1)
    assert.equal(foundZh.items[0].id, 'git-grep')

    // Update & revision history
    const upd = await service.update({
      scope: projScope,
      id: 'git-grep',
      draft: {
        title: '全仓检索优先用 git grep (v2)',
        description: '更新后的描述',
        body: '更新后的正文内容。',
      },
      source: { agentId: 'test-agent-b', sessionId: 's3' },
    })
    assert.equal(upd.ok, true)
    const revs = service.listRevisions({ scopeKey: 'project:sample_project', id: 'git-grep' })
    assert.equal(revs.length, 2)
    assert.equal(revs[0].change_type, 'update')
    assert.equal(revs[1].change_type, 'create')

    // Soft-delete moves to Trash and removes from active list/get/search
    const del = service.delete({ scope: projScope, id: 'git-grep' })
    assert.deepEqual(del, { ok: true, deleted: true })
    assert.equal(service.get({ scope: projScope, id: 'git-grep' }), null)
    const afterDelSearch = await service.list({
      scope: projScope,
      query: '检索',
      offset: 0,
      limit: 10,
    })
    assert.equal(afterDelSearch.items.length, 0)

    const trash = service.listTrash()
    assert.equal(trash.length, 1)
    assert.equal(trash[0].entry.id, 'git-grep')

    // Restore from Trash brings it back AND re-indexes FTS5
    const restored = service.restoreTrash(trash[0])
    assert.equal(restored.ok, true)
    assert.equal(service.listTrash().length, 0)
    const afterRestore = await service.list({
      scope: projScope,
      query: '检索',
      offset: 0,
      limit: 10,
    })
    assert.equal(afterRestore.items.length, 1)
  } finally {
    db.close()
  }
})

test('Hybrid vector + FTS5 RRF semantic search finds semantically close entries without keyword overlap', async () => {
  // Deterministic toy embedding space: [deploy/docker, auth/token, ui/theme]
  const toyEmbed = async (text) => {
    const t = text.toLowerCase()
    if (t.includes('docker') || t.includes('容器') || t.includes('部署') || t.includes('vps')) {
      return [0.95, 0.05, 0.05]
    }
    if (t.includes('token') || t.includes('鉴权') || t.includes('登录')) {
      return [0.05, 0.95, 0.05]
    }
    return [0.05, 0.05, 0.95]
  }

  const { db, service } = makeService({ embedFn: toyEmbed })
  try {
    const scope = { layer: 'global' }
    await service.create({
      scope,
      id: 'vps-deploy',
      draft: {
        title: 'Production Docker compose guide',
        description: 'How to run containers on VPS',
        body: 'Use docker compose up -d on the VPS.',
      },
      source: { agentId: null, sessionId: null },
    })
    await service.create({
      scope,
      id: 'theme-guide',
      draft: {
        title: 'Color palette',
        description: 'Wisteria mist appearance settings',
        body: 'Use wisteria-mist theme.',
      },
      source: { agentId: null, sessionId: null },
    })

    // Pure Chinese semantic query with ZERO literal keyword overlap with English title/body!
    const res = await service.list({ scope, query: '容器部署', offset: 0, limit: 10 })
    assert.equal(res.mode, 'semantic')
    assert.ok(res.items.length >= 1)
    assert.equal(res.items[0].id, 'vps-deploy')
  } finally {
    db.close()
  }
})

test('getSessionContext respects maxBytes budget', async () => {
  const { db, service } = makeService()
  try {
    const scope = { layer: 'global' }
    for (let i = 0; i < 10; i++) {
      await service.create({
        scope,
        id: `entry-${i}`,
        draft: {
          title: `Memory title number ${i}`,
          description: 'A moderately long description for testing byte budget truncation.',
          body: 'Body text',
        },
        source: { agentId: null, sessionId: null },
      })
    }
    const ctx = service.getSessionContext({ scope, maxBytes: 220 })
    assert.equal(ctx.kind, 'entries')
    assert.equal(ctx.total, 10)
    assert.ok(ctx.entries.length >= 1 && ctx.entries.length < 10)
  } finally {
    db.close()
  }
})

const scope = { layer: 'global' }
const original = { scope, id: 'shared', draft: { title: 'initial', body: '银杏小径' } }
const target = { scopeKey: 'global', id: original.id }

test('purge, expiry and ID reuse isolate history and invalidate old actions', async (t) => {
  const { service, db, advanceClock } = makeService()
  t.after(() => db.close())
  await service.create(original)
  service.delete(original)
  const first = service.listTrash()[0]
  assert.match(first.trashId, /^[0-9a-f]{32}$/)
  service.restoreTrash(first)
  service.delete(original)
  assert.throws(() => service.purgeTrash(first), { status: 409 })
  assert.equal(service.purgeTrash(service.listTrash()[0]).purged, true)
  assert.equal(service.listRevisions(target).length, 0)
  await service.create(original)
  assert.equal(service.listRevisions(target).length, 1)
  service.delete(original)
  advanceClock(91 * 86400000)
  assert.equal(service.purgeExpiredTrash(), 1)
  assert.equal(service.listRevisions(target).length, 0)
  assert.equal(db.db.prepare('SELECT count(*) n FROM memory_revisions').get().n, 0)
})

test('failed revision rolls back main and FTS writes', async (t) => {
  const { service, db } = makeService()
  t.after(() => db.close())
  db.db.exec(
    "CREATE TRIGGER fail BEFORE INSERT ON memory_revisions BEGIN SELECT RAISE(ABORT, 'injected'); END",
  )
  await assert.rejects(service.create(original), /injected/)
  assert.equal(service.get(original), null)
  assert.equal(db.db.prepare('SELECT count(*) n FROM memories_fts').get().n, 0)
})

for (const operation of ['update', 'recreate', 'search']) {
  test('slow embedding cannot return stale content or overwrite after ' + operation, async (t) => {
    let release
    const { service, db } = makeService({
      embedFn: (text) =>
        text === 'slow' || text === '银杏'
          ? new Promise((resolve) => {
              release = () => resolve([1, 0])
            })
          : [1, 0],
    })
    t.after(() => db.close())
    await service.create(original)
    const pending =
      operation === 'search'
        ? service.list({ scope, query: '银杏' })
        : service.update({ ...original, draft: { title: 'slow' } })
    const newer = { ...original, draft: { title: 'newer' } }
    if (operation === 'update') await service.update(newer)
    else {
      service.delete(original)
      service.purgeTrash(service.listTrash()[0])
      if (operation === 'recreate') await service.create(newer)
    }
    release()
    if (operation === 'search') assert.equal((await pending).total, 0)
    else {
      await assert.rejects(pending, { status: 409 })
      assert.equal(service.get(original).title, 'newer')
      assert.equal(service.listRevisions(target)[0].title, 'newer')
      assert.equal(db.searchFts('global', 'slow').length, 0)
    }
  })
}

test('project and bot keys retain whitespace and case', async (t) => {
  const { service, db } = makeService()
  t.after(() => db.close())
  for (const key of ['a b', 'a  b', 'A B']) {
    for (const s of [
      { layer: 'project', projectKey: key },
      { layer: 'bot', botId: key },
    ]) {
      assert.equal((await service.create({ ...original, scope: s })).ok, true)
    }
  }
  assert.equal(service.exportEntries().length, 6)
})

test('all 201 FTS results plus substring and ID-only matches page once', async (t) => {
  const { service, db } = makeService()
  t.after(() => db.close())
  for (let i = 0; i < 201; i++) {
    await service.create({ scope, id: 'a' + i, draft: { title: 'findme' }, updatedAt: 123 })
  }
  await service.create({ scope, id: 'other', draft: { title: 'prefixfindmesuffix' } })
  await service.create({ scope, id: 'findme-id', draft: { title: 'other' } })
  const seen = new Set()
  for (const offset of [0, 100, 200]) {
    const page = await service.list({ scope, query: 'findme', limit: 100, offset })
    assert.equal(page.total, 203)
    assert.equal(page.hasMore, offset !== 200)
    for (const entry of page.items) seen.add(entry.id)
  }
  assert.equal(seen.size, 203)
})

test('context budget includes first entry, including multibyte characters', async (t) => {
  const { service, db } = makeService()
  t.after(() => db.close())
  await service.create({ ...original, draft: { title: '鲸'.repeat(80) } })
  for (const maxBytes of [0, 64]) {
    assert.deepEqual(service.getSessionContext({ scope, maxBytes }).entries, [])
  }
})

test('vectors must match current model, dimensions and content', async (t) => {
  const { service, db } = makeService({ embedFn: () => [1, 0] })
  t.after(() => db.close())
  const search = async () => (await service.list({ scope, query: 'unrelated' })).total
  await service.create(original)
  assert.equal(await search(), 1)
  service.embeddings.model = 'replacement'
  assert.equal(await search(), 0)
  assert.equal(service.getStatus().embeddedCount, 0)
  assert.deepEqual(await db.rebuildVectors(service.embeddings), { updated: 1, skipped: 0 })
  assert.equal(await search(), 1)
  const old = service.embeddings
  service.embeddings = createEmbeddingClient({ model: 'replacement' }, { embedFn: () => [1, 0, 0] })
  assert.equal(await search(), 0)
  service.embeddings = null
  await service.update({ ...original, draft: { title: 'new title' } })
  service.embeddings = old
  assert.equal(await search(), 0)
})

test('delete and restore failures keep FTS, versions, trash and revisions consistent', async (t) => {
  const { service, db } = makeService()
  t.after(() => db.close())
  await service.create(original)
  const fail = () => {
    throw new Error('injected')
  }
  const remove = db.deleteFts
  db.deleteFts = fail
  assert.throws(() => service.delete(original), /injected/)
  db.deleteFts = remove
  assert.equal(service.listRevisions(target).length, 1)
  assert.equal(db.searchFts('global', '银杏').length, 1)
  service.delete(original)
  const item = service.listTrash()[0]
  db.recordRevision = fail
  assert.throws(() => service.restoreTrash(item), /injected/)
  assert.equal(service.listTrash()[0].trashId, item.trashId)
  assert.equal(db.searchFts('global', '银杏').length, 0)
  db.db.exec(
    "CREATE TRIGGER block BEFORE DELETE ON memory_revisions BEGIN SELECT RAISE(ABORT, 'blocked'); END",
  )
  assert.throws(() => service.purgeTrash(item), /blocked/)
  assert.equal(service.listTrash()[0].trashId, item.trashId)
  assert.equal(service.listRevisions(target).length, 2)
})
