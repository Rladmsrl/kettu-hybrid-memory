import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { MemoryDatabase } from '../src/db.mjs'
import { HybridMemoryService } from '../src/service.mjs'
import { loadConfig } from '../src/config.mjs'
import {
  LocalEmbedder,
  LOCAL_MODELS,
  bundledModelDir,
  DEFAULT_LOCAL_MODEL,
  downloadModel,
  autoLocalModel,
} from '../src/local-semantic.mjs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

// Deterministic toy model: each concept is one axis, so paraphrases share a direction
// without sharing characters. Axis 7 absorbs everything else.
const concepts = [
  ['发布', '上线', '部署', 'release', 'deploy'],
  ['备份', '恢复', 'backup', 'restore'],
  ['密钥', '凭据', 'token', 'secret'],
  ['缓存', 'redis', 'cache'],
  ['测试', 'test', 'jest'],
  ['日志', 'log'],
  ['周五', 'friday'],
]
function toyVector(text) {
  const v = new Array(8).fill(0)
  const lower = text.toLowerCase()
  concepts.forEach((words, i) => {
    for (const w of words) if (lower.includes(w)) v[i] += 1
  })
  v[7] = 0.15
  return v
}
const spec = {
  revision: 'toy',
  dimensions: 8,
  pooling: 'cls',
  minSimilarity: 0.5,
  relatedSimilarity: 0.9,
  mergeSimilarity: 0.95,
}
const scope = { layer: 'project', projectKey: 'p' }

async function setup(t, { embedFn = toyVector, load = true } = {}) {
  const db = new MemoryDatabase(':memory:')
  const calls = []
  const embedder = new LocalEmbedder({
    model: 'toy',
    spec,
    embedFn: async (text, opts) => {
      if (!opts?.query) calls.push(text)
      return embedFn(text, opts)
    },
  })
  const service = new HybridMemoryService({ db, config: {}, localEmbedder: embedder })
  t.after(() => {
    service.close()
    db.close()
  })
  if (load) await service.local.start()
  return { db, service, calls, embedder }
}

test('basic mode answers paraphrased queries with on-server vectors', async (t) => {
  const { service } = await setup(t)
  await service.create({ scope, id: 'release', draft: { title: '生产环境每周五发布', body: '先在预发环境回归' } })
  await service.create({ scope, id: 'backup', draft: { title: '数据库每天凌晨备份', body: '保留三十天' } })
  await service.create({ scope, id: 'cache', draft: { title: 'Redis 只做缓存' } })
  await service.local.drain()

  const hit = await service.list({ scope, query: '什么时候上线' })
  assert.equal(hit.mode, 'semantic')
  assert.equal(hit.local, true)
  assert.equal(hit.items[0].id, 'release')
  // Unrelated text stays below the model threshold instead of padding the list.
  const miss = await service.list({ scope, query: '推荐一部电影' })
  assert.equal(miss.total, 0)
  // Exact keywords still rank first.
  assert.equal((await service.list({ scope, query: 'Redis' })).items[0].id, 'cache')

  const status = service.getStatus()
  assert.equal(status.embeddingEnabled, true)
  assert.equal(status.embeddingMode, 'builtin')
  assert.equal(status.embeddingState, 'ready')
  assert.equal(status.embeddedCount, 3)
  assert.deepEqual(
    { total: status.localSemantic.total, indexed: status.localSemantic.indexed, pending: 0 },
    { total: 3, indexed: 3, pending: status.localSemantic.pending },
  )
  assert.match(status.summary, /Local Vector/)
})

test('timed-out local queries keep their inference slots until the underlying jobs finish', async (t) => {
  const pending = []
  const { service, embedder } = await setup(t, {
    embedFn: (text, { query }) =>
      query ? new Promise((resolve) => pending.push(() => resolve(toyVector(text)))) : toyVector(text),
  })
  await service.create({ scope, id: 'release', draft: { title: '生产发布' } })
  await service.local.drain()
  const slow = Array.from({ length: 12 }, () => embedder.embed('上线', { query: true, timeoutMs: 5 }))
  // Keep the event loop alive for the unref'ed deadlines, as the HTTP server would.
  await new Promise((resolve) => setTimeout(resolve, 15))
  assert.ok((await Promise.all(slow)).every((v) => v === null))
  assert.equal(pending.length, 4)
  const fallback = await service.list({ scope, query: '发布' })
  assert.equal(fallback.mode, 'keyword')
  assert.equal(fallback.items[0].id, 'release')
  assert.equal(pending.length, 4)
  pending.splice(0).forEach((finish) => finish())
  await new Promise((resolve) => setImmediate(resolve))
  const next = service.list({ scope, query: '上线' })
  assert.equal(pending.length, 1)
  pending[0]()
  assert.equal((await next).mode, 'semantic')
})

test('edits invalidate vectors, metadata bumps reuse them, deleted rows drop out', async (t) => {
  const { service, db, calls } = await setup(t)
  await service.create({ scope, id: 'a', draft: { title: '密钥放在 Vault' } })
  await service.create({ scope, id: 'b', draft: { title: '日志保留七天' } })
  await service.local.drain()
  const before = calls.length
  // Manual score bumps the version but leaves the text unchanged.
  service.manage('edit', { scope, ref: ref(db, 'a'), changes: { score: 80, protected: true } })
  assert.equal(service.getStatus().localSemantic.pending, 1)
  await service.local.drain()
  assert.equal(calls.length, before, 'unchanged text must not be embedded again')
  assert.equal(service.getStatus().localSemantic.indexed, 2)
  // Protected rows are still searchable locally because nothing leaves the server.
  assert.equal((await service.list({ scope, query: 'token 在哪' })).items[0].id, 'a')

  await service.update({ scope, id: 'b', draft: { title: '缓存使用 Redis' } })
  await service.local.drain()
  assert.equal(calls.length, before + 1)
  assert.equal((await service.list({ scope, query: 'cache' })).items[0].id, 'b')
  service.delete({ scope, id: 'b' })
  assert.equal((await service.list({ scope, query: 'cache' })).total, 0)
  assert.equal(service.getStatus().localSemantic.total, 1)
})

test('similar items, review pairs and manual merge use semantic matches', async (t) => {
  const { service, db } = await setup(t)
  await service.create({ scope, id: 'one', draft: { title: '每周五上线', body: 'deploy on friday' } })
  await service.create({ scope, id: 'two', draft: { title: '周五发布生产', body: '生产 release friday' } })
  await service.create({ scope, id: 'other', draft: { title: '单元测试统一 node:test' } })
  await service.local.drain()

  const similar = service.similar({ scope, id: 'one' }).items
  assert.deepEqual(similar.map((i) => i.id), ['two'])
  assert.ok(similar[0].cosine >= 0.95)

  const review = service.manage('review', { scope })
  const pair = review.items.find((i) => i.kind === 'similar')
  assert.ok(pair, 'semantic pair appears in the review list')
  assert.deepEqual([pair.left.id, pair.right.id].sort(), ['one', 'two'])
  assert.ok(pair.evidence.cosine >= 0.9)

  const compare = service.manage('compare', { scope, ref: ref(db, 'one'), peer: ref(db, 'two') })
  assert.equal(compare.kind, 'similar')
  assert.equal(compare.canMerge, true)
  assert.ok(compare.cosine >= 0.95)
  const unrelated = service.manage('compare', { scope, ref: ref(db, 'one'), peer: ref(db, 'other') })
  assert.equal(unrelated.canMerge, false)
})

test('a missing model only disables local semantics and failed rows do not spin', async (t) => {
  const db = new MemoryDatabase(':memory:')
  const embedder = new LocalEmbedder({ model: DEFAULT_LOCAL_MODEL, dirs: ['/nonexistent'], downloadDir: null })
  const service = new HybridMemoryService({ db, config: {}, localEmbedder: embedder })
  t.after(() => db.close())
  assert.equal(await service.local.start(), false)
  await service.create({ scope, id: 'x', draft: { title: '生产发布' } })
  const status = service.getStatus()
  assert.equal(status.embeddingState, 'unavailable')
  assert.equal((await service.list({ scope, query: '发布' })).mode, 'keyword')

  const flaky = await setup(t, {
    embedFn: (text) => {
      if (text.includes('坏')) throw new Error('boom')
      return toyVector(text)
    },
  })
  await flaky.service.create({ scope, id: 'bad', draft: { title: '坏数据' } })
  await flaky.service.create({ scope, id: 'good', draft: { title: '备份策略' } })
  assert.equal(await flaky.service.local.drain(), 2)
  assert.equal(await flaky.service.local.drain(), 0)
  const info = flaky.service.getStatus().localSemantic
  assert.deepEqual([info.indexed, info.failed, info.pending], [1, 1, 0])
})

test('review limits apply to current, in-scope candidates and skip exact duplicates', async (t) => {
  const { service } = await setup(t)
  await service.create({ scope, id: 'older', draft: { title: '周五上线' } })
  for (let i = 0; i < 22; i++) {
    await service.create({ scope, id: 'copy-' + i, draft: { title: '周五发布' } })
  }
  await service.create({ scope: { layer: 'global' }, id: 'elsewhere', draft: { title: '周五部署' } })
  await service.local.drain()
  const recent = service.local.relatedPairs('project:p', { limit: 2 })
  assert.equal(recent.length, 1)
  assert.deepEqual([recent[0].a.id, recent[0].b.id], ['copy-21', 'copy-20'])
  const review = service.manage('review', { scope, limit: 100 })
  assert.equal(review.items.filter((p) => p.kind === 'similar').length, 22)
  assert.equal(review.items.filter((p) => p.kind === 'exact').length, 21)
})

test('review filters semantic candidates before the pair limit', async (t) => {
  const { service } = await setup(t)
  await service.create({ scope, id: 'needle', draft: { title: '发布上线部署 release deploy 备份' } })
  for (let i = 0; i < 22; i++)
    await service.create({ scope, id: 'item-' + i, draft: { title: '发布 ' + String.fromCharCode(65 + i) } })
  await service.local.drain()
  const matches = service.manage('review', { scope, query: 'needle', limit: 100 })
  assert.equal(matches.total, 22)
  assert.ok(matches.items.every((p) => [p.left.id, p.right.id].includes('needle')))
})

test('a write failure during download is caught and leaves keyword search working', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khm-write-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const db = new MemoryDatabase(':memory:')
  const embedder = new LocalEmbedder({
    model: 'test',
    spec: { ...spec, repo: 'x/y', files: { 'missing/subdir': ['x', 1, 'abc'] } },
    downloadDir: dir,
    mirrors: ['https://a.example'],
    fetchImpl: async () => new Response('x'),
  })
  const service = new HybridMemoryService({ db, config: {}, localEmbedder: embedder })
  t.after(() => {
    service.close()
    db.close()
  })
  assert.equal(await service.local.start(), false)
  assert.match(embedder.reason, /ENOENT/)
  await service.create({ scope, id: 'release', draft: { title: '周五发布' } })
  assert.equal((await service.list({ scope, query: '发布' })).items[0].id, 'release')
})

test('offline mode rejects a same-size corrupted model before loading the native runtime', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khm-corrupt-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  fs.writeFileSync(path.join(dir, 'model.onnx'), 'bad')
  const model = new LocalEmbedder({
    model: 'test',
    spec: { ...spec, files: { 'model.onnx': ['x', 3, '0'.repeat(64)] } },
    dirs: [dir],
  })
  assert.equal(await model.load(), false)
  assert.match(model.reason, /verification/)
  const offline = { host: '127.0.0.1', localModelDownload: false }
  assert.equal(loadConfig(offline).localEmbedding.download, false)
  assert.throws(
    () => loadConfig({ ...offline, localEmbeddingModel: 'constructor' }),
    /LOCAL_EMBEDDING_MODEL/,
  )
})

test('model download resumes after a broken connection and rejects bad checksums', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'khm-model-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const payload = Buffer.alloc(9000, 7)
  payload.write('model')
  const sha = createHash('sha256').update(payload).digest('hex')
  const spec = { repo: 'x/y', revision: 'r', files: { 'model_quantized.onnx': ['m.onnx', payload.length, sha] } }
  const ranges = []
  const fetchImpl = async (url, { headers }) => {
    const start = Number(/bytes=(\d+)-/.exec(headers.range ?? '')?.[1] ?? 0)
    ranges.push(start)
    const first = start === 0
    let sent = false
    const body = new ReadableStream({
      pull(c) {
        if (!sent) {
          sent = true
          c.enqueue(payload.subarray(start, first ? 4000 : payload.length))
        } else if (first) c.error(new Error('reset'))
        else c.close()
      },
    })
    return { ok: true, status: first ? 200 : 206, body }
  }
  await downloadModel('fake', dir, { spec, fetchImpl, mirrors: ['https://a.example'] })
  assert.deepEqual(ranges, [0, 4000])
  assert.ok(fs.readFileSync(path.join(dir, 'model_quantized.onnx')).equals(payload))

  const bad = { ...spec, files: { 'other.onnx': ['m.onnx', payload.length, '0'.repeat(64)] } }
  const whole = async () => ({ ok: true, status: 200, body: new Blob([payload]).stream() })
  await assert.rejects(downloadModel('fake', dir, { spec: bad, fetchImpl: whole, mirrors: ['https://a.example'] }), /Checksum/)
  assert.equal(fs.existsSync(path.join(dir, 'other.onnx')), false)
  assert.deepEqual(fs.readdirSync(dir), ['model_quantized.onnx'])
})

test('small hosts get the compact model', () => {
  assert.equal(autoLocalModel(768 * 1024 ** 2), 'bge-small-zh-v1.5')
  assert.equal(autoLocalModel(1024 ** 3), DEFAULT_LOCAL_MODEL)
  assert.equal(autoLocalModel(8 * 1024 ** 3), DEFAULT_LOCAL_MODEL)
  assert.equal(autoLocalModel(0), DEFAULT_LOCAL_MODEL)
})

const realDir = bundledModelDir(DEFAULT_LOCAL_MODEL)
const hasModel = Object.keys(LOCAL_MODELS[DEFAULT_LOCAL_MODEL].files).every((f) =>
  fs.existsSync(realDir + '/' + f),
)
test('bundled Chinese model ranks paraphrases first', { skip: !hasModel, timeout: 60000 }, async (t) => {
  const db = new MemoryDatabase(':memory:')
  const embedder = new LocalEmbedder({ dirs: [realDir] })
  const service = new HybridMemoryService({ db, config: {}, localEmbedder: embedder })
  t.after(() => {
    service.close()
    db.close()
  })
  assert.equal(await service.local.start(), true)
  assert.equal(process.env.ORT_DISABLE_TELEMETRY, '1', 'ONNX Runtime telemetry stays off')
  const docs = {
    release: '生产环境每周五晚上发布，发布前需要在预发布环境回归测试',
    backup: '数据库每天凌晨三点自动备份到对象存储，保留三十天',
    secret: 'API 密钥存放在 Vault 中，禁止提交到 Git 仓库',
    style: '用户希望回答尽量简洁，用中文回复',
  }
  for (const [id, title] of Object.entries(docs)) await service.create({ scope, id, draft: { title } })
  await service.local.drain()
  for (const [query, id] of [
    ['数据丢了怎么恢复', 'backup'],
    ['where should API keys be stored', 'secret'],
    ['回复风格要求', 'style'],
    ['什么时候部署到线上', 'release'],
  ]) {
    const hit = await service.list({ scope, query })
    assert.equal(hit.mode, 'semantic', query)
    assert.equal(hit.items[0].id, id, query)
  }
  assert.equal((await service.list({ scope, query: '推荐一部科幻电影' })).total, 0)
})

function pkv(db, id) {
  const row = db.getRow('project:p', id)
  return { pk: row.pk, version: row.version }
}
function ref(db, id) {
  return { id, ...pkv(db, id) }
}
