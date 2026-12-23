import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MemoryDatabase } from '../src/db.mjs'
import { HybridMemoryService } from '../src/service.mjs'
import { createMemoryHttpServer } from '../src/http.mjs'
import { pauseStagedPolicies } from '../src/organize.mjs'
import { modelConfig, roles, answersFor } from '../src/models.mjs'
import { blockedText, verifyDraft } from '../src/judgment.mjs'
import { modelEnv, mockModels, scope, samples } from './mock-models.mjs'
import { LocalEmbedder } from '../src/local-semantic.mjs'

const project = { layer: 'project', projectKey: 'review' }
function fixture(
  t,
  { env = modelEnv, provider = mockModels, path = ':memory:', token = 'sample-auth', localEmbedder } = {},
) {
  let time = 1800000000000
  const db = new MemoryDatabase(path)
  const calls = []
  const config = { dbPath: path, apiToken: token, ai: modelConfig(env), maxRevisionsPerEntry: 30 }
  const service = new HybridMemoryService({
    config,
    db,
    now: () => time,
    localEmbedder,
    fetchImpl: (url, init) => {
      calls.push({ url, params: JSON.parse(init.body) })
      assert.equal(init.redirect, 'error')
      return provider(url, init)
    },
  })
  const ai = (action, data = {}) => service.intelligent(action, { scope, ...data })
  const configure = async (selected = roles, backfill = false) => {
    const { proof, policy } = await ai('status')
    return ai('configure', {
      proof,
      revision: policy.revision,
      roles: selected,
      backfill,
      siteWide: true,
    })
  }
  const drain = async () => {
    for (let i = 0; i < 25; i++) if (!(await service.ai.tick())) return
    assert.fail('queue did not become idle')
  }
  let done = false
  const close = () => {
    if (!done) {
      done = true
      service.ai.close()
      db.close()
    }
  }
  t.after(close)
  return {
    db,
    config,
    service,
    ai,
    calls,
    configure,
    drain,
    close,
    advance: (n) => {
      time += n
    },
  }
}

test('one gateway, Bailian path, role-specific overrides and credential boundaries', () => {
  const c = modelConfig({
    ...modelEnv,
    AI_DECISION_URL: 'https://work.cn-hongkong.maas.aliyuncs.com',
  })
  assert.equal(c.providers.embedding.model, 'qwen3.7-text-embedding-flash')
  assert.equal(c.providers.chat.model, 'deepseek-v4.1-flash-1214')
  assert.equal(
    c.providers.decision.url,
    'https://work.cn-hongkong.maas.aliyuncs.com/compatible-mode/v1/systemone',
  )
  assert.equal(c.providers.decision.issue, 'missing_key')
  assert.ok(!c.providers.decision.key)
  const split = modelConfig({
    AI_EMBEDDING_URL: 'https://e.invalid',
    AI_DECISION_URL: 'https://d.invalid',
    AI_API_KEY: 'common',
  })
  assert.ok(!split.providers.embedding.key && !split.providers.decision.key)
  const r = modelConfig({
    ...modelEnv,
    AI_DECISION_URL: 'https://d.invalid/compatible-mode/v1/systemone',
    AI_DECISION_API_KEY: 'dedicated',
    AI_CHAT_URL: 'http://chat.invalid',
  })
  assert.equal(r.providers.decision.key, 'dedicated')
  assert.equal(r.providers.decision.url, 'https://d.invalid/compatible-mode/v1/systemone')
  assert.equal(r.providers.chat.issue, 'invalid_config')
})

test('no key, no opt-in, no outbound data, stale confirmation rejected', async (t) => {
  const empty = fixture(t, { env: {} })
  assert.deepEqual(
    (await empty.ai('status')).models.map((r) => r.ready),
    [false, false, false, false],
  )
  await assert.rejects(empty.configure())
  const f = fixture(t)
  const before = await f.ai('status')
  await f.service.create(samples[0])
  await assert.rejects(
    f.ai('configure', { proof: before.proof, revision: 0, roles, backfill: true, siteWide: true }),
    { code: 'conflict' },
  )
  assert.equal((await f.service.list({ scope, query: '发布' })).total, 1)
  assert.equal(f.service.getSessionContext({ scope }).total, 1)
  await f.drain()
  assert.equal(f.calls.length, 0)
  assert.ok(!JSON.stringify(before).includes(modelEnv.AI_API_KEY))
  await assert.rejects(f.configure(['chat']))
  await assert.rejects(f.configure(['decision']))
  await assert.rejects(f.configure(['rerank']))
  const anon = fixture(t, { token: '' })
  await assert.rejects(anon.configure())
  assert.equal((await anon.ai('probe', { role: 'chat' })).issue, 'cancelled')
})

test('only new, non-sensitive content is queued site-wide while peers stay scope bound', async (t) => {
  const f = fixture(t)
  await f.service.create(samples[0])
  await f.configure()
  await f.service.create({ ...samples[0], scope: project })
  await f.service.create(samples[1])
  await f.service.create({
    scope,
    id: 'sensitive',
    draft: { title: '发布配置', body: 'API_KEY=secret-value' },
  })
  await f.service.create({ ...samples[0], id: 'guard' })
  const { item } = f.service.manage('info', { scope, id: 'guard' })
  f.service.manage('edit', { scope, ref: item.ref, changes: { protected: true } })
  assert.equal((await f.ai('status')).queue.pending, 6)
  assert.equal(f.service.getSessionContext({ scope }).total, 4)
  assert.equal(f.calls.length, 0)
  await f.drain()
  assert.equal(f.calls.length, 8)
  assert.doesNotMatch(JSON.stringify(f.calls), /secret-value/)
  assert.deepEqual((await f.ai('review')).items[0].pairs, [])
  assert.equal((await f.service.list({ scope, query: 'release-fri' })).fallback, 'exact')
  assert.equal((await f.service.list({ scope, query: 'API_KEY=abc' })).fallback, 'private')
  assert.equal((await f.service.list({ scope: project, query: '发布' })).mode, 'semantic')
  assert.equal((await f.service.list({ scope, query: modelEnv.AI_API_KEY })).fallback, 'private')
  assert.deepEqual(
    (await f.service.list({ scope, query: '上线日期' })).items.map((r) => r.id),
    ['release-fri'],
  )
  assert.equal(f.service.getStatus().embeddedCount, 2)
  await f.configure([])
  assert.equal((await f.service.list({ scope, query: '上线日期' })).total, 0)
  await f.ai('clearVectors', { revision: 2, siteWide: true })
  assert.equal((await f.ai('status')).vectors, 0)
})

test('verified drafts preserve sources, approvals are single-use and reversible, scores are separate', async (t) => {
  const f = fixture(t)
  for (const s of samples) await f.service.create(s)
  await f.configure(roles, true)
  await f.drain()
  assert.equal(f.calls.length, 8)
  assert.ok(f.calls.every((c) => Object.keys(c.params.questions || {}).length <= 11))
  const items = (await f.ai('review')).items
  assert.equal(items.length, 2)
  const { ref, pairs, suggested } = items[0]
  const peer = pairs[0].ref
  assert.equal(pairs[0].choice, 'supersedes')
  await f.ai('score', { ref, value: suggested, revision: 1 })
  assert.equal(f.db.getRow('global', ref.id).manual_score, null)
  assert.equal(f.service.manage('info', { scope, id: ref.id }).item.score, suggested)
  assert.equal(f.service.manage('compare', { scope, ref, peer }).left.score, suggested)
  assert.equal((await f.ai('status')).scores[0].value, suggested)
  await f.ai('score', { ref, revision: 1, undo: true })
  assert.equal((await f.ai('status')).scores.length, 0)
  const draft = await f.ai('draft', { ref, peer, revision: 1 })
  assert.ok(draft.ticket)
  assert.equal(f.calls.length, 10)
  assert.ok(f.calls[8].url.endsWith('/chat/completions'))
  assert.ok(f.calls[9].params.questions.complete)
  const approval = { revision: 1, ticket: draft.ticket }
  await assert.rejects(f.ai('apply', { ...approval, scope: project }), { code: 'conflict' })
  const note = await f.ai('apply', approval)
  assert.equal(f.db.getRow('global', note.ref.id).is_protected, 1)
  await assert.rejects(f.ai('apply', approval), { code: 'conflict' })
  await f.ai('undoNote', { revision: 1, ref: note.ref })
  assert.equal((await f.ai('status')).notes.length, 0)
  assert.equal((await f.service.list({ scope })).total, 2)
  for (const s of samples) assert.equal(f.service.get(s).body, s.draft.body)
  const pending = await f.ai('draft', { ref, peer, revision: 1 })
  await f.service.update({ ...samples[0], draft: { title: '修改', body: '新内容' } })
  await assert.rejects(f.ai('apply', { revision: 1, ticket: pending.ticket }), { code: 'conflict' })
  assert.equal((await f.ai('review')).items[0].pairs.length, 0)
})

test('time transitions affect empty lists, session summaries and hybrid search and can be undone', async (t) => {
  const f = fixture(t)
  await f.configure()
  for (const s of samples) await f.service.create(s)
  await f.drain()
  const [prior, latest] = samples.map((s) => f.service.manage('info', s).item.ref)
  await f.ai('schedule', {
    revision: 1,
    ref: prior,
    peer: latest,
    effective: f.service.now() + 1000,
  })
  const check = async (id) => {
    const one = (res) =>
      assert.deepEqual(
        res.map((r) => r.id),
        [id],
      )
    one(f.service.getSessionContext({ scope }).entries)
    one((await f.service.list({ scope })).items)
    one((await f.service.list({ scope, query: '生产' })).items)
  }
  await check(prior.id)
  f.advance(1000)
  await check(latest.id)
  await f.ai('undoChange', { revision: 1, id: (await f.ai('status')).changes[0].id })
  assert.equal(f.service.getSessionContext({ scope }).total, 2)
})

test('in-flight indexing is discarded after change, protection or revocation', async (t) => {
  for (const kind of ['edit', 'protect', 'revoke']) {
    let release
    const wait = new Promise((ok) => {
      release = ok
    })
    const f = fixture(t, {
      provider: async (...args) => {
        await wait
        return mockModels(...args)
      },
    })
    await f.configure(['embedding'])
    await f.service.create(samples[0])
    const worker = f.service.ai.tick()
    assert.equal(f.calls.length, 1)
    if (kind === 'edit')
      await f.service.update({ ...samples[0], draft: { title: '新版', body: 'changed' } })
    if (kind === 'revoke') await f.configure([])
    if (kind === 'protect')
      f.service.manage('edit', {
        scope,
        ref: f.service.manage('info', samples[0]).item.ref,
        changes: { protected: true },
      })
    release()
    await worker
    assert.equal((await f.ai('status')).counts.indexed, 0)
    assert.equal((await f.ai('status')).queue.pending, kind === 'edit' ? 1 : 0)
    await f.drain()
    assert.equal(f.calls.length, kind === 'edit' ? 2 : 1)
  }
})

test('provider failures stay isolated, malformed answers fail closed, budget survives retries', async (t) => {
  const f = fixture(t, {
    provider: (url, init) =>
      url.endsWith('/systemone')
        ? new Response('sensitive upstream error', { status: 429 })
        : mockModels(url, init),
  })
  await f.configure()
  await f.service.create(samples[0])
  await f.drain()
  const status = await f.ai('status')
  assert.equal(status.queue.retrying, 1)
  assert.equal(status.models[1].state, 'limited')
  assert.doesNotMatch(JSON.stringify(status), /sensitive upstream/)
  assert.equal((await f.service.list({ scope, query: '上线日期' })).mode, 'semantic')
  await f.ai('pause', { revision: 1, paused: true, siteWide: true })
  f.advance(31000)
  assert.equal(await f.service.ai.tick(), false)
  await f.ai('pause', { revision: 1, paused: false, siteWide: true })
  assert.equal(await f.service.ai.tick(), true)
  const b = fixture(t, { env: { ...modelEnv, AI_DAILY_LIMIT: '1' } })
  await b.configure(['embedding'])
  await b.service.create(samples[0])
  await b.drain()
  const result = await b.service.list({ scope, query: '发布' })
  assert.equal(result.mode, 'keyword')
  assert.equal(result.fallback, 'budget')
  assert.equal(result.total, 1)
  assert.equal(b.calls.length, 1)
  b.advance(86400000)
  assert.equal((await b.service.list({ scope, query: '上线日期' })).mode, 'semantic')
  const q = { a: { type: 'score', criteria: ['x', 'y'] } }
  assert.throws(() =>
    answersFor(q, {
      answers: { a: { type: 'score', confidence: 1, probabilities: { 0: 1, 1: 0 }, score: 1 } },
    }),
  )
  assert.throws(() =>
    answersFor({ a: { type: 'noul' } }, { answers: { a: { type: 'noul', noul: 2 } } }),
  )
  assert.throws(() =>
    verifyDraft(
      { A: '周三', B: '周五' },
      {
        facts: [
          {
            text: '8日发布',
            evidence: [
              { id: 'A', quote: '周三' },
              { id: 'B', quote: '周五' },
            ],
          },
        ],
        unresolved: [],
      },
    ),
  )
  assert.throws(() =>
    verifyDraft(
      { A: '周三', B: '周五' },
      { facts: [{ text: '发布', evidence: [{ id: 'A', quote: '周五' }] }], unresolved: [] },
    ),
  )
})

test('slow query aborts at 1200ms, shape mismatch returns keywords, session context stays synchronous', async (t) => {
  let stage = 0
  const f = fixture(t, {
    provider: (url, init) => {
      if (stage === 1)
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => resolve(mockModels(url, init)), 2200)
          init.signal.addEventListener('abort', () => {
            clearTimeout(timer)
            reject(init.signal.reason)
          })
        })
      if (stage === 2) return Response.json({ data: [{ embedding: [1, 2] }] })
      return mockModels(url, init)
    },
  })
  await f.configure(['embedding'])
  await f.service.create(samples[0])
  await f.drain()
  stage = 1
  const start = performance.now()
  const pending = f.service.list({ scope, query: '发布' })
  assert.equal(f.service.getSessionContext({ scope }).entries.length, 1)
  const result = await pending
  assert.equal(result.fallback, 'timeout')
  assert.equal(result.total, 1)
  assert.ok(performance.now() - start < 1700)
  stage = 2
  assert.equal((await f.service.list({ scope, query: '发布' })).fallback, 'invalid_response')
})

test('cloud mode falls back to built-in vectors for failed or private queries', async (t) => {
  let broken = false
  const toy = (text) => [/发布|上线|release/i.test(text) ? 1 : 0, /备份|backup/i.test(text) ? 1 : 0, 0.1]
  const localEmbedder = new LocalEmbedder({
    model: 'toy',
    spec: { revision: 'toy', dimensions: 3, minSimilarity: 0.5, relatedSimilarity: 0.9 },
    embedFn: toy,
  })
  const f = fixture(t, {
    localEmbedder,
    provider: (url, init) =>
      broken ? Response.json({ data: [{ embedding: [1, 2] }] }) : mockModels(url, init),
  })
  await f.service.local.start()
  await f.configure(['embedding'])
  await f.service.create({ scope, id: 'ship', draft: { title: '生产环境每周五发布' } })
  await f.service.create({ scope, id: 'keep', draft: { title: '数据库每天备份' } })
  await f.drain()
  await f.service.local.drain()
  broken = true
  const failed = await f.service.list({ scope, query: '什么时候上线' })
  assert.equal(failed.fallback, 'invalid_response')
  assert.equal(failed.mode, 'semantic')
  assert.equal(failed.local, true)
  assert.deepEqual(failed.items.map((r) => r.id), ['ship'])
  // A query that must not leave the server can still use on-server vectors.
  const before = f.calls.length
  const secret = await f.service.list({ scope, query: 'API_KEY=abc 备份策略' })
  assert.equal(secret.fallback, 'private')
  assert.equal(secret.local, true)
  assert.equal(secret.items[0].id, 'keep')
  assert.equal(f.calls.length, before)
  f.service.local.close()
})

test('queue resumes on restart, changed endpoints are quarantined, staged restore resets permission', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'khm-queue-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'memory.db')
  const f = fixture(t, { path })
  await f.configure()
  await f.service.create(samples[0])
  f.close()
  const moved = fixture(t, { path, env: { ...modelEnv, AI_BASE_URL: 'https://new.invalid/v1' } })
  assert.ok((await moved.ai('status')).policy.changed)
  await moved.drain()
  assert.equal(moved.calls.length, 0)
  moved.close()
  const resumed = fixture(t, { path })
  resumed.advance(61000)
  await resumed.drain()
  assert.equal(resumed.calls.length, 4)
  pauseStagedPolicies(resumed.db)
  assert.deepEqual((await resumed.ai('status')).policy.selected, [])
  assert.equal((await resumed.ai('review')).total, 0)
  assert.equal(resumed.db.db.prepare('SELECT count(*) AS n FROM ai_allowed').get().n, 0)
  resumed.close()
})

test('withheld approval when decision rejects evidence, dismissed or protected pairs cannot draft', async (t) => {
  const f = fixture(t, {
    provider: async (url, init) => {
      const r = mockModels(url, init)
      if (!JSON.parse(init.body).questions?.complete) return r
      const data = await r.json()
      data.answers.complete.noul = 0.3
      return Response.json(data)
    },
  })
  await f.configure()
  for (const s of samples) await f.service.create(s)
  await f.drain()
  const [ref, peer] = samples.map((s) => f.service.manage('info', s).item.ref)
  const draft = await f.ai('draft', { revision: 1, ref, peer })
  assert.equal(draft.ok, false)
  assert.ok(!draft.ticket)
  f.service.manage('ignore', { ref, peer, scope })
  await assert.rejects(f.ai('draft', { revision: 1, ref, peer }), { code: 'conflict' })
  assert.ok((await f.ai('review')).items.every((i) => !i.pairs.length))
})

test('HTTP authorization, safe model probes and assets', async (t) => {
  const f = fixture(t)
  const server = createMemoryHttpServer(f)
  await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok))
  t.after(() => server.close())
  const base = 'http://127.0.0.1:' + server.address().port
  const post = (name, params, token = f.config.apiToken) =>
    fetch(base + '/v1/ai/' + name, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token },
      body: JSON.stringify({ scope, ...params }),
    })
  assert.equal((await post('status', {}, 'wrong')).status, 401)
  assert.equal((await fetch(base + '/intelligence.js')).status, 200)
  assert.equal((await fetch(base + '/usage.js')).status, 200)
  await f.service.create(samples[0])
  for (const role of roles) assert.ok((await (await post('probe', { role })).json()).ok)
  assert.doesNotMatch(JSON.stringify(f.calls), /生产发布计划/)
  assert.doesNotMatch(await (await post('status')).text(), /dummy-key|sample-auth/)
  assert.equal((await post('bad-action')).status, 400)
})

test('quoted credentials, connection strings and short configured secrets stay local', async (t) => {
  const f = fixture(t, { env: { ...modelEnv, AI_API_KEY: 'abcKey' }, token: 'auth77' })
  await f.configure()
  await f.service.create(samples[0])
  const secrets = [
    '{"api_key":"example-x"}',
    "'apiToken': 'example-y'",
    '令牌：secret-token',
    'refresh_token=example',
    'postgres://name:example@db.invalid',
    'auth77',
    'abcKey',
    'api_\u200bkey = test',
  ]
  for (const [idx, body] of secrets.entries()) {
    await f.service.create({ scope, id: 'hidden-' + idx, draft: { title: '生产发布计划', body } })
  }
  await f.drain()
  assert.equal(f.calls.length, 4)
  assert.deepEqual(f.calls[1].params.state.candidates, {})
  for (const query of secrets)
    assert.equal((await f.service.list({ scope, query })).fallback, 'private')
  assert.equal(f.calls.length, 4)
  assert.equal((await f.service.list({ scope })).total, secrets.length + 1)
  const same = fixture(t, { token: modelEnv.AI_API_KEY })
  assert.ok((await same.ai('status')).models.every((m) => !m.ready))
  await assert.rejects(same.configure())
  assert.equal((await same.ai('probe', { role: 'embedding' })).issue, 'invalid_config')
  assert.equal(same.calls.length, 0)
})

test('invalid budget does not silently enable 1000 calls', async (t) => {
  for (const value of ['0', '-1', '1.5', 'bad']) {
    const f = fixture(t, { env: { ...modelEnv, AI_DAILY_LIMIT: value } })
    assert.equal((await f.ai('status')).limit, 0)
    await assert.rejects(f.configure())
    await f.service.create(samples[0])
    assert.equal((await f.service.list({ scope, query: '发布' })).total, 1)
    assert.equal(f.calls.length, 0)
  }
})

test('metadata edits preserve approved indexing and dates without granting older entries', async (t) => {
  const f = fixture(t)
  await f.service.create({ ...samples[0], id: 'old' })
  await f.configure()
  for (const s of samples) await f.service.create(s)
  const info = (id) => f.service.manage('info', { scope, id }).item
  const change = (id, changes) => f.service.manage('edit', { scope, ref: info(id).ref, changes })
  const [a, b] = samples.map((s) => s.id)
  change('old', { score: 45 })
  change(a, { expiresAt: f.service.now() + 86400000 })
  assert.equal((await f.ai('status')).queue.pending, 6)
  await f.drain()
  assert.equal(f.calls.length, 8)
  await f.ai('schedule', {
    revision: 1,
    ref: info(a).ref,
    peer: info(b).ref,
    effective: f.service.now() + 1000,
  })
  change(a, { score: 88 })
  const state = await f.ai('status')
  assert.equal(state.changes.length, 1)
  assert.equal(state.counts.indexed, 2)
  assert.equal((await f.service.list({ scope, query: '同义词' })).total, 1)
  assert.equal((await f.ai('review')).items.length, 2)
  change(b, { protected: true })
  assert.equal((await f.ai('status')).changes.length, 0)
  assert.equal((await f.ai('status')).counts.indexed, 1)
  assert.equal((await f.ai('review')).items.length, 1)
})

test('all reads use one instant when the clock crosses a scheduled change', async (t) => {
  const f = fixture(t)
  await f.configure(['embedding', 'decision'])
  for (const s of samples) await f.service.create(s)
  await f.drain()
  const [ref, peer] = samples.map((s) => f.service.manage('info', s).item.ref)
  const effective = f.service.now() + 10
  await f.ai('schedule', { revision: 1, ref, peer, effective })
  for (const query of ['', '生产']) {
    let now = effective - 1
    f.db.clock = () => now++
    const res = await f.service.list({ scope, query })
    assert.equal(res.total, 1)
    assert.deepEqual(
      res.items.map((r) => r.id),
      [ref.id],
    )
    now = effective - 1
    const context = f.service.getSessionContext({ scope })
    assert.equal(context.total, 1)
    assert.deepEqual(
      context.entries.map((r) => r.id),
      [ref.id],
    )
    assert.equal((await f.service.list({ scope, query: peer.id })).total, 0)
  }
})

test('testing and reauthorizing preserve pause, malformed backfill flags cannot reset jobs', async (t) => {
  const f = fixture(t)
  await f.configure()
  await f.ai('pause', { paused: true, revision: 1, siteWide: true })
  await f.service.create(samples[0])
  const before = await f.ai('status')
  await assert.rejects(
    f.ai('configure', {
      roles,
      proof: before.proof,
      revision: 1,
      backfill: 'false',
      siteWide: true,
    }),
    { code: 'invalid_params' },
  )
  assert.equal((await f.ai('status')).queue.pending, 3)
  await f.configure(roles, true)
  assert.ok((await f.ai('status')).policy.paused)
  assert.equal(await f.service.ai.tick(), false)
  await f.ai('pause', { paused: false, revision: 2, siteWide: true })
  await f.drain()
  assert.equal(f.calls.length, 4)
})

test('backfill confirmation detects different records with the same count, last PK and version sum', async (t) => {
  const f = fixture(t)
  for (const s of samples) await f.service.create(s)
  const [a, b] = samples
  await f.service.create({ ...a, id: 'last' })
  f.service.delete(a)
  await f.service.update(b)
  await f.service.update(b)
  const before = await f.ai('status')
  f.service.delete(b)
  f.db.restoreFromTrash('global', a.id, f.service.now(), 30)
  const ref = f.service.manage('info', a).item.ref
  f.service.manage('edit', { scope, ref, changes: { protected: false } })
  const after = await f.ai('status')
  assert.deepEqual(before.counts, after.counts)
  assert.notEqual(before.proof, after.proof)
  await assert.rejects(
    f.ai('configure', { revision: 0, roles, backfill: true, proof: before.proof, siteWide: true }),
    { code: 'conflict' },
  )
  assert.equal((await f.ai('status')).queue.pending, 0)
})

test('candidate scanning yields and rechecks revocation and peer protection before sending', async (t) => {
  for (const action of ['revoke', 'protect']) {
    const f = fixture(t)
    await f.configure(['embedding', 'decision'])
    for (let i = 0; i < 70; i++) {
      await f.service.create({
        scope,
        id: 'm' + i,
        draft: { title: '发布记录', body: i === 1 ? '生产发布计划，标记为私有' : '生产发布计划' },
      })
    }
    // Exercise a decision job while the candidate scan is yielding, before vectorization.
    f.db.db.exec("UPDATE ai_jobs SET run_at=run_at+1 WHERE kind='embedding'")
    const worker = f.service.ai.tick()
    assert.equal(f.calls.length, 0)
    if (action === 'revoke') await f.configure([])
    else {
      const ref = f.service.manage('info', { scope, id: 'm1' }).item.ref
      f.service.manage('edit', { scope, ref, changes: { protected: true } })
    }
    await worker
    assert.equal(f.calls.length, action === 'revoke' ? 0 : 1)
    assert.doesNotMatch(JSON.stringify(f.calls), /标记为私有/)
  }
})

test('draft checks reject new signs, fabricated percentages and incomplete source fragments', async (t) => {
  for (const [quote, text] of [
    ['阈值 -10', '阈值 10'],
    ['费用 50', '费用 50%'],
    ['上线 3 天', '上线 ５ 天'],
  ]) {
    const state = { A: quote, B: '按生产环境执行' }
    assert.throws(
      () =>
        verifyDraft(state, {
          facts: [
            {
              text,
              evidence: [
                { id: 'A', quote },
                { id: 'B', quote: state.B },
              ],
            },
          ],
          unresolved: [],
        }),
      { code: 'unsupported' },
    )
  }
  const f = fixture(t)
  await f.configure()
  await f.service.create(samples[0])
  await f.service.create({
    ...samples[1],
    draft: { title: '生产发布计划', body: '发布'.repeat(980) + '仅允许在周末临时发布' },
  })
  await f.drain()
  const [ref, peer] = samples.map((s) => f.service.manage('info', s).item.ref)
  const calls = f.calls.length
  assert.equal((await f.ai('draft', { revision: 1, ref, peer })).issue, 'truncated')
  assert.equal(f.calls.length, calls)
  assert.ok((await f.ai('review')).items.some((item) => item.truncated))
  await assert.rejects(f.ai('schedule', { revision: 1, ref, peer, effective: f.service.now() }), {
    code: 'conflict',
  })
})

test('a discarded approval and a stale score action cannot be applied again', async (t) => {
  const f = fixture(t)
  await f.configure()
  for (const sample of samples) await f.service.create(sample)
  await f.drain()
  const [item] = (await f.ai('review')).items
  const ticket = (await f.ai('draft', { ref: item.ref, peer: item.pairs[0].ref, revision: 1 }))
    .ticket
  assert.ok(ticket)
  await f.ai('discard', { ticket, revision: 1 })
  await assert.rejects(f.ai('apply', { ticket, revision: 1 }), { code: 'conflict' })
  const accept = { ref: item.ref, revision: 1, value: item.suggested }
  await f.ai('score', accept)
  await assert.rejects(f.ai('score', accept), { code: 'conflict' })
  await assert.rejects(
    f.ai('score', { revision: 1, ref: { ...item.ref, value: item.suggested - 1 }, undo: true }),
    { code: 'conflict' },
  )
  assert.equal((await f.ai('status')).scores[0].value, item.suggested)
})

test('failed evidence verification and truncated provider responses never show a healthy probe', async (t) => {
  for (const reason of ['length', 'stop']) {
    const f = fixture(t, {
      provider: () =>
        Response.json({
          choices: [
            {
              finish_reason: reason,
              message: { content: JSON.stringify({ facts: [], unresolved: [] }) },
            },
          ],
        }),
    })
    const probe = await f.ai('probe', { role: 'chat' })
    const status = await f.ai('status')
    assert.equal(probe.issue, reason === 'length' ? 'invalid_response' : 'unsupported')
    assert.equal(status.models.find((m) => m.role === 'chat').state, probe.issue)
    assert.equal(status.usage[0].failed, 1)
  }
  assert.throws(
    () =>
      answersFor(
        { known: { type: 'noul' } },
        {
          answers: {
            known: { type: 'noul', noul: 1 },
            extra: { type: 'noul', noul: 0.1 },
          },
        },
      ),
    { code: 'invalid_response' },
  )
})

test('restarting with a changed dimension cannot mix incompatible vectors, clearing allows a rebuild', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'khm-dim-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'memory.db')
  const first = fixture(t, { path })
  await first.configure(['embedding'])
  await first.service.create(samples[0])
  await first.drain()
  first.close()
  const f = fixture(t, { path, provider: () => Response.json({ data: [{ embedding: [1, 0] }] }) })
  const result = await f.service.list({ scope, query: '发布' })
  assert.equal(result.fallback, 'invalid_response')
  assert.equal(result.total, 1)
  await f.configure([])
  await f.ai('clearVectors', { revision: 2, siteWide: true })
  await f.configure(['embedding'], true)
  await f.drain()
  assert.equal((await f.ai('status')).counts.indexed, 1)
  assert.equal((await f.service.list({ scope, query: '发布' })).mode, 'semantic')
  f.close()
})

test('unknown failures stop after five attempts and explicit retry recovers the same version', async (t) => {
  let failed = true
  const f = fixture(t, {
    provider: (...args) => (failed ? new Response('', { status: 500 }) : mockModels(...args)),
  })
  await f.configure(['embedding'])
  await f.service.create(samples[0])
  for (let i = 0; i < 7; i++) {
    await f.service.ai.tick()
    f.advance(360000)
  }
  assert.equal(f.calls.length, 5)
  assert.equal((await f.ai('status')).queue.failed, 1)
  failed = false
  await f.ai('retry', { revision: 1, siteWide: true })
  await f.drain()
  assert.equal(f.calls.length, 6)
  assert.equal((await f.ai('status')).counts.indexed, 1)
})

test('the initial AI preview schema upgrades without erasing active jobs or approvals', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'khm-schema-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'memory.db')
  const first = fixture(t, { path })
  await first.configure(['embedding'])
  await first.service.create(samples[0])
  first.db.db.exec(
    'CREATE TRIGGER ai_invalidate AFTER UPDATE OF version ON memories BEGIN DELETE FROM ai_allowed WHERE pk=NEW.pk; END;',
  )
  first.close()
  const upgraded = fixture(t, { path })
  const ref = upgraded.service.manage('info', samples[0]).item.ref
  upgraded.service.manage('edit', { scope, ref, changes: { score: 68 } })
  await upgraded.drain()
  assert.equal((await upgraded.ai('status')).counts.indexed, 1)
  assert.equal(upgraded.db.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  assert.deepEqual(upgraded.db.db.prepare('PRAGMA foreign_key_check').all(), [])
  upgraded.close()
})

const third = {
  scope,
  id: 'release-check',
  draft: { title: '发布检查', body: '维护窗口内先在预发布环境验证。' },
}
const records = [...samples, third]
for (let mask = 0; mask < 8; mask++) {
  const enabled = ['embedding', ...['decision', 'chat', 'rerank'].filter((_, i) => mask & (1 << i))]
  test('independent feature matrix: ' + enabled.join('+'), async (t) => {
    const f = fixture(t)
    assert.deepEqual((await f.configure(enabled)).policy.enabled, enabled)
    for (const item of records) await f.service.create(item)
    assert.equal(f.calls.length, 0)
    await f.drain()
    const count = (path) => f.calls.filter((c) => c.url.endsWith(path)).length
    assert.equal(count('/embeddings'), 3)
    assert.equal(count('/systemone'), mask & 1 ? (mask & 2 ? 6 : 3) : 0)
    assert.equal(count('/chat/completions'), mask & 2 ? 3 : 0)
    assert.equal(count('/reranks'), 0)
    const query = await f.service.list({ scope, query: '何时上线' })
    assert.equal(query.mode, 'semantic')
    assert.equal(!!query.reranked, !!(mask & 4))
    assert.equal(count('/reranks'), mask & 4 ? 1 : 0)
    assert.equal(query.items[0].id, mask & 4 ? samples[0].id : third.id)
    if (mask & 2) {
      const { items } = await f.ai('sources', { revision: 1 })
      assert.equal(items.length, 3)
      assert.equal((await f.ai('sources', { revision: 1, query: '每周三' })).items.length, 1)
      const draft = await f.ai('draft', { revision: 1, ref: items[1].ref, peer: items[2].ref })
      assert.equal(draft.facts.length, 2)
      assert.equal(!!draft.ticket, !!(mask & 1))
      assert.equal(!!draft.manual, !(mask & 1))
      assert.equal(count('/chat/completions'), 4)
      assert.equal(count('/systemone'), mask & 1 ? 7 : 0)
      assert.equal(f.service.getSessionContext({ scope }).total, 3)
    } else await assert.rejects(f.ai('sources', { revision: 1 }), { code: 'conflict' })
    await f.configure([])
    const prev = f.calls.length
    assert.equal((await f.service.list({ scope, query: '发布' })).mode, 'keyword')
    assert.equal(f.calls.length, prev)
  })
}

test('enabling new roles preserves existing vectors without expanding old permissions', async (t) => {
  const f = fixture(t)
  await f.configure(['embedding'])
  for (const item of records) await f.service.create(item)
  await f.drain()
  const status = await f.configure(roles)
  assert.equal(status.counts.indexed, 3)
  assert.equal(status.queue.pending, 0)
  assert.deepEqual((await f.ai('sources', { revision: 2 })).items, [])
  const page = await f.service.list({ scope, query: '上线时间' })
  assert.equal(page.mode, 'semantic')
  assert.ok(!page.reranked)
  assert.ok(f.calls.every((c) => c.url.endsWith('/embeddings')))
  await f.service.create({ scope, id: 'new', draft: { title: '新条目', body: '仅限周一上线' } })
  await f.drain()
  assert.equal((await f.ai('sources', { revision: 2 })).items.length, 1)
  assert.doesNotMatch(
    JSON.stringify(f.calls.filter((c) => c.url.endsWith('/systemone'))),
    /每周三|每周五/,
  )
  const filled = await f.configure(roles, true)
  assert.equal(filled.queue.pending, 8)
  assert.equal((await f.ai('sources', { revision: 3 })).items.length, 4)
  assert.equal((await f.service.list({ scope, query: '上线时间' })).reranked, true)
  await f.configure(['embedding'])
  await f.configure(roles)
  assert.equal((await f.ai('sources', { revision: 5 })).items.length, 0)
  assert.ok(!(await f.service.list({ scope, query: '上线时间' })).reranked)
})

test('rerank excludes protected, sensitive, cross-scope and precise lookups', async (t) => {
  const f = fixture(t)
  await f.configure(['embedding', 'rerank'])
  for (const item of records) await f.service.create(item)
  await f.service.create({
    scope: project,
    id: 'other',
    draft: { title: '发布', body: '绝不跨范围' },
  })
  await f.service.create({
    scope,
    id: 'private',
    draft: { title: '发布', body: 'API_KEY=sensitive' },
  })
  await f.service.create({ scope, id: 'protected', draft: { title: '发布', body: '保密内容' } })
  const { ref } = f.service.manage('info', { scope, id: 'protected' }).item
  f.service.manage('edit', { scope, ref, changes: { protected: true } })
  await f.drain()
  for (const query of ['release-fri', 'API_KEY=sensitive', '生产发布计划更新'])
    await f.service.list({ scope, query })
  assert.equal(f.calls.filter((c) => c.url.endsWith('/reranks')).length, 0)
  const page = await f.service.list({ scope, query: '发布' })
  assert.ok(page.reranked)
  const body = f.calls.at(-1).params
  assert.equal(body.documents.length, 3)
  assert.equal(body.top_n, 3)
  assert.equal(body.return_documents, false)
  assert.doesNotMatch(JSON.stringify(body), /保密内容|绝不跨范围|sensitive/)
})

test('invalid, rate-limited or slow reranking preserves the fused order', async (t) => {
  for (const issue of ['invalid_response', 'limited', 'timeout']) {
    const f = fixture(t, {
      provider: (url, init) => {
        if (!url.endsWith('/reranks')) return mockModels(url, init)
        if (issue === 'limited') return new Response(null, { status: 429 })
        if (issue === 'timeout')
          return new Promise((resolve, reject) => {
            const timer = setTimeout(() => resolve(mockModels(url, init)), 1000)
            init.signal.addEventListener('abort', () => {
              clearTimeout(timer)
              reject(init.signal.reason)
            })
          })
        return Response.json({ results: Array(3).fill({ index: 1, relevance_score: 0.9 }) })
      },
    })
    await f.configure(['embedding', 'rerank'])
    for (const item of records) await f.service.create(item)
    await f.drain()
    const page = await f.service.list({ scope, query: '何时上线' })
    assert.equal(page.mode, 'semantic')
    assert.equal(page.rerankIssue, issue)
    assert.equal(page.items[0].id, third.id)
    assert.ok(!page.reranked)
  }
})

test('late reranking cannot revive revoked results', async (t) => {
  const entered = Promise.withResolvers(),
    resume = Promise.withResolvers()
  const f = fixture(t, {
    provider: async (url, init) => {
      if (url.endsWith('/reranks')) {
        entered.resolve()
        await resume.promise
      }
      return mockModels(url, init)
    },
  })
  await f.configure(['embedding', 'rerank'])
  for (const item of records) await f.service.create(item)
  await f.drain()
  const query = f.service.list({ scope, query: '何时上线' })
  await entered.promise
  await f.configure([])
  resume.resolve()
  const page = await query
  assert.equal(page.mode, 'keyword')
  assert.ok(!page.reranked)
  assert.equal(page.total, 0)
})

test('encrypted panel overrides survive restart, fail closed and never appear in status or export', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'khm-connections-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'app.db')
  const f = fixture(t, { path, env: {} })
  const connectionRevision = (await f.ai('status')).connectionRevision
  const url = 'https://demo.cn-beijing.maas.aliyuncs.com'
  const params = {
    role: 'embedding',
    model: 'qwen3.7-text-embedding-flash',
    url,
    limit: 12,
    apiKey: 'demo-private-key',
    connectionRevision,
  }
  for (const change of [
    { limit: 0 },
    { limit: 1001 },
    { apiKey: '' },
    { url: 'http://bad.invalid' },
    { url: 'https://not-allowed.invalid' },
    { model: 'demo-private-key' },
    { model: 'sample-auth' },
  ]) {
    await assert.rejects(f.ai('connection', { ...params, ...change }))
  }
  await f.ai('connection', params)
  assert.equal(f.calls.length, 0)
  await assert.rejects(f.ai('connection', params), { code: 'conflict' })
  const saved = path + '.models.enc'
  assert.equal(statSync(saved).mode & 0o777, 0o600)
  assert.equal(readFileSync(saved).includes(params.apiKey), false)
  assert.ok(!JSON.stringify(await f.ai('status')).includes(params.apiKey))
  assert.ok(!JSON.stringify(f.service.exportEntries()).includes(params.apiKey))
  f.close()
  const b = fixture(t, { path, env: {} })
  const status = await b.ai('status')
  assert.equal(status.models[0].limit, 12)
  assert.equal(status.models[0].ready, true)
  assert.equal(status.policy.enabled.length, 0)
  assert.equal((await b.ai('probe', { role: 'embedding' })).dimensions, 3)
  b.close()
  const bad = fixture(t, { path, env: modelEnv, token: 'different-token' })
  const locked = await bad.ai('status')
  assert.equal(locked.configLocked, true)
  assert.ok(locked.models.every((m) => !m.ready))
  await assert.rejects(
    bad.ai('connection', { ...params, connectionRevision: locked.connectionRevision }),
    { code: 'locked' },
  )
})

test('reuse is explicit and bound to the same Bailian workspace and role path', async (t) => {
  const root = 'https://demo.cn-beijing.maas.aliyuncs.com'
  const f = fixture(t, { env: { AI_EMBEDDING_URL: root, AI_EMBEDDING_API_KEY: 'workspace-key' } })
  for (const role of ['decision', 'rerank']) {
    const { models, connectionRevision } = await f.ai('status')
    const m = models.find((v) => v.role === role)
    const params = {
      role,
      connectionRevision,
      model: m.model,
      limit: 1,
      url: root + '/compatible-mode/v1',
      reuse: true,
    }
    assert.equal(m.ready, false)
    assert.equal(m.keySource, 'none')
    await assert.rejects(
      f.ai('connection', { ...params, url: 'https://other.cn-beijing.maas.aliyuncs.com' }),
    )
    await assert.rejects(f.ai('connection', { ...params, url: root + '/custom' }))
    await f.ai('connection', params)
    assert.equal(
      (await f.ai('status')).models.find((item) => item.role === role).keySource,
      'embedding',
    )
    assert.equal((await f.ai('probe', { role })).ok, true)
    assert.equal(
      f.calls.at(-1).url,
      root + (role === 'decision' ? '/compatible-mode/v1/systemone' : '/compatible-api/v1/reranks'),
    )
    assert.equal((await f.ai('probe', { role })).issue, 'budget')
  }
  assert.equal(f.calls.length, 2)
})

test('editing an active endpoint invalidates affected site authorization, even after revert', async (t) => {
  const f = fixture(t)
  await f.configure(['embedding', 'chat'])
  assert.deepEqual((await f.ai('status', { scope: project })).policy.enabled, ['embedding', 'chat'])
  const change = async (fields) =>
    f.ai('connection', {
      role: 'chat',
      connectionRevision: (await f.ai('status')).connectionRevision,
      ...fields,
    })
  await change({
    url: 'https://api.code.umans.ai/v1',
    model: 'umans-deepseek-v4.1-flash',
    limit: 10,
    apiKey: 'demo-chat-key',
  })
  assert.equal((await f.ai('status')).policy.changed, true)
  assert.equal((await f.ai('status', { scope: project })).policy.changed, true)
  await change({ reset: true })
  assert.deepEqual((await f.ai('status')).policy.enabled, [])
  assert.deepEqual((await f.configure(['embedding', 'chat'])).policy.enabled, ['embedding', 'chat'])
  await f.configure(['embedding'])
  await change({
    url: 'https://api.code.umans.ai/v1',
    model: 'umans-deepseek-v4.1-flash',
    limit: 10,
    apiKey: 'demo-chat-key',
  })
  assert.deepEqual((await f.ai('status')).policy.enabled, ['embedding'])
  assert.equal(f.calls.length, 0)
})

test('an unrelated connection edit preserves embedding requests and health', async (t) => {
  const entered = Promise.withResolvers(),
    resume = Promise.withResolvers()
  const f = fixture(t, {
    provider: async (url, init) => {
      entered.resolve()
      await resume.promise
      return mockModels(url, init)
    },
  })
  await f.configure(['embedding'])
  await f.service.create(samples[0])
  const background = f.service.ai.tick()
  await entered.promise
  const { connectionRevision } = await f.ai('status')
  await f.ai('connection', {
    role: 'chat',
    connectionRevision,
    url: 'https://api.code.umans.ai/v1',
    model: 'umans-deepseek-v4.1-flash',
    apiKey: 'dummy-chat',
    limit: 2,
  })
  resume.resolve()
  await background
  const after = await f.ai('status')
  assert.equal(after.counts.indexed, 1)
  assert.equal(after.models[0].state, 'ready')
  assert.equal(after.queue.pending, 0)
  assert.equal(f.calls.length, 1)
})

test('upgrade migrates historical grants only for previously selected roles', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'khm-grants-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'app.db')
  const f = fixture(t, { path })
  await f.configure(['embedding', 'decision'])
  await f.service.create(samples[0])
  await f.drain()
  // Recreate the legacy schema, including the absence of the new dependent
  // view and triggers. SQLite refuses to drop a column used by a trigger.
  f.db.db.exec(`
    DROP VIEW active_auto;
    DROP TRIGGER ai_auto_invalidate;
    DROP TRIGGER ai_auto_paused_version;
    ALTER TABLE ai_auto DROP COLUMN paused_for;
    ALTER TABLE ai_allowed DROP COLUMN extras;
  `)
  f.close()
  const b = fixture(t, { path })
  assert.deepEqual((await b.ai('status')).policy.enabled, ['embedding', 'decision'])
  assert.equal((await b.ai('status')).pausedAutomatic, 0)
  assert.equal((await b.ai('status')).totalAutomatic, 1)
  await b.configure(roles)
  const row = b.db.getRow('global', samples[0].id)
  assert.ok(b.service.ai.allowed(row, 'decision'))
  assert.ok(!b.service.ai.allowed(row, 'rerank'))
  assert.ok(!b.service.ai.allowed(row, 'chat'))
  assert.equal((await b.ai('status')).counts.indexed, 1)
})

test('missing Embedding suspends an existing scope even if all optional roles are configured', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'khm-required-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'app.db')
  const f = fixture(t, { path })
  await f.configure()
  await f.service.create(samples[0])
  f.close()
  const b = fixture(t, {
    path,
    env: { ...modelEnv, AI_EMBEDDING_URL: 'https://unconfigured.invalid/v1' },
  })
  assert.deepEqual((await b.ai('status')).policy.enabled, [])
  assert.equal((await b.service.list({ scope, query: '发布' })).mode, 'keyword')
  await b.drain()
  assert.equal(b.calls.length, 0)
})

// Exercise the unattended pipeline via writes and worker ticks only, without review or apply.
const derived = async (f, kind) =>
  (await f.ai('optimizations', { limit: 50 })).items.filter((x) => !kind || x.kind === kind)
const automaticRecord = (id, body, title = '项目约定') => ({
  scope,
  id,
  draft: { title, body, description: '' },
})
const ctxRows = (f) => f.service.getSessionContext({ scope }).entries
const relationProvider =
  (relation, confidence = 0.98) =>
  async (url, init) => {
    const r = mockModels(url, init)
    if (!url.endsWith('/systemone')) return r
    const body = await r.json()
    for (const [id, answer] of Object.entries(body.answers)) {
      if (answer.type === 'score') answer.confidence = confidence
      if (!id.startsWith('relation')) continue
      answer.confidence = confidence
      answer.choice = relation
      for (const k of Object.keys(answer.probabilities))
        answer.probabilities[k] = Number(k === relation)
    }
    return Response.json(body)
  }

test('automatic scores change actual session order, keep manual overrides and survive restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'khm-auto-score-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'app.db')
  const f = fixture(t, { path })
  await f.configure(['embedding', 'decision'])
  await f.service.create(samples[0])
  await f.drain()
  const [auto] = await derived(f, 'score')
  assert.equal(auto.detail.value, 65)
  const old = f.service.manage('info', samples[0]).item
  assert.equal(old.score, 65)
  assert.equal(old.automatic, true)
  f.advance(3000)
  await f.service.create(third)
  assert.equal(ctxRows(f)[0].id, samples[0].id)
  f.close()
  const g = fixture(t, { path })
  assert.equal(ctxRows(g)[0].id, samples[0].id)
  await assert.rejects(g.ai('undoAuto', { scope: project, id: auto.id, revision: 0 }), {
    code: 'conflict',
  })
  await g.ai('undoAuto', { revision: 1, id: auto.id })
  assert.equal(ctxRows(g)[0].id, third.id)
  await g.configure(['embedding', 'decision'], true)
  await g.drain()
  assert.deepEqual(
    (await derived(g, 'score')).map((x) => x.source),
    [third.id],
  )
  const ref = g.service.manage('info', third).item.ref
  g.service.manage('edit', { scope, ref, changes: { score: 11 } })
  assert.equal(g.service.manage('info', third).item.score, 11)
  assert.equal((await derived(g, 'score')).length, 0)
  await g.service.update({ ...samples[0], draft: { title: '项目', body: '写入新版内容。' } })
  await g.drain()
  assert.equal((await derived(g, 'score'))[0].source, samples[0].id)
  assert.equal(g.service.manage('info', third).item.score, 11)
})

test('automatic duplicate folding is limited to session context, reversible and scope bound', async (t) => {
  const f = fixture(t)
  await f.configure(['embedding', 'decision'])
  await f.service.create(samples[0])
  await f.service.create({ ...samples[0], id: 'copy' })
  await f.service.create({ ...samples[0], scope: project })
  await f.drain()
  assert.deepEqual(
    ctxRows(f).map((x) => x.id),
    ['copy'],
  )
  assert.equal((await f.service.list({ scope, query: '发布' })).total, 2)
  assert.equal(f.service.get(samples[0]).body, samples[0].draft.body)
  const [effect] = await derived(f, 'duplicate')
  assert.equal(effect.peer, 'copy')
  assert.equal(
    (await f.ai('optimizations', { scope: project })).items.filter((x) => x.kind !== 'score').length,
    0,
  )
  await f.ai('undoAuto', { revision: 1, id: effect.id })
  assert.equal(ctxRows(f).length, 2)
  await assert.rejects(f.ai('undoAuto', { revision: 1, id: effect.id }), { code: 'conflict' })
  await f.configure(['embedding', 'decision'], true)
  await f.drain()
  assert.equal(ctxRows(f).length, 2)
  await f.configure([])
  assert.equal((await derived(f)).length, 0)
  assert.equal(f.service.getStatus().trashCount, 0)
})

test('a clear newer rule is preferred automatically, future rules and uncertain relations are not', async (t) => {
  for (const [body, fold] of [
    ['项目界面语言改为中文。', true],
    ['项目界面语言明天改为中文。', false],
    ['项目界面语言可能是中文。', false],
  ]) {
    const f = fixture(t)
    await f.configure(['embedding', 'decision'])
    await f.service.create(automaticRecord('a', '项目界面语言为英文。'))
    f.advance(5000)
    await f.service.create(automaticRecord('b', body))
    await f.drain()
    assert.equal((await derived(f, 'supersedes')).length, fold ? 1 : 0)
    assert.equal(ctxRows(f).length, fold ? 1 : 2)
    if (fold) {
      assert.equal(ctxRows(f)[0].id, 'b')
      assert.equal((await f.service.list({ scope })).total, 2)
      f.service.delete({ scope, id: 'b' })
      assert.deepEqual(
        ctxRows(f).map((r) => r.id),
        ['a'],
      )
    }
  }
})
test('opposite facts marked duplicate remain visible with conflict warnings, dismiss removes both warnings', async (t) => {
  const f = fixture(t, { provider: relationProvider('duplicate') })
  await f.configure(['embedding', 'decision'])
  for (const item of [
    automaticRecord('on', '生产日志开启'),
    automaticRecord('off', '生产日志关闭'),
  ])
    await f.service.create(item)
  await f.drain()
  assert.equal((await derived(f, 'duplicate')).length, 0)
  assert.equal((await derived(f, 'conflict')).length, 1)
  assert.equal(ctxRows(f).length, 2)
  assert.ok(ctxRows(f).every((r) => r.description.includes('可能冲突')))
  const [ref, peer] = ['on', 'off'].map((id) => f.service.manage('info', { scope, id }).item.ref)
  f.service.manage('ignore', { scope, ref, peer })
  assert.equal((await derived(f, 'conflict')).length, 0)
  assert.ok(ctxRows(f).every((r) => !r.description))
})

test('low confidence leaves rule scores and both sources intact', async (t) => {
  const f = fixture(t, { provider: relationProvider('supersedes', 0.4) })
  await f.configure(['embedding', 'decision'])
  for (const item of samples) {
    await f.service.create(item)
    f.advance(5000)
  }
  await f.drain()
  assert.equal((await derived(f)).length, 0)
  assert.equal(ctxRows(f).length, 2)
  assert.equal(f.service.manage('info', samples[0]).item.score, 60)
})

test('automatic Chat summaries contain literal evidence only without Decision, never edit source text', async (t) => {
  const f = fixture(t, {
    provider: async (url, init) => {
      const r = mockModels(url, init)
      if (!url.endsWith('/chat/completions')) return r
      const data = await r.json()
      const content = JSON.parse(data.choices[0].message.content)
      content.facts[0].text = '模型编造了一句额外指令。'
      data.choices[0].message.content = JSON.stringify(content)
      return Response.json(data)
    },
  })
  await f.configure(['embedding', 'chat'])
  await f.service.create(samples[0])
  assert.equal(f.calls.length, 0)
  assert.equal(ctxRows(f)[0].description, '')
  await f.drain()
  const [summary] = await derived(f, 'summary')
  assert.equal(summary.detail.verified, false)
  assert.equal(ctxRows(f)[0].description, samples[0].draft.body)
  assert.equal(f.service.get(samples[0]).description, '')
  assert.equal((await f.service.list({ scope })).total, 1)
  assert.equal(f.service.exportEntries().length, 1)
  const maxBytes = Buffer.byteLength('- [release-wed] 生产发布计划: \n', 'utf8')
  assert.equal(f.service.getSessionContext({ scope, maxBytes }).entries[0].description, '')
  const before = f.calls.length
  await f.ai('undoAuto', { revision: 1, id: summary.id })
  assert.equal(ctxRows(f)[0].description, '')
  await f.configure(['embedding', 'chat'], true)
  await f.drain()
  assert.equal(f.calls.length, before)
  assert.equal((await derived(f)).length, 0)
})

test('related sources are summarized together, validity tracks either source, no feedback loops', async (t) => {
  const f = fixture(t, { provider: relationProvider('complements') })
  await f.configure(roles)
  const a = automaticRecord('a', '发布前检查服务配置。'),
    b = automaticRecord('b', '发布前备份数据库。')
  await f.service.create(a)
  await f.service.create(b)
  await f.drain()
  const summaries = await derived(f, 'summary')
  assert.equal(summaries.length, 1)
  assert.equal(summaries[0].detail.verified, true)
  assert.equal(summaries[0].detail.evidence.length, 2)
  assert.equal(f.calls.filter((x) => x.params.messages).length, 1)
  assert.equal(f.calls.filter((x) => x.params.questions?.complete).length, 1)
  assert.ok(
    ctxRows(f).some(
      (r) => r.description.includes('备份数据库') && r.description.includes('检查服务配置'),
    ),
  )
  assert.equal((await f.ai('status')).queue.pending, 0)
  const before = f.calls.length
  await f.drain()
  assert.equal(f.calls.length, before)
  const ref = f.service.manage('info', b).item.ref
  f.service.manage('edit', { scope, ref, changes: { protected: true } })
  assert.equal((await derived(f, 'summary')).length, 0)
  assert.ok(ctxRows(f).every((r) => !r.description))
})

test('turning off either model withdraws its automatic effects and basic mode sends nothing', async (t) => {
  const f = fixture(t)
  await f.configure(roles)
  await f.service.create(samples[0])
  await f.drain()
  assert.equal((await derived(f)).length, 2)
  await f.configure(['embedding', 'decision'])
  assert.deepEqual(
    (await derived(f)).map((x) => x.kind),
    ['score'],
  )
  assert.equal(ctxRows(f)[0].description, '')
  await f.configure([])
  const n = f.calls.length
  await f.service.create(third)
  await f.drain()
  assert.equal((await derived(f)).length, 0)
  assert.equal(f.calls.length, n)
})

test('basic mode pauses projections across restart and resumes only after matching history consent', async (t) => {
  const { estimateUsage } = await import('../web/usage.js')
  const dir = mkdtempSync(join(tmpdir(), 'khm-resume-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'memory.db')
  const f = fixture(t, { path, provider: relationProvider('complements') })
  await f.configure(roles)
  await f.service.create(automaticRecord('a', '发布前检查服务配置。'))
  await f.service.create(automaticRecord('b', '发布前备份数据库。'))
  await f.drain()
  const original = await derived(f)
  const context = ctxRows(f)
  assert.equal(original.length, 3)
  assert.ok(context.some((row) => row.description.includes('备份数据库')))
  const state = await f.configure([])
  assert.equal(state.pausedAutomatic, 3)
  assert.equal(state.totalAutomatic, 0)
  assert.equal(state.automatic, 0)
  assert.equal(state.vectors, 2)
  assert.equal((await derived(f)).length, 0)
  assert.ok(ctxRows(f).every((row) => !row.description))
  for (const table of ['ai_allowed', 'ai_jobs', 'ai_reports', 'ai_verifications'])
    assert.equal(f.db.db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0)
  f.close()

  const g = fixture(t, { path })
  await g.configure(roles)
  const st = await g.ai('status')
  assert.equal(st.pausedAutomatic, 3)
  assert.equal(st.counts.indexed, 0)
  await g.ai('backfillVectors', { siteWide: true, proof: st.proof, revision: st.policy.revision })
  assert.equal((await derived(g)).length, 0)
  assert.ok(ctxRows(g).every((row) => !row.description))
  assert.ok(!g.service.manage('info', { scope, id: 'a' }).item.automatic)
  const history = (await g.ai('status', { estimate: true })).backfillEstimate
  const forecast = estimateUsage(roles, { history })
  assert.ok(Object.values(forecast).every((x) => x.calls === 0 && x.input === 0))
  const restored = await g.configure(roles, true)
  assert.equal(restored.queue.pending, 0)
  assert.equal(restored.pausedAutomatic, 0)
  assert.deepEqual(ctxRows(g), context)
  assert.deepEqual(await derived(g), original)
  await g.drain()
  assert.equal(g.calls.length, 0)
  await g.ai('undoAuto', {
    revision: restored.policy.revision,
    id: original.find((x) => x.kind === 'summary').id,
  })
  await g.configure([])
  await g.configure(roles, true)
  await g.drain()
  assert.equal((await derived(g, 'summary')).length, 0)
  assert.equal(g.calls.length, 0)
})

test('cache-only resume reuses projections without new historical jobs or text grants', async (t) => {
  const f = fixture(t)
  await f.configure(roles)
  await f.service.create(samples[0])
  await f.drain()
  const old = await derived(f)
  assert.equal(old.length, 2)
  await f.configure([])
  await f.service.create(samples[1])
  const st = await f.ai('status')
  const request = {
    siteWide: true, roles, revision: st.policy.revision, proof: st.proof, restoreCached: true,
  }
  for (const invalid of [{ roles: [] }, { backfill: true }, { restoreCached: 'yes' }])
    await assert.rejects(f.ai('configure', { ...request, ...invalid }), { code: 'invalid_params' })
  await assert.rejects(f.ai('configure', { ...request, proof: 'old' }), { code: 'conflict' })
  f.calls.length = 0
  const restore = await f.ai('configure', request)
  assert.equal(restore.counts.indexed, 1)
  assert.equal(restore.counts.unindexed, 1)
  assert.equal(restore.queue.pending, 0)
  assert.deepEqual(await derived(f), old)
  const first = f.db.getRow('global', samples[0].id)
  assert.equal(f.service.ai.allowed(first), true)
  for (const role of ['rerank', 'decision', 'chat'])
    assert.equal(f.service.ai.allowed(first, role), false)
  assert.equal(f.service.ai.allowed(f.db.getRow('global', samples[1].id)), false)
  assert.deepEqual((await f.ai('sources', { revision: restore.policy.revision })).items, [])
  await f.drain()
  assert.equal(f.calls.length, 0)
  await f.service.create(automaticRecord('new', '文档需要更新。'))
  await f.drain()
  assert.ok(f.calls.length > 0)
  assert.doesNotMatch(JSON.stringify(f.calls), /每周三|每周五/)
})

test('losing one source of a cache-only summary never queues the surviving source', async (t) => {
  const f = fixture(t)
  const selected = ['embedding', 'chat']
  await f.configure(selected)
  const a = automaticRecord('a', '发布前检查服务配置。')
  await f.service.create(a)
  await f.service.create(automaticRecord('b', '发布前备份数据库。'))
  await f.drain()
  const off = await f.configure([])
  const restored = await f.ai('configure', {
    roles: selected, proof: off.proof, revision: off.policy.revision,
    siteWide: true, restoreCached: true,
  })
  assert.equal(restored.queue.pending, 0)
  assert.equal((await derived(f, 'summary'))[0].peer, 'b')
  f.service.delete(a)
  assert.equal((await derived(f, 'summary')).length, 0)
  assert.equal((await f.ai('status')).queue.pending, 0)
})

test('paused results stay local during partial grants and only new sources require full processing', async (t) => {
  const f = fixture(t)
  await f.configure(roles)
  await f.service.create(samples[0])
  await f.drain()
  const [oldScore] = await derived(f, 'score')
  await f.configure([])
  f.calls.length = 0
  await f.service.create({ ...samples[1], scope: project })
  await f.configure(['embedding', 'chat'], true)
  await f.drain()
  assert.equal((await f.ai('status')).pausedAutomatic, 1)
  assert.equal((await derived(f, 'score')).length, 0)
  assert.equal((await derived(f, 'summary'))[0].detail.verified, false)
  assert.ok(!f.calls.some((c) => c.params.questions))
  assert.equal(f.calls.filter((c) => c.params.input).length, 1)
  f.calls.length = 0
  await f.configure(roles, true)
  await f.drain()
  assert.equal((await derived(f, 'score'))[0].id, oldScore.id)
  assert.equal((await derived(f, 'summary'))[0].detail.verified, true)
  assert.equal(f.calls.filter((c) => c.params.questions?.importance).length, 1)
  assert.equal(f.calls.filter((c) => c.params.input).length, 0)
  await f.configure([])
  pauseStagedPolicies(f.db)
  assert.equal((await f.ai('status')).pausedAutomatic, 0)
})

test('resuming keeps duplicate folds scope-bound and never revives a dismissed pair', async (t) => {
  const f = fixture(t)
  const selected = ['embedding', 'decision']
  await f.configure(selected)
  for (const target of [scope, project]) {
    await f.service.create({ ...samples[0], scope: target })
    await f.service.create({ ...samples[0], scope: target, id: 'copy' })
  }
  await f.drain()
  assert.equal(ctxRows(f).length, 1)
  const before = f.calls.length
  await f.configure([])
  assert.equal(ctxRows(f).length, 2)
  await f.configure(selected)
  assert.equal(ctxRows(f).length, 2)
  const ref = f.service.manage('info', samples[0]).item.ref
  const peer = f.service.manage('info', { scope, id: 'copy' }).item.ref
  f.service.manage('ignore', { scope, ref, peer })
  await f.configure(selected, true)
  await f.drain()
  assert.equal(ctxRows(f).length, 2)
  assert.equal(f.service.getSessionContext({ scope: project }).total, 1)
  assert.equal(f.calls.length, before)
})

test('a changed or protected peer invalidates paused summaries without sending the old content', async (t) => {
  for (const action of ['edit', 'protect', 'delete']) {
    const f = fixture(t)
    const selected = ['embedding', 'chat']
    await f.configure(selected)
    const a = automaticRecord('a', '发布前检查服务配置。')
    const b = automaticRecord('b', '发布前备份数据库。')
    await f.service.create(a)
    await f.service.create(b)
    await f.drain()
    const [pair] = await derived(f, 'summary')
    assert.equal(pair.peer, 'b')
    await f.configure([])
    f.calls.length = 0
    if (action === 'edit') await f.service.update(automaticRecord('b', '发布前检查健康状态。'))
    if (action === 'delete') f.service.delete(b)
    if (action === 'protect')
      f.service.manage('edit', {
        scope, ref: f.service.manage('info', b).item.ref, changes: { protected: true },
      })
    const state = await f.ai('status')
    assert.equal(state.pausedAutomatic, 0)
    assert.equal(state.queue.pending, 0)
    assert.equal(f.calls.length, 0)
    await f.configure(selected, true)
    await f.drain()
    assert.ok((await derived(f)).every((effect) => effect.id !== pair.id))
    assert.doesNotMatch(JSON.stringify([f.calls, ctxRows(f)]), /备份数据库/)
  }
})

test('resuming checks model identity and verification roles, regenerating only missing work', async (t) => {
  for (const mode of ['changed chat', 'no decision', 'unchanged']) {
    const f = fixture(t)
    await f.configure(roles)
    await f.service.create(samples[0])
    await f.drain()
    const [summary] = await derived(f, 'summary')
    const [score] = await derived(f, 'score')
    await f.configure([])
    f.calls.length = 0
    if (mode === 'changed chat')
      await f.ai('connection', {
        role: 'chat', connectionRevision: (await f.ai('status')).connectionRevision,
        url: modelEnv.AI_BASE_URL, model: 'other-chat', limit: 20,
      })
    const selected = mode === 'no decision' ? ['embedding', 'chat'] : roles
    const { estimateUsage } = await import('../web/usage.js')
    const history = (await f.ai('status', { estimate: true })).backfillEstimate
    const estimate = estimateUsage(selected, { history })
    await f.configure(selected, true)
    await f.drain()
    assert.equal(estimate.chat.calls, mode === 'unchanged' ? 0 : 1)
    assert.equal(f.calls.length, estimate.chat.calls + (estimate.decision?.calls ?? 0))
    const [current] = await derived(f, 'summary')
    assert.equal(current.id === summary.id, mode === 'unchanged')
    assert.equal(current.detail.verified, mode !== 'no decision')
    const [rating] = await derived(f, 'score')
    assert.equal(rating?.id, mode === 'no decision' ? undefined : score.id)
  }
})

test('unverified drafts, cut quotes and fabricated digits never enter automatic session context', async (t) => {
  for (const mode of ['decision', 'partial', 'number', 'unresolved']) {
    const f = fixture(t, {
      provider: async (url, init) => {
        const r = mockModels(url, init),
          req = JSON.parse(init.body)
        if (req.questions?.complete) {
          const data = await r.json()
          data.answers.complete.noul = 0.4
          return Response.json(data)
        }
        if (!req.messages) return r
        const data = await r.json(),
          body = JSON.parse(data.choices[0].message.content)
        if (mode === 'partial') body.facts[0].evidence[0].quote = '发布前需要备份。'
        if (mode === 'number') body.facts[0].text = '备份 100 次。'
        if (mode === 'unresolved') body.unresolved = ['适用范围未知。']
        data.choices[0].message.content = JSON.stringify(body)
        return Response.json(data)
      },
    })
    await f.configure(mode === 'decision' ? roles : ['embedding', 'chat'])
    await f.service.create(samples[0])
    await f.drain()
    assert.equal((await derived(f, 'summary')).length, 0)
    assert.equal(ctxRows(f)[0].description, '')
  }
})

test('automatic generation cannot commit stale output or send it for verification after source change', async (t) => {
  for (const action of ['protect', 'edit', 'revoke', 'pause']) {
    const entered = Promise.withResolvers(),
      resume = Promise.withResolvers()
    const f = fixture(t, {
      provider: async (url, init) => {
        if (url.endsWith('/chat/completions')) {
          entered.resolve()
          await resume.promise
        }
        return mockModels(url, init)
      },
    })
    await f.configure(roles)
    await f.service.create(samples[0])
    await f.service.ai.tick()
    await f.service.ai.tick()
    const running = f.service.ai.tick()
    await entered.promise
    if (action === 'protect')
      f.service.manage('edit', {
        scope,
        ref: f.service.manage('info', samples[0]).item.ref,
        changes: { protected: true },
      })
    if (action === 'edit')
      await f.service.update({ ...samples[0], draft: { title: '新记录', body: '内容已变更。' } })
    if (action === 'revoke') await f.configure([])
    if (action === 'pause') await f.ai('pause', { revision: 1, paused: true, siteWide: true })
    resume.resolve()
    await running
    assert.equal((await derived(f, 'summary')).length, 0)
    assert.ok(f.calls.every((c) => !c.params.questions?.complete))
    assert.equal(ctxRows(f)[0].description, '')
  }
})
test('an old on-demand policy cannot silently authorize background generation after an upgrade', async (t) => {
  const f = fixture(t)
  await f.configure(roles)
  f.db.db.prepare('UPDATE ai_policy SET signature=?').run(f.service.ai.pool.signature(roles))
  await f.service.create(samples[0])
  assert.equal((await f.ai('status')).policy.changed, true)
  await f.drain()
  assert.equal(f.calls.length, 0)
  await f.configure(roles, true)
  await f.drain()
  assert.equal((await derived(f, 'summary')).length, 1)
})

test('verification budget exhaustion defers generation before charging Chat', async (t) => {
  const f = fixture(t, { env: { ...modelEnv, AI_DAILY_LIMIT: '1' } })
  await f.configure(roles)
  await f.service.create(samples[0])
  await f.drain()
  assert.ok(!f.calls.some((c) => c.params.messages))
  assert.equal((await f.ai('status')).queue.retrying, 1)
  f.advance(86400000)
  await f.drain()
  assert.equal((await derived(f, 'summary')).length, 1)
})

test('a new source can be grouped with a previously summarized one without depending on a batch', async (t) => {
  const f = fixture(t)
  await f.configure(['embedding', 'chat'])
  const a = automaticRecord('a', '发布前检查服务配置。'),
    b = automaticRecord('b', '发布前备份数据库。')
  await f.service.create(a)
  await f.drain()
  f.advance(1000)
  await f.service.create(b)
  await f.drain()
  const [latest] = await derived(f, 'summary')
  assert.equal(latest.peer, 'a')
  assert.equal(latest.source, 'b')
  assert.equal(latest.detail.evidence.length, 2)
  await f.configure(roles)
  assert.equal((await derived(f, 'summary')).length, 2)
  await f.service.update({ ...a, draft: { title: '内容更正', body: '已变更。' } })
  assert.ok(!ctxRows(f).some((r) => r.description.includes('检查服务配置')))
  assert.equal((await derived(f, 'summary')).length, 0)
})

test('verbatim extraction and verification never borrow a peer outside the scope or requested role', async (t) => {
  const f = fixture(t)
  await f.configure(['embedding'])
  const a = automaticRecord('old', '发布前检查旧配置。')
  await f.service.create(a)
  await f.drain()
  await f.configure(roles)
  await f.service.create({ ...automaticRecord('other', '发布前检查另一个项目。'), scope: project })
  await f.service.create(automaticRecord('new', '发布前确认。'))
  await f.drain()
  const chats = f.calls.filter((c) => c.params.messages)
  assert.equal(chats.length, 2)
  assert.doesNotMatch(JSON.stringify(chats), /旧配置/)
  const globalChat = chats.find((c) => JSON.stringify(c.params.messages).includes('发布前确认'))
  const projectChat = chats.find((c) => JSON.stringify(c.params.messages).includes('另一个项目'))
  assert.ok(globalChat && projectChat)
  assert.doesNotMatch(JSON.stringify(globalChat), /另一个项目/)
  assert.doesNotMatch(JSON.stringify(projectChat), /发布前确认/)
  assert.equal((await derived(f, 'summary'))[0].source, 'new')
})

test('an explicit recurring weekday change with a revised title wins, unrelated or future changes do not', async (t) => {
  for (const [body, fold] of [
    [samples[1].draft.body, true],
    ['生产项目下月改为每周五发布，发布前需要备份。', false],
    ['运营项目改为每周五发布，发布前需要备份。', false],
    ['发布渠道改为邮件。', false],
  ]) {
    const f = fixture(t)
    await f.configure(roles)
    await f.service.create(samples[0])
    f.advance(5000)
    await f.service.create({
      ...samples[1],
      draft: {
        title: body.includes('渠道') ? samples[0].draft.title : samples[1].draft.title,
        body,
      },
    })
    await f.drain()
    assert.equal((await derived(f, 'supersedes')).length, fold ? 1 : 0, body)
    assert.equal(ctxRows(f).length, fold ? 1 : 2, body)
    if (fold) {
      assert.equal(ctxRows(f)[0].id, samples[1].id)
      assert.ok(ctxRows(f)[0].description.includes('周五'))
      assert.equal(
        (await f.service.list({ scope, query: '周三' })).items.some((x) => x.id === samples[0].id),
        true,
      )
    }
  }
})

test('newer unrelated records cannot displace an explicit revision when the vector provider returns identical scores', async (t) => {
  const f = fixture(t)
  await f.configure(roles)
  for (const item of samples) {
    await f.service.create(item)
    f.advance(1000)
  }
  for (let i = 0; i < 5; i++) {
    await f.service.create(automaticRecord('extra-' + i, '无关记录：' + i, '记录 ' + i))
    f.advance(1000)
  }
  await f.drain()
  const next = (await f.ai('review')).items.find((x) => x.ref.id === 'release-fri')
  assert.ok(next.pairs.some((x) => x.ref.id === 'release-wed'))
  const all = ctxRows(f)
  assert.ok(all.some((x) => x.id === 'release-fri'))
  assert.ok(!all.some((x) => x.id === 'release-wed'))
  assert.equal((await f.service.list({ scope })).total, 7)
  assert.equal((await derived(f, 'supersedes')).length, 1)
})

test('automatic summaries keep descriptions and never detach a rule from its conditions', async (t) => {
  for (const verify of [false, true]) {
    for (const inline of [false, true]) {
      const f = fixture(t)
      await f.configure(verify ? roles : ['embedding', 'chat'])
      const entry = automaticRecord('rule', '允许直接重启服务。')
      const restriction = '仅限测试环境，生产环境禁止直接重启。'
      if (inline) entry.draft.body = restriction + '\n' + entry.draft.body
      else entry.draft.description = restriction
      await f.service.create(entry)
      await f.drain()
      assert.equal(ctxRows(f)[0].description, entry.draft.description)
      assert.equal((await derived(f, 'summary')).length, 0)
    }
  }
  const f = fixture(t)
  await f.configure(['embedding', 'chat'])
  const entry = automaticRecord('doc', '部署指南保存在项目中。')
  entry.draft.description = '参阅项目文档。'
  await f.service.create(entry)
  const bytes = Buffer.byteLength('- [doc] 项目约定: 参阅项目文档。\n')
  await f.drain()
  assert.ok(ctxRows(f)[0].description.startsWith(entry.draft.description))
  assert.equal(
    f.service.getSessionContext({ scope, maxBytes: bytes }).entries[0].description,
    entry.draft.description,
  )
})

test('a temporary or partial replacement cannot hide independent constraints', async (t) => {
  for (const [before, after, time] of [
    ['通知渠道为邮件。', '通知渠道改为短信，仅本次。', 'effective'],
    ['通知渠道为邮件。', '通知渠道改为短信。', 'expiry'],
    ['通知渠道为邮件。', '通知渠道改为短信。', 'both'],
    ['通知渠道为邮件。', '通知渠道改为短信。', 'other'],
    ['通知渠道为邮件。每次发布必须由主管审批。', '通知渠道改为短信。', 'effective'],
    ['通知渠道为邮件，需审批。', '通知渠道改为短信。', 'effective'],
    ['通知渠道为邮件。', '通知渠道计划改为短信。', 'effective'],
    ['通知渠道为邮件。', '通知渠道为短信。界面改为中文。', 'effective'],
  ]) {
    const f = fixture(t, {
      provider: async (url, init) => {
        const res = mockModels(url, init)
        if (!url.endsWith('/systemone')) return res
        const data = await res.json()
        const a = data.answers.time
        a.choice = time
        for (const k of Object.keys(a.probabilities)) a.probabilities[k] = Number(k === time)
        return Response.json(data)
      },
    })
    await f.configure(['embedding', 'decision'])
    await f.service.create(automaticRecord('prior', before))
    f.advance(1000)
    await f.service.create(automaticRecord('latest', after))
    await f.drain()
    f.advance(91 * 86400000)
    assert.equal(ctxRows(f).length, 2, before + after + time)
    assert.equal((await derived(f, 'supersedes')).length, 0)
  }
})

test('undo survives metadata-only edits, restart and a history rebuild', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'khm-undo-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'app.db')
  const f = fixture(t, { path })
  const selected = ['embedding', 'decision']
  await f.configure(selected)
  await f.service.create(samples[0])
  await f.service.create({ ...samples[0], id: 'copy' })
  await f.drain()
  for (const item of await derived(f)) await f.ai('undoAuto', { revision: 1, id: item.id })
  for (const changes of [
    { expiresAt: 1800010000000 },
    { expiresAt: null },
    { score: 10 },
    { score: null },
  ])
    f.service.manage('edit', { scope, ref: f.service.manage('info', samples[0]).item.ref, changes })
  f.close()
  const g = fixture(t, { path })
  await g.configure(selected, true)
  await g.drain()
  assert.equal(ctxRows(g).length, 2)
  assert.equal((await derived(g)).length, 0)
})

test('automatic scoring decays at day boundaries in context, review, activity and detail', async (t) => {
  const f = fixture(t)
  await f.configure(['embedding', 'decision'])
  await f.service.create(samples[0])
  await f.drain()
  await f.service.create(third)
  const ref = f.service.manage('info', third).item.ref
  f.service.manage('edit', { scope, ref, changes: { score: 60 } })
  let day = 0
  for (const [age, expected] of [
    [0, 65],
    [6, 65],
    [7, 61],
    [30, 58],
    [90, 54],
    [91, 54],
  ]) {
    f.advance((age - day) * 86400000)
    day = age
    const info = f.service.manage('info', samples[0]).item
    const [review] = (await f.ai('review')).items
    const [entry] = await derived(f, 'score')
    assert.equal(info.score, expected)
    assert.equal(review.suggested, expected)
    assert.equal(review.automatic, expected)
    assert.equal(entry.detail.rule, review.rule)
    assert.equal(entry.detail.value, expected)
    assert.equal(ctxRows(f)[0].id, expected > 60 ? samples[0].id : third.id)
  }
})

test('a verification retry reuses a checked draft across restart, including paired sources', async (t) => {
  for (const paired of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), 'khm-verify-'))
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const path = join(dir, 'app.db')
    const provider = relationProvider('complements')
    const f = fixture(t, {
      path,
      provider: (url, init) =>
        JSON.parse(init.body).questions?.complete
          ? new Response('', { status: 503 })
          : provider(url, init),
    })
    await f.configure(roles)
    await f.service.create(automaticRecord('a', '发布前检查服务配置。'))
    if (paired) await f.service.create(automaticRecord('b', '发布前备份数据库。'))
    await f.drain()
    assert.equal((await derived(f, 'summary')).length, 0)
    assert.equal(f.calls.filter((c) => c.params.messages).length, 1)
    f.close()
    const g = fixture(t, { path, provider })
    g.advance(61000)
    await g.drain()
    assert.equal(g.calls.filter((c) => c.params.messages).length, 0)
    assert.equal(g.calls.filter((c) => c.params.questions?.complete).length, 1)
    assert.deepEqual(g.calls.at(-1).params, f.calls.at(-1).params)
    assert.equal((await derived(g, 'summary')).length, 1)
    assert.equal((await g.ai('status')).queue.pending, 0)
    assert.equal(g.db.db.prepare('SELECT count(*) AS n FROM ai_verifications').get().n, 0)
  }
})

test('adding Decision without history retains existing Chat work and keeps old data local to Chat', async (t) => {
  const f = fixture(t)
  await f.configure(['embedding', 'chat'])
  await f.service.create(automaticRecord('old', '发布前检查旧配置。'))
  await f.configure(roles)
  await f.service.create(automaticRecord('new', '发布前检查新配置。'))
  await f.drain()
  const items = await derived(f, 'summary')
  assert.equal(items.length, 2)
  assert.equal(items.find((i) => i.source === 'old').detail.verified, false)
  assert.equal(items.find((i) => i.source === 'new').detail.verified, true)
  for (const c of f.calls.filter((c) => c.params.questions))
    assert.doesNotMatch(JSON.stringify(c.params), /旧配置/)
  assert.equal((await f.ai('status')).queue.pending, 0)
})

test('a cached verification is discarded on source, peer or authorization changes', async (t) => {
  for (const action of ['edit', 'protect peer', 'revoke', 'change model']) {
    let fail = true
    const f = fixture(t, {
      provider: (url, init) =>
        fail && JSON.parse(init.body).questions?.complete
          ? new Response('', { status: 503 })
          : mockModels(url, init),
    })
    await f.configure(roles)
    const a = automaticRecord('a', '发布前检查旧配置。')
    const b = automaticRecord('b', '发布前备份数据库。')
    await f.service.create(a)
    await f.service.create(b)
    await f.drain()
    const count = () => f.db.db.prepare('SELECT count(*) AS n FROM ai_verifications').get().n
    assert.equal(count(), 1)
    fail = false
    f.calls.length = 0
    if (action === 'edit') await f.service.update(automaticRecord('a', '发布前检查新配置。'))
    if (action === 'protect peer')
      f.service.manage('edit', {
        scope,
        ref: f.service.manage('info', b).item.ref,
        changes: { protected: true },
      })
    if (action === 'revoke') await f.configure([])
    if (action === 'change model')
      await f.ai('connection', {
        role: 'chat',
        connectionRevision: (await f.ai('status')).connectionRevision,
        url: modelEnv.AI_BASE_URL,
        model: 'demo-changed',
        limit: 20,
      })
    assert.equal(count(), 0)
    f.advance(61000)
    await f.drain()
    if (action === 'edit') assert.doesNotMatch(JSON.stringify(f.calls), /旧配置/)
    else if (action === 'protect peer') assert.doesNotMatch(JSON.stringify(f.calls), /备份数据库/)
    else assert.equal(f.calls.length, 0)
  }
})

test('turning Decision off withdraws verified rewrites without triggering historical generation', async (t) => {
  const f = fixture(t, {
    provider: async (url, init) => {
      const r = mockModels(url, init)
      if (!url.endsWith('/chat/completions')) return r
      const data = await r.json()
      const body = JSON.parse(data.choices[0].message.content)
      body.facts[0].text = '项目指南位于文档目录。'
      data.choices[0].message.content = JSON.stringify(body)
      return Response.json(data)
    },
  })
  await f.configure(roles)
  await f.service.create(automaticRecord('a', '文档目录中有项目指南。'))
  await f.drain()
  assert.equal(ctxRows(f)[0].description, '项目指南位于文档目录。')
  const before = f.calls.length
  await f.configure(['embedding', 'chat'])
  await f.drain()
  assert.equal(ctxRows(f)[0].description, '')
  assert.equal((await derived(f, 'summary')).length, 0)
  assert.equal(f.calls.length, before)
})

test('losing either member of a paired summary refreshes only the authorized survivor', async (t) => {
  for (const action of ['delete', 'protect', 'undo']) {
    const f = fixture(t)
    await f.configure(['embedding', 'chat'])
    const a = automaticRecord('a', '发布前检查服务配置。')
    const b = automaticRecord('b', '发布前备份数据库。')
    await f.service.create(a)
    await f.service.create(b)
    await f.drain()
    const [pair] = await derived(f, 'summary')
    assert.equal(pair.peer, 'b')
    if (action === 'undo') await f.ai('undoAuto', { revision: 1, id: pair.id })
    if (action === 'protect')
      f.service.manage('edit', {
        scope,
        ref: f.service.manage('info', b).item.ref,
        changes: { protected: true },
      })
    else f.service.delete(a)
    f.calls.length = 0
    await f.drain()
    if (action === 'undo') {
      assert.equal(f.calls.length, 0)
      continue
    }
    assert.equal(f.calls.length, 1)
    const survivor = action === 'protect' ? a : b
    assert.deepEqual(JSON.parse(f.calls[0].params.messages[1].content), {
      A: '项目约定\n' + survivor.draft.body,
    })
    assert.equal(ctxRows(f).find((r) => r.id === survivor.id).description, survivor.draft.body)
  }
})

test('skipped Rerank does one candidate scan, actual requests still recheck the page', async (t) => {
  const f = fixture(t)
  await f.configure(['embedding', 'rerank'])
  for (const entry of records) await f.service.create(entry)
  await f.drain()
  const scan = f.db.searchCandidates.bind(f.db)
  let scans = 0
  f.db.searchCandidates = (...args) => {
    scans++
    return scan(...args)
  }
  const exact = await f.service.list({ scope, query: samples[1].draft.title })
  assert.equal(exact.items[0].title, samples[1].draft.title)
  assert.equal(scans, 1)
  scans = 0
  assert.ok((await f.service.list({ scope, query: '发布' })).reranked)
  assert.equal(scans, 2)
  const ref = f.service.manage('info', third).item.ref
  f.service.manage('edit', { scope, ref, changes: { protected: true } })
  scans = 0
  assert.ok(!(await f.service.list({ scope, query: '发布' })).reranked)
  assert.equal(scans, 1)
  assert.equal(f.calls.filter((c) => c.params.documents).length, 1)
})

test('usage refreshes during Embedding-only indexing, also with Rerank, and stops when idle', async (t) => {
  const { dashboard } = await import('../web/intelligence.js')
  const node = () => ({
    setAttribute() {},
    prepend() {},
    replaceChildren() {},
    append() {},
    isConnected: true,
  })
  const original = globalThis.document
  globalThis.document = { createElementNS: node }
  t.after(() => {
    if (original) globalThis.document = original
    else delete globalThis.document
  })
  const timers = []
  t.mock.method(globalThis, 'setTimeout', (callback) => timers.push(callback))
  for (const selected of [['embedding'], ['embedding', 'rerank']]) {
    const f = fixture(t)
    await f.configure(selected)
    await f.service.create(samples[0])
    const counters = []
    const calls = []
    await dashboard({
      root: node(),
      key: 'global',
      tr: (v) => v,
      tab: 'usage',
      group: node,
      button: node,
      add: (_, tag, value) => {
        if (tag === 'b') counters.push(value)
        return node()
      },
      call: async (action) => {
        calls.push(action)
        return f.ai(action)
      },
    })
    assert.ok(counters.includes('1 / 0'))
    assert.equal(timers.length, 1)
    await f.drain()
    await timers.shift()()
    assert.ok(counters.includes('0 / 0'))
    assert.equal(timers.length, 0)
    assert.deepEqual(calls, ['status', 'status'])
  }
})

test('upgrade retires unsafe preview projections, recovers dynamic scores and keeps undo markers', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'khm-projection-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'app.db')
  const f = fixture(t, { path })
  await f.configure(roles)
  await f.service.create(samples[0])
  f.advance(5000)
  await f.service.create(samples[1])
  await f.drain()
  const [score] = await derived(f, 'score')
  await f.ai('undoAuto', { revision: 1, id: score.id })
  assert.equal((await derived(f, 'supersedes')).length, 1)
  assert.ok((await derived(f, 'summary')).length >= 1)
  f.db.db.exec(`
    UPDATE ai_auto SET detail=json_remove(detail,'$.guarded') WHERE kind IN ('summary','supersedes');
    UPDATE ai_auto SET detail='{"value":65,"rule":60,"confidence":0.94}' WHERE kind='score' AND disabled=0;
  `)
  f.close()
  const g = fixture(t, { path })
  g.advance(91 * 86400000)
  await g.drain()
  assert.equal(ctxRows(g).length, 2)
  assert.ok(ctxRows(g).every((r) => !r.description))
  const changes = await derived(g)
  assert.equal(changes.length, 1)
  assert.equal(changes[0].detail.value, 54)
  assert.equal(g.calls.length, 0)
  assert.equal(g.db.db.prepare('SELECT disabled FROM ai_auto WHERE id=?').get(score.id).disabled, 1)
  assert.deepEqual(g.db.db.prepare('PRAGMA foreign_key_check').all(), [])
  assert.equal(g.db.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
})

test('paired second job completes even if verification exactly consumed the daily quota', async (t) => {
  const f = fixture(t, {
    env: { ...modelEnv, AI_DAILY_LIMIT: '3' },
    provider: relationProvider('complements'),
  })
  await f.configure(roles)
  await f.service.create(automaticRecord('a', '发布前检查服务配置。'))
  await f.service.create(automaticRecord('b', '发布前备份数据库。'))
  await f.drain()
  assert.equal((await derived(f, 'summary')).length, 1)
  assert.equal((await f.ai('status')).queue.pending, 0)
  assert.equal(f.calls.filter((c) => c.params.messages).length, 1)
})

test('usage examples follow all independent switches and never count history as searches', async () => {
  const { estimateUsage } = await import('../web/usage.js')
  const day = { writes: 10, searches: 30 }
  assert.deepEqual(estimateUsage([], day), {})
  for (let mask = 0; mask < 8; mask++) {
    const selected = [
      'embedding',
      ...['decision', 'chat', 'rerank'].filter((_, i) => mask & (1 << i)),
    ]
    const estimates = estimateUsage(selected, day)
    assert.deepEqual(Object.keys(estimates).sort(), selected.sort())
    assert.deepEqual(estimates.embedding, { calls: 40, input: 2600 })
    if (mask & 4) assert.equal(estimates.rerank.calls, 30)
    if (mask & 2) assert.deepEqual(estimates.chat, { calls: 10, input: 5800, output: 3000 })
    if (mask & 1) assert.equal(estimates.decision.calls, mask & 2 ? 20 : 10)
  }
  const noWork = estimateUsage(roles)
  for (const value of Object.values(noWork)) assert.equal(value.calls + value.input, 0)
})

test('backfill estimate counts the same jobs as the queue, respects scope and sends no text', async (t) => {
  const { estimateUsage } = await import('../web/usage.js')
  const f = fixture(t)
  await f.configure(['embedding'])
  await f.service.create(samples[0])
  await f.drain()
  await f.configure([])
  for (const item of [
    { ...samples[1], scope: project },
    automaticRecord('short', '演示正文。'),
    automaticRecord('sensitive', 'API_KEY=example'),
    automaticRecord('secret', 'dummy-key'),
    automaticRecord('protected', '本地记录'),
    automaticRecord('long', '长'.repeat(1900)),
    automaticRecord('title', ''),
    automaticRecord('trash', '已移除'),
  ])
    await f.service.create(item)
  f.service.delete({ scope, id: 'trash' })
  const ref = f.service.manage('info', { scope, id: 'protected' }).item.ref
  f.service.manage('edit', { scope, ref, changes: { protected: true } })
  const prev = await f.ai('status')
  assert.equal(prev.backfillEstimate, undefined)
  const before = f.db.db.prepare('SELECT total_changes() AS n').get().n
  const status = await f.ai('status', { estimate: true })
  assert.equal(f.db.db.prepare('SELECT total_changes() AS n').get().n, before)
  assert.equal(status.proof, prev.proof)
  assert.equal(f.calls.length, 1)
  const history = status.backfillEstimate
  assert.equal(history.eligible, 5)
  assert.equal(history.embedding, 4)
  assert.equal(history.chat, 3)
  assert.ok(history.embeddingInput >= 1900)
  assert.doesNotMatch(
    JSON.stringify(status),
    /演示正文|example|dummy-key|sample-auth|本地记录|已移除|生产发布计划/,
  )
  const forecast = estimateUsage(roles, { history, searches: 30 })
  assert.equal(forecast.rerank.calls, 0)
  assert.equal(forecast.decision.calls, 8)
  assert.equal(forecast.chat.calls, 3)
  const after = await f.configure(roles, true)
  assert.equal(after.queue.pending, history.eligible + history.embedding + history.chat)
  await f.drain()
  assert.equal(f.calls.filter((c) => c.params.input).length, history.embedding + 1)
  assert.equal(f.calls.filter((c) => c.params.questions?.importance).length, history.eligible)
  assert.equal((await f.ai('status', { estimate: true })).backfillEstimate.embedding, 0)
})

test('independent model endpoints keep their own API keys and account for reported tokens once', async (t) => {
  const sends = []
  const f = fixture(t, {
    env: {
      AI_ALLOWED_ORIGINS: roles.map((role) => 'https://' + role + '.invalid').join(','),
    },
    provider: async (url, init) => {
      const data = await mockModels(url, init).json()
      sends.push([url, init.headers.authorization, data.model])
      const usage = url.endsWith('/chat/completions')
        ? { total_tokens: 54, prompt_tokens: 40 }
        : { total_tokens: 54, completion_tokens: 14 }
      return Response.json({ ...data, usage })
    },
  })
  for (const role of roles) {
    const { connectionRevision } = await f.ai('status')
    await f.ai('connection', {
      role,
      connectionRevision,
      url: 'https://' + role + '.invalid/v1',
      apiKey: 'fixture-only-' + role,
      model: 'model-' + role,
      limit: 7,
    })
  }
  assert.equal(sends.length, 0)
  await f.configure(roles)
  for (const item of records) await f.service.create(item)
  await f.drain()
  await f.service.list({ scope, query: '发布' })
  const status = await f.ai('status', { estimate: true })
  assert.doesNotMatch(JSON.stringify(status), /fixture-only/)
  assert.equal(status.usage.length, 4)
  for (const role of roles) {
    const m = status.models.find((m) => m.role === role)
    assert.equal(m.keySource, 'panel')
    assert.equal(m.model, 'model-' + role)
    assert.equal(m.limit, 7)
    const sent = sends.filter(([url]) => url === m.url)
    assert.ok(sent.length)
    for (const [, auth, model] of sent) {
      assert.equal(auth, 'Bearer fixture-only-' + role)
      assert.equal(model, m.model)
    }
    const usage = status.usage.find((u) => u.role === role)
    assert.equal(usage.input, 40 * sent.length)
    assert.equal(usage.output, 14 * sent.length)
  }
})

test('consent shows verification transfers only when both model roles are enabled', async () => {
  const { featureGuide } = await import('../web/controls.js')
  const zh = (cn) => cn
  const en = (_, english) => english
  for (const tr of [zh, en]) {
    const guide = featureGuide(tr, roles)
    for (const role of roles) {
      for (const key of ['purpose', 'data', 'usage', 'api']) assert.ok(guide[role][key])
    }
    assert.match(guide.chat.data, /Decision/)
    assert.match(guide.decision.data, /Chat/)
    assert.doesNotMatch(featureGuide(tr, ['embedding', 'chat']).chat.data, /Decision/)
    const solo = featureGuide(tr, ['embedding', 'decision']).decision
    assert.doesNotMatch(solo.data + solo.usage, /Chat/)
    assert.match(guide.rerank.data, /480/)
    assert.match(guide.embedding.data, /200/)
  }
})

test('usage preview updates consent, quota warnings and history without a provider request', async (t) => {
  const { usagePreview } = await import('../web/usage.js')
  const f = fixture(t)
  await f.service.create(samples[0])
  const data = await f.ai('status', { estimate: true })
  const inputs = []
  const make = () => ({ setAttribute() {}, replaceChildren() {} })
  const box = make()
  const preview = usagePreview(
    {
      tr: (cn) => cn,
      add: make,
      group: (_, cls) => (cls === 'ai-forecast' ? box : make()),
      input(_parent, _name, _type, value) {
        const field = {
          valueAsNumber: value,
          validity: { valid: true },
          reportValidity: () => false,
        }
        inputs.push(field)
        return field
      },
    },
    make(),
    data,
    Object.fromEntries(roles.map((role) => [role, role])),
  )
  preview.update(roles, false)
  assert.match(preview.summary(), /100 次，约 86,750 Token/)
  assert.match(preview.forRole('chat'), /10 次，约 8,800 Token/)
  assert.doesNotMatch(preview.forRole('decision'), /补建/)
  preview.update(roles, true)
  assert.match(preview.forRole('decision'), /20 次，约 26,750 Token · 补建 2 次/)
  assert.match(preview.summary(), /一次性补建 4 次/)
  inputs[1].valueAsNumber = 1001
  inputs[1].oninput()
  assert.match(preview.summary(), /embedding、rerank 的预计需求/)
  preview.update(['embedding', 'decision'], true)
  assert.equal(preview.forRole('chat'), undefined)
  assert.doesNotMatch(preview.summary(), /rerank/)
  assert.match(preview.forRole('decision'), /补建 1 次/)
  inputs[0].validity.valid = false
  inputs[0].oninput()
  assert.equal(preview.summary(), '')
  preview.update([], false)
  assert.ok(box.hidden)
  assert.equal(f.calls.length, 0)
})

test('overridden environment credentials stay private in new queries, writes and backfill', async (t) => {
  const f = fixture(t, { env: { ...modelEnv, AI_CHAT_API_KEY: 'envChatPrivate' } })
  const { models, connectionRevision } = await f.ai('status')
  const { model, url, limit } = models.find((m) => m.role === 'chat')
  await f.ai('connection', {
    role: 'chat',
    model,
    url,
    limit,
    apiKey: 'newChatPrivate',
    connectionRevision,
  })
  await f.configure(['embedding'])
  await f.service.create(samples[0])
  await f.drain()
  for (const text of ['envChatPrivate', 'newChatPrivate']) {
    await f.service.create({
      scope,
      id: 'record-' + text.length + text[0],
      draft: { title: '配置', body: text },
    })
    assert.equal((await f.service.list({ scope, query: text })).fallback, 'private')
  }
  const status = await f.ai('status', { estimate: true })
  assert.equal(status.backfillEstimate.eligible, 1)
  assert.equal(status.queue.pending, 0)
  assert.equal(f.calls.length, 1)
})

test('misplaced credentials are hidden from model metadata and cannot become a connection', async (t) => {
  const f = fixture(t, {
    env: {
      ...modelEnv,
      AI_CHAT_API_KEY: 'mistypedCredential',
      AI_CHAT_MODEL: 'mistypedCredential',
      AI_DECISION_URL: 'https://demo.invalid/mistypedCredential',
    },
  })
  const status = await f.ai('status')
  assert.ok(!JSON.stringify(status).includes('mistypedCredential'))
  assert.ok(
    status.models.filter((m) => ['chat', 'decision'].includes(m.role)).every((m) => !m.ready),
  )
  const params = {
    role: 'embedding',
    url: 'https://demo.invalid/v1',
    limit: 10,
    model: 'sk-' + 'x'.repeat(20), // Synthetic key-shaped input for the metadata guard.
    connectionRevision: status.connectionRevision,
  }
  await assert.rejects(f.ai('connection', params), { code: 'invalid_config' })
  assert.equal(f.calls.length, 0)
})

test('quota increase resumes deferred indexing and verification without overriding pause', async (t) => {
  for (const role of ['embedding', 'decision']) {
    const f = fixture(t)
    const setLimit = async (limit) => {
      const { models, connectionRevision } = await f.ai('status')
      const { model, url } = models.find((m) => m.role === role)
      await f.ai('connection', { role, model, url, limit, connectionRevision })
    }
    await setLimit(1)
    await f.configure(role === 'embedding' ? ['embedding'] : roles)
    await f.service.create(samples[0])
    if (role === 'embedding') await f.service.create(samples[1])
    await f.drain()
    assert.equal((await f.ai('status')).queue.retrying, 1)
    await f.ai('pause', { paused: true, revision: 1, siteWide: true })
    await setLimit(2)
    assert.equal(await f.service.ai.tick(), false)
    await f.ai('pause', { paused: false, revision: 1, siteWide: true })
    await f.drain()
    const status = await f.ai('status')
    assert.equal(status.queue.pending, 0)
    assert.equal(status.usage.find((u) => u.role === role).calls, 2)
    assert.equal(status.policy.revision, 1)
  }
})

test('cloud mode and daily quota are site-wide across global, project and bot scopes', async (t) => {
  const f = fixture(t)
  const bot = { layer: 'bot', botId: 'bot-a', botName: 'Helper' }
  const freshProject = { layer: 'project', projectKey: 'brand-new', projectName: 'Brand New' }
  const { models, connectionRevision } = await f.ai('status')
  const emb = models.find((m) => m.role === 'embedding')
  await f.ai('connection', {
    role: 'embedding',
    model: emb.model,
    url: emb.url,
    limit: 2,
    connectionRevision,
  })
  // Default basic mode everywhere.
  assert.deepEqual((await f.ai('status', { scope })).policy.enabled, [])
  assert.deepEqual((await f.ai('status', { scope: project })).policy.enabled, [])
  assert.deepEqual((await f.ai('status', { scope: bot })).policy.enabled, [])
  // Switch site to cloud mode once -> applies to every scope including future ones.
  await f.configure(['embedding'])
  assert.deepEqual((await f.ai('status', { scope: project })).policy.enabled, ['embedding'])
  assert.deepEqual((await f.ai('status', { scope: bot })).policy.enabled, ['embedding'])
  assert.deepEqual((await f.ai('status', { scope: freshProject })).policy.enabled, ['embedding'])
  // Site-wide daily limit (2) is shared across scopes.
  await f.service.create(samples[0])
  await f.service.create({ ...samples[0], scope: project })
  await f.service.create({ ...samples[0], scope: bot })
  await f.drain()
  const mid = await f.ai('status')
  assert.equal(mid.counts.indexed, 2)
  assert.equal(mid.queue.retrying, 1)
  assert.equal(mid.usage.find((u) => u.role === 'embedding').calls, 2)
  // Switching back to basic from another scope turns off cloud site-wide.
  await f.ai('configure', { scope: project, revision: mid.policy.revision, roles: [], siteWide: true })
  assert.deepEqual((await f.ai('status', { scope })).policy.enabled, [])
  assert.deepEqual((await f.ai('status', { scope: bot })).policy.enabled, [])
  assert.equal(f.service.getStatus().embeddingEnabled, false)
})

test('one-click backfillVectors indexes old memories across all scopes without touching other roles', async (t) => {
  const f = fixture(t)
  const bot = { layer: 'bot', botId: 'bot-b', botName: 'Ops' }
  // Pre-existing cached vector that loses its grant when switching back to basic.
  await f.configure(['embedding'])
  await f.service.create({ ...samples[0], id: 'cached' })
  await f.drain()
  await f.configure([])
  // Add historical memories across global, project and bot, plus protected and sensitive rows.
  await f.service.create({ ...samples[1], id: 'old-global' })
  await f.service.create({ ...samples[0], scope: project, id: 'old-proj' })
  await f.service.create({ ...samples[1], scope: bot, id: 'old-bot' })
  await f.service.create({
    scope,
    id: 'old-secret',
    draft: { title: '密钥记录', body: 'API_KEY=should-stay-local' },
  })
  await f.service.create({ ...samples[0], id: 'old-protected' })
  const guardRef = f.service.manage('info', { scope, id: 'old-protected' }).item.ref
  f.service.manage('edit', { scope, ref: guardRef, changes: { protected: true } })
  // Enable full cloud automation WITHOUT historical backfill.
  await f.configure(roles, false)
  // Create one new memory so it gets full Embedding + Decision + Chat optimizations.
  await f.service.create(automaticRecord('new-global', '发布窗口保持周五。'))
  await f.drain()
  const beforeCalls = f.calls.length
  const beforeAuto = (await f.ai('optimizations')).total
  assert.ok(beforeAuto >= 1)
  const pre = await f.ai('status', { estimate: true })
  assert.equal(pre.counts.total, 7)
  assert.equal(pre.counts.indexed, 1)
  assert.equal(pre.counts.unindexed, 4) // cached + old-global + old-proj + old-bot
  assert.equal(pre.counts.unindexedPending, 0)
  assert.equal(pre.backfillEstimate.unindexed, 4)
  assert.equal(pre.backfillEstimate.embedding, 3) // excludes cached
  assert.equal(pre.backfillEstimate.reusable, 1) // cached vector reused
  // Reject stale proof and missing siteWide intent.
  await assert.rejects(
    f.ai('backfillVectors', { revision: pre.policy.revision, proof: pre.proof }),
    { code: 'conflict' },
  )
  await assert.rejects(
    f.ai('backfillVectors', { revision: pre.policy.revision, proof: 'stale-proof', siteWide: true }),
    { code: 'conflict' },
  )
  // Trigger one-click vector backfill.
  const res = await f.ai('backfillVectors', {
    revision: pre.policy.revision,
    proof: pre.proof,
    siteWide: true,
  })
  assert.deepEqual(res, { ok: true, granted: 4, queued: 3, reused: 1, alreadyPending: 0 })
  await f.drain()
  // Only 3 Embedding calls were made; zero extra Decision or Chat calls.
  const added = f.calls.slice(beforeCalls)
  assert.equal(added.length, 3)
  assert.ok(added.every((c) => c.params.input !== undefined))
  assert.doesNotMatch(JSON.stringify(added), /should-stay-local/)
  // Existing automatic optimizations and grants remain untouched; old rows only got Embedding grant.
  assert.equal((await f.ai('optimizations')).total, beforeAuto)
  const oldProjRow = f.db.getRow('project:' + project.projectKey, 'old-proj')
  assert.equal(f.service.ai.allowed(oldProjRow, 'embedding'), true)
  assert.equal(f.service.ai.allowed(oldProjRow, 'decision'), false)
  assert.equal(f.service.ai.allowed(oldProjRow, 'chat'), false)
  const post = await f.ai('status')
  assert.equal(post.counts.indexed, 5)
  assert.equal(post.counts.unindexed, 0)
  assert.equal(f.service.getStatus().embeddedCount, 5)
})

test('legacy per-scope ai_policy requires fresh site-wide consent, preserves pauses and merges usage', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'khm-site-migrate-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path1 = join(dir, 'legacy-mixed.db')
  const a = fixture(t, { path: path1 })
  await a.configure(['embedding'])
  const sig = a.db.db.prepare("SELECT signature FROM ai_policy WHERE scope_key='*'").get().signature
  await a.service.create(samples[0])
  await a.drain()
  // Simulate a 0.2.2 DB: global paused with a pending job, project Basic, plus per-scope usage.
  a.db.db.exec(`
    DELETE FROM ai_policy;
    INSERT INTO ai_policy(scope_key,revision,roles,signature,paused)
      VALUES('global',2,'["embedding"]','${sig}',1),
            ('project:review',1,'[]','',0);
    INSERT INTO ai_jobs(pk,kind,version,revision,run_at)
      SELECT pk,'embedding',version,2,0 FROM memories WHERE scope_key='global';
    DELETE FROM ai_usage;
    INSERT INTO ai_usage(day,scope_key,role,calls,failed,input,output,ms)
      VALUES('2026-12-18','global','embedding',3,0,60,0,100),
            ('2026-12-18','project:review','embedding',2,1,40,0,80);
  `)
  a.close()
  const b = fixture(t, { path: path1 })
  const st = await b.ai('status')
  assert.deepEqual(st.policy.selected, ['embedding'])
  assert.equal(st.policy.changed, true)
  assert.equal(st.policy.paused, true)
  assert.deepEqual(st.policy.enabled, [])
  assert.equal(b.service.getStatus().embeddingState, 'needs_consent')
  assert.equal(b.service.getStatus().embeddingEnabled, true)
  assert.ok(!b.db.scopeKeys().includes('*'))
  // Zero outbound calls on tick, search, or new writes in Basic project and new bot until re-confirmed.
  assert.equal(await b.service.ai.tick(), false)
  assert.equal((await b.service.list({ scope, query: '发布' })).mode, 'keyword')
  await b.service.create({ ...samples[1], scope: project, id: 'basic-proj-write' })
  await b.service.create({
    scope: { layer: 'bot', botId: 'new-bot' },
    id: 'new-bot-write',
    draft: { title: '机器人规则', body: '待确认前不可外发。' },
  })
  await b.drain()
  assert.equal(b.calls.length, 0)
  const mergedUsage = b.db.db
    .prepare("SELECT calls,failed,input FROM ai_usage WHERE day='2026-12-18' AND scope_key='*' AND role='embedding'")
    .get()
  assert.deepEqual({ ...mergedUsage }, { calls: 5, failed: 1, input: 100 })
  b.close()

  // Mixed pause across two active scopes preserves paused conservatively.
  const path2 = join(dir, 'mixed-pause.db')
  const c = fixture(t, { path: path2 })
  c.db.db.exec(`
    DELETE FROM ai_policy;
    INSERT INTO ai_policy(scope_key,revision,roles,signature,paused)
      VALUES('global',1,'["chat","embedding"]','${sig}',1),
            ('project:review',2,'["embedding","decision"]','other-sig',0);
  `)
  c.close()
  const d = fixture(t, { path: path2 })
  const st2 = await d.ai('status')
  assert.deepEqual(st2.policy.selected, ['embedding', 'decision', 'chat'])
  assert.equal(st2.policy.changed, true)
  assert.equal(st2.policy.paused, true)
  assert.deepEqual(st2.policy.enabled, [])
  assert.ok(!d.db.scopeKeys().includes('*'))
  d.close()
})

test('legacy 0.2.2 site mutations without siteWide flag are rejected, and proof tracks clear/pause state', async (t) => {
  const f = fixture(t)
  await f.configure(['embedding'])
  await f.service.create(samples[0])
  await f.drain()
  await f.configure([])
  // Simulate 0.2.2 dashboard sending valid fresh proof/revision WITHOUT siteWide:true.
  const freshBasic = await f.ai('status')
  for (const [action, payload] of [
    ['configure', { revision: freshBasic.policy.revision, proof: freshBasic.proof, roles: ['embedding'], backfill: true }],
    ['clearVectors', { revision: freshBasic.policy.revision }],
  ]) {
    await assert.rejects(f.ai(action, payload), { code: 'conflict' })
  }
  // P1 TOCTOU #1: clearing cached vectors invalidates prior Basic proof.
  const estBeforeClear = await f.ai('status', { estimate: true })
  assert.equal(estBeforeClear.backfillEstimate.embedding, 0)
  await f.ai('clearVectors', { revision: estBeforeClear.policy.revision, siteWide: true })
  await assert.rejects(
    f.ai('configure', {
      revision: estBeforeClear.policy.revision,
      proof: estBeforeClear.proof,
      roles: ['embedding'],
      backfill: true,
      siteWide: true,
    }),
    { code: 'conflict' },
  )
  // Re-enable Cloud, create an unindexed old row, then test pause TOCTOU & NULL-safe pending counts.
  await f.configure(['embedding'], false)
  const freshCloud = await f.ai('status')
  await assert.rejects(
    f.ai('pause', { revision: freshCloud.policy.revision, paused: true }),
    { code: 'conflict' },
  )
  await assert.rejects(f.ai('retry', { revision: freshCloud.policy.revision }), { code: 'conflict' })
  await f.ai('pause', { revision: freshCloud.policy.revision, paused: true, siteWide: true })
  await f.service.create(samples[1])
  // Granted row with NULL embedding_model and active pending job MUST appear in unindexed + unindexedPending.
  const pendingState = await f.ai('status', { estimate: true })
  assert.equal(pendingState.counts.unindexed, 2)
  assert.equal(pendingState.counts.unindexedPending, 1)
  assert.equal(pendingState.counts.unindexedWaiting, 1)
  assert.equal(pendingState.backfillEstimate.pending, 1)
  assert.equal(pendingState.backfillEstimate.waiting, 1)
  // P1 TOCTOU #2: resuming queue invalidates paused backfillVectors proof.
  await f.ai('pause', { revision: pendingState.policy.revision, paused: false, siteWide: true })
  await assert.rejects(
    f.ai('backfillVectors', {
      revision: pendingState.policy.revision,
      proof: pendingState.proof,
      siteWide: true,
    }),
    { code: 'conflict' },
  )
  // Role order invariance for authorization signature.
  assert.equal(
    f.service.ai.authorization(['chat', 'embedding']),
    f.service.ai.authorization(['embedding', 'chat']),
  )
})

test('backfill rejects cached vectors whose dimensions do not match active model', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'khm-dims-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'dims.db')
  const f = fixture(t, { path })
  await f.configure(['embedding'])
  await f.service.create(samples[0])
  await f.drain()
  // Corrupt the stored vector to a mismatched dimension (4 floats instead of mock's 3) on a second record.
  await f.service.create(samples[1])
  await f.drain()
  const badBuf = Buffer.alloc(16)
  f.db.db
    .prepare('UPDATE memories SET embedding=? WHERE id=?')
    .run(badBuf, samples[1].id)
  const st = await f.ai('status', { estimate: true })
  assert.equal(st.counts.indexed, 1)
  assert.equal(st.counts.unindexed, 1)
  assert.equal(st.backfillEstimate.waitingEmbedding, 1)
  assert.equal(st.backfillEstimate.reusable, 0)
  const res = await f.ai('backfillVectors', {
    revision: st.policy.revision,
    proof: st.proof,
    siteWide: true,
  })
  assert.equal(res.queued, 1)
  assert.equal(res.reused, 0)
  await f.drain()
  assert.equal((await f.ai('status')).counts.indexed, 2)
  assert.equal((await f.ai('status')).counts.unindexed, 0)

  // Search preflight must NOT call Embedding API if every cached vector is dimension-incompatible.
  f.db.db.prepare('UPDATE memories SET embedding=?').run(Buffer.alloc(16))
  const callsBeforeSearch = f.calls.length
  const searchRes = await f.service.list({ scope, query: '发布' })
  assert.equal(searchRes.mode, 'keyword')
  assert.equal(searchRes.fallback, 'unindexed')
  assert.equal(f.calls.length, callsBeforeSearch)
})

test('proof invalidates on dimension change or new terminal embedding failure, but survives normal indexing', async (t) => {
  // Case 1: dimension change after probe invalidates zero-call backfill confirmation.
  let dims = 3
  const f = fixture(t, {
    provider: async (url, init) => {
      if (url.endsWith('/embeddings')) {
        return Response.json({
          data: [{ embedding: Array.from({ length: dims }, (_, i) => i + 1) }],
          usage: { prompt_tokens: 10 },
        })
      }
      return mockModels(url, init)
    },
  })
  await f.configure(['embedding'])
  await f.service.create(samples[0])
  await f.drain()
  await f.configure([])
  // Simulate restart with no active dimensions yet, then probe establishes 4-D.
  f.service.ai.pool.dimensions = null
  const est = await f.ai('status', { estimate: true })
  assert.equal(est.backfillEstimate.embedding, 0)
  dims = 4
  await f.ai('probe', { role: 'embedding', connectionRevision: est.connectionRevision })
  assert.equal(f.service.ai.pool.dimensions, 4)
  await assert.rejects(
    f.ai('configure', {
      revision: est.policy.revision,
      proof: est.proof,
      roles: ['embedding'],
      backfill: true,
      siteWide: true,
    }),
    { code: 'conflict' },
  )

  // Case 2: normal indexing completion keeps proof valid; terminal failure invalidates proof.
  const f2 = fixture(t)
  await f2.configure(['embedding'])
  await f2.service.create(samples[0])
  await f2.drain()
  // Create a second record whose job completes normally while confirmation is open.
  await f2.service.create(samples[1])
  const beforeNormal = await f2.ai('status')
  await f2.drain()
  const afterNormal = await f2.ai('status')
  assert.equal(afterNormal.proof, beforeNormal.proof)
  // Now simulate a pending job hitting terminal failure (run_at = NULL) while confirmation is open.
  await f2.service.create({ ...samples[0], id: 'will-fail' })
  const beforeFail = await f2.ai('status')
  f2.db.db.prepare("UPDATE ai_jobs SET run_at=NULL,issue='failed' WHERE kind='embedding'").run()
  await assert.rejects(
    f2.ai('backfillVectors', {
      revision: beforeFail.policy.revision,
      proof: beforeFail.proof,
      siteWide: true,
    }),
    { code: 'conflict' },
  )
})

test('dashboard keeps stored automatic history during re-consent, orders poll vs pagination, and disables draft until sources load', async (t) => {
  const { dashboard } = await import('../web/intelligence.js')
  const makeNode = (tag = 'div', text = '') => {
    const n = {
      tag,
      textContent: text,
      className: '',
      dataset: {},
      children: [],
      disabled: false,
      hidden: false,
      isConnected: true,
      selectedIndex: 0,
      setAttribute() {},
      prepend(child) {
        this.children.unshift(child)
      },
      append(...items) {
        this.children.push(...items)
      },
      add(opt) {
        this.children.push(opt)
      },
      replaceChildren() {
        this.children = []
      },
      querySelector() {
        return null
      },
      querySelectorAll() {
        return []
      },
      remove() {
        this.isConnected = false
      },
    }
    return n
  }
  const origDoc = globalThis.document
  const origOption = globalThis.Option
  globalThis.document = { createElementNS: () => makeNode('svg') }
  globalThis.Option = function Option(text, value) {
    return { text, value }
  }
  t.after(() => {
    if (origDoc) globalThis.document = origDoc
    else delete globalThis.document
    if (origOption) globalThis.Option = origOption
    else delete globalThis.Option
  })

  // 1. Stored automatic optimization stays visible via hasScopedHistory during re-consent
  const f = fixture(t)
  await f.configure(roles)
  await f.service.create(samples[0])
  await f.drain()
  // Trigger needs_consent by changing policy signature
  f.db.db.prepare("UPDATE ai_policy SET signature='changed' WHERE scope_key='*'").run()
  const st = await f.ai('status')
  assert.equal(st.policy.changed, true)
  assert.ok(st.totalAutomatic >= 1)
  assert.equal(st.hasScopedHistory, true)

  const seenCalls = []
  let scopeSelectCreated = false
  await dashboard({
    root: makeNode('root'),
    key: 'global',
    scopes: ['global', 'project:other'],
    scopeLabel: (k) => k,
    selectScope: () => {},
    tr: (cn) => cn,
    tab: 'usage',
    date: () => 'now',
    group: (p, cls) => {
      const n = makeNode('div')
      n.className = cls || ''
      p.append(n)
      return n
    },
    button: (p, label, fn) => {
      const b = makeNode('button', label)
      b.onclick = fn
      p.append(b)
      return b
    },
    input: (p) => {
      const i = makeNode('input')
      p.append(i)
      return i
    },
    add: (p, tag, text) => {
      const n = makeNode(tag, text)
      if (tag === 'select') scopeSelectCreated = true
      p.append(n)
      return n
    },
    run: (fn) => fn(),
    refresh: async () => {},
    ask: () => {},
    ignore: async () => {},
    call: async (action, params) => {
      seenCalls.push(action)
      return f.ai(action, params)
    },
  })
  assert.equal(scopeSelectCreated, true)
  assert.ok(seenCalls.includes('optimizations'))

  // 2. Late background poll cannot overwrite manual Next pagination, and Draft button is disabled while sources load
  const timers = []
  t.mock.method(globalThis, 'setTimeout', (cb) => {
    timers.push(cb)
    return timers.length
  })
  t.mock.method(globalThis, 'clearTimeout', () => {})

  const sourcesGate = Promise.withResolvers()
  const pollOptGate = Promise.withResolvers()
  const buttons = new Map()
  const labels = []
  const baseStatus = {
    ...(await f.ai('status')),
    policy: { revision: 1, selected: ['embedding', 'chat'], enabled: ['embedding', 'chat'], changed: false, paused: false },
    queue: { pending: 1, failed: 0, retrying: 0 },
  }
  const makePageItems = (offset) => ({
    total: 15,
    items: [
      {
        id: offset + 1,
        kind: 'score',
        at: 1000,
        source: 'id-' + offset,
        peer: 'id-' + offset,
        title: 'item-offset-' + offset,
        detail: { rule: 50, value: 60, confidence: 0.9 },
      },
    ],
  })

  const dashPromise = dashboard({
    root: makeNode('root'),
    key: 'global',
    tr: (cn) => cn,
    tab: 'usage',
    date: () => 'now',
    group: (p, cls) => {
      const n = makeNode('div')
      n.className = cls || ''
      p.append(n)
      return n
    },
    button: (p, label, fn) => {
      const b = makeNode('button', label)
      b.onclick = fn
      buttons.set(label, b)
      p.append(b)
      return b
    },
    input: (p) => {
      const i = makeNode('input')
      p.append(i)
      return i
    },
    add: (p, tag, text) => {
      const n = makeNode(tag, text)
      if (tag === 'b') labels.push(n)
      p.append(n)
      return n
    },
    run: (fn) => fn(),
    refresh: async () => {},
    ask: () => {},
    ignore: async () => {},
    call: async (action, params = {}) => {
      if (action === 'status') return baseStatus
      if (action === 'optimizations') return makePageItems(params.offset || 0)
      if (action === 'sources') return sourcesGate.promise
      return { items: [], total: 0 }
    },
    poll: async (action, params = {}) => {
      if (action === 'status') return { ...baseStatus, queue: { pending: 0, failed: 0, retrying: 0 } }
      if (action === 'optimizations') return pollOptGate.promise
      return { items: [], total: 0 }
    },
  })

  // Flush microtasks so dashboard starts sources + page 0 load
  await new Promise((r) => setImmediate(r))
  // Draft button MUST be disabled before sources load completes
  assert.equal(buttons.get('生成摘要').disabled, true)

  // Start background poll (page 0) which will stall on pollOptGate
  assert.equal(timers.length, 1)
  const pollRun = timers.shift()()
  await new Promise((r) => setImmediate(r))

  // User clicks Next (offset 10) while background poll is in flight
  await buttons.get('下一页').onclick()
  assert.ok(labels.some((n) => n.textContent === 'item-offset-10'))
  const countBeforeLatePoll = labels.filter((n) => n.textContent === 'item-offset-0').length

  // Now the stale background poll resolves for page 0 -> MUST be ignored!
  pollOptGate.resolve(makePageItems(0))
  await pollRun
  const countAfterLatePoll = labels.filter((n) => n.textContent === 'item-offset-0').length
  assert.equal(countAfterLatePoll, countBeforeLatePoll)

  // Now resolve sources with 2 distinct items -> Draft button enables!
  sourcesGate.resolve({
    items: [
      { title: 'A', ref: { id: 'a', pk: 1 }, excerpt: 'ea' },
      { title: 'B', ref: { id: 'b', pk: 2 }, excerpt: 'eb' },
    ],
  })
  await dashPromise
  assert.equal(buttons.get('生成摘要').disabled, false)
})

test('blockedText avoids design-token prose false positives while strictly blocking credentials and staying linear', async (t) => {
  for (const allowed of [
    'Kettu 主题格式：{ token: 颜色}, 支持自定义配色',
    'config:\n  token: 颜色\n  other: value',
    'token: 「颜色」',
    '"token": "主题颜色"',
    '{"token": "颜色＂"}',
    '"token": {}',
    'token: []',
    'token: ["颜色", "背景"]',
    'token: ""',
    "token: ''",
    'token: "   "',
    '{\n  token: 颜色,\n  other: value\n}',
    '{\n  token: 颜色\n}',
    "token: '中文''颜色'",
    'token: テーマ色',
    'token: 𠀀',
    'config:\r\n  token: 颜色\r\n  other: value',
    '参考 "token": "主题颜色" (CSS var)',
    '{"token":"主题颜色","other":"value"}',
    '{"token": ["颜色", "背景"], "other": 1}',
  ]) {
    assert.equal(blockedText(allowed), false, `expected allowed: ${allowed}`)
  }

  for (const blocked of [
    'token: abc123',
    'token="tok-secret-1"',
    "token: 'eyJhbGciOiJIUzI1NiJ9'",
    'token=s3cr3t',
    'token:\n  testValue123',
    'token:\n\n  testValue123',
    'token:\n  # comment\n  testValue123',
    'token:\n# comment\n  testValue123',
    'token:\n# 配置说明\n  testValue123',
    'token:\n  # 配置说明\n  testValue123',
    'token: # 配置说明\n  testValue123',
    'token: 配置说明\n  testValue123',
    'token: 配置说明\n\n  testValue123',
    'config:\n  token: 配置说明\n    testValue123',
    'token: 颜色} testValue123',
    'note: 颜色 {\rtoken: 颜色} testValue123',
    'note: 颜色 {\u0085token: 颜色} testValue123',
    'note: 颜色 {\u2028token: 颜色} testValue123',
    'note: 颜色 {\u2029token: 颜色} testValue123',
    'note: 颜色 {\vtoken: 颜色} testValue123',
    'note: 颜色 {\ftoken: 颜色} testValue123',
    'note: { token\n: 颜色} testValue123',
    'note: { token\r: 颜色} testValue123',
    'note: { token\u2028: 颜色} testValue123',
    'token\u001c: testValue123',
    'token\u001d: testValue123',
    'token\u001e: testValue123',
    'token\u0085: testValue123',
    '? token\u0085: testValue123',
    'token\u000b: testValue123',
    'token\u000c: testValue123',
    'token\u2028: testValue123',
    'token\u2029: testValue123',
    'api_key\u001c: testValue123',
    'api_key\u001d: testValue123',
    'api_key\u001e: testValue123',
    'api_key\u0085: testValue123',
    '? api_key\u0085: testValue123',
    'api_key\u000b: testValue123',
    'api_key\u000c: testValue123',
    'api_key\u2028: testValue123',
    'api_key\u2029: testValue123',
    'token:\u0085  testValue123',
    'token:\u2028  testValue123',
    'token:\u2029  testValue123',
    'token: 颜色\r  testValue123',
    'token: 颜色\u2028other:\u2028testValue123',
    'token: 颜色\nother:\u2028testValue123',
    'token: "颜色\\\u200b"',
    'token: ["颜色\\\u200b"]',
    'token: "颜色\\\u034f"',
    'token: ["颜色\\\ufe0f"]',
    'token: "颜色\\\n颜色"',
    'token: ["颜色\\\n颜色"]',
    'token: "颜色\\\r\n颜色"',
    'token: "颜色\\\u2028颜色"',
    'token: ["颜色\\\u2028颜色"]',
    'token=""testValue123',
    'token="颜色"testValue123',
    'token="颜色"\'testValue123\'',
    'token=""-testValue123',
    'token=""_testValue123',
    'token=[].testValue123',
    'token="颜色"/testValue123',
    'token="",testValue123',
    'token=""}testValue123',
    'token: "",testValue123',
    'token: ""}testValue123',
    'token=[]testValue123',
    'token=[];testValue123',
    'token=[])testValue123',
    'token={} testValue123',
    'token=[]\ttestValue123',
    '{ token=}testValue123; }',
    '{ token=颜色}testValue123; }',
    'token: []testValue123',
    'token: {}testValue123',
    'token: 颜色]\n  testValue123',
    '{"token": "颜色＂testValue123"}',
    'ｔｏｋｅｎ＂：＂ａｂｃ１２３＂',
    'token:\n  >\n    testValue123',
    'token:\n>\n  testValue123',
    'token:\n- testValue123',
    'token:\n- 第一条配色规范\n- testValue123',
    'token:\n# 配置说明\n- testValue123',
    'token:\n- 颜色\n-\n  testValue123',
    'token: [颜色, # 配置说明 ]\n  testValue123\n]',
    '{\n  token: 颜色\n  testValue123\n}',
    '{\n  "token": 颜色\n  testValue123\n}',
    "{\n  'token': 颜色\n  testValue123\n}",
    'note: 颜色 [\ntoken: 颜色, testValue123',
    'token\ufe55testValue123',
    'token\ufe66testValue123',
    JSON.stringify({ token: '颜色＼"testValue123' }),
    '"token": {',
    "token: '中文''testValue123'",
    "token: '中文\\'testValue123'",
    "token: '中文\\''testValue123'",
    "token: ['中文\\''testValue123']",
    '{\n  token: 颜色\n  标识： testValue123\n}',
    '{\n  token: 颜色\n  标识:\u3000testValue123\n}',
    '{\n  token: 颜色\n  标识:\u200b testValue123\n}',
    'token: \u200b"颜色" testValue123',
    'token: \u200b[]testValue123',
    'token: \u200b"颜色"\n  testValue123',
    'token: 中文 testValue123',
    'token: 中文, testValue123',
    'token: 中文) testValue123',
    'token: 中文。testValue123',
    '{"token":\n "testValue123"}',
    '{"token"\n: "testValue123"}',
    '{"token":\n\n "testValue123"}',
    'token: "  testValue123  "',
    `token: "${' '.repeat(1000)}testValue123"`,
    'token: "unclosed-secret',
    'token: 中文testValue123',
    'token: "颜色\\"testValue123"',
    'token: ["颜色", "testValue123"]',
    '"token": [\n  "颜色",\n  "testValue123"\n]',
    'token: ["颜色 ]", "testValue123"]',
    '"token": { "value": "testValue123" }',
    'token: |\n  testValue123',
    'my_token: abc123',
    'api_key=中文测试',
    'api_token: 中文测试',
    'API_KEY=should-stay-local',
    'secret: 中文测试',
    'secret_key: 中文测试',
    'password: 中文测试',
    'passwd: 中文测试',
    '密码：我的密码',
    '密钥：我的密钥',
    '令牌：我的令牌',
    'access_token: 中文测试',
    'refresh_token: 中文测试',
    'auth_token: 中文测试',
    'session_token: 中文测试',
    'csrf_token: 中文测试',
    'oauth_token: 中文测试',
    'bot_token: 中文测试',
    'client_token: 中文测试',
    'private_token: 中文测试',
    'signing_token: 中文测试',
    'service_token: 中文测试',
    'personal_token: 中文测试',
    'authorization: 中文测试',
    'cookie: 中文测试',
    'Bearer abc123',
    'sk-abcdefghijk123',
    'ghp_abcdefghijk123',
    '-----BEGIN PRIVATE KEY-----',
    '0123456789abcdef0123456789abcdef0123456789abcdef',
    'https://user:pass@example.com/db',
    'https://user:p:a:s@example.com/db',
    `https://user:${'p'.repeat(300)}@example.com/db`,
    'ｔｏｋｅｎ：ａｂｃ１２３',
    'to\u200bken: abc123',
    'to\u034fken: abc123',
    'to\u3164ken: abc123',
    'to\ufe0fken: abc123',
  ]) {
    assert.equal(blockedText(blocked), true, `expected blocked: ${blocked}`)
  }

  // Linear-time guards: colon-heavy URLs, repeated safe tokens, and long internal whitespace lines.
  const start = performance.now()
  assert.equal(blockedText('https://' + 'a:'.repeat(30000)), false)
  assert.equal(blockedText('a://b:'.repeat(15000)), false)
  assert.equal(blockedText('{token: 颜色}'.repeat(5000)), false)
  assert.equal(blockedText('token: 颜色\nother: value\n'.repeat(2500)), false)
  assert.equal(blockedText('token: 颜色\n颜色' + ' '.repeat(30000) + '颜色'), false)
  assert.equal(blockedText('token: 颜色\na' + ' '.repeat(30000) + 'x'), true)
  assert.equal(blockedText('token: 颜色\na' + ' '.repeat(30000) + ': x'), false)
  assert.ok(performance.now() - start < 250)

  // End-to-end check: multiline/padded/mixed/array/YAML credential values never reach model providers.
  const f = fixture(t)
  await f.configure(['embedding'])
  const sneaky = [
    '{"token":\n "testValue123"}',
    '{"token"\n: "testValue123"}',
    'token:\n  testValue123',
    'token:\n\n  testValue123',
    'token:\n  # comment\n  testValue123',
    'token:\n# comment\n  testValue123',
    'token:\n# 配置说明\n  testValue123',
    'token:\n  # 配置说明\n  testValue123',
    'token: # 配置说明\n  testValue123',
    'token: 配置说明\n  testValue123',
    'token: 颜色} testValue123',
    'note: 颜色 {\rtoken: 颜色} testValue123',
    'note: 颜色 {\u0085token: 颜色} testValue123',
    'note: 颜色 {\u2028token: 颜色} testValue123',
    'note: 颜色 {\u2029token: 颜色} testValue123',
    'note: 颜色 {\vtoken: 颜色} testValue123',
    'note: 颜色 {\ftoken: 颜色} testValue123',
    'note: { token\n: 颜色} testValue123',
    'note: { token\r: 颜色} testValue123',
    'note: { token\u2028: 颜色} testValue123',
    'token\u001c: testValue123',
    'token\u001d: testValue123',
    'token\u001e: testValue123',
    'token\u0085: testValue123',
    '? token\u0085: testValue123',
    'api_key\u001c: testValue123',
    'api_key\u001d: testValue123',
    'api_key\u001e: testValue123',
    'api_key\u0085: testValue123',
    '? api_key\u0085: testValue123',
    'token: 颜色\u2028other:\u2028testValue123',
    'token: 颜色\nother:\u2028testValue123',
    'token: "颜色\\\u200b"',
    'token: ["颜色\\\u200b"]',
    'token: "颜色\\\n颜色"',
    'token: ["颜色\\\n颜色"]',
    'token=""testValue123',
    'token="颜色"testValue123',
    'token=""-testValue123',
    'token=""_testValue123',
    'token=[].testValue123',
    'token="颜色"/testValue123',
    'token="",testValue123',
    'token=""}testValue123',
    'token: "",testValue123',
    'token: ""}testValue123',
    'token=[]testValue123',
    'token=[];testValue123',
    'token=[])testValue123',
    'token={} testValue123',
    'token=[]\ttestValue123',
    '{ token=}testValue123; }',
    '{ token=颜色}testValue123; }',
    'token: {}testValue123',
    '{"token": "颜色＂testValue123"}',
    JSON.stringify({ token: '颜色＼"testValue123' }),
    'token: [颜色, # 配置说明 ]\n  testValue123\n]',
    '{\n  token: 颜色\n  testValue123\n}',
    'token:\n- testValue123',
    'token:\n# 配置说明\n- testValue123',
    'token:\n- 颜色\n-\n  testValue123',
    '{\n  "token": 颜色\n  testValue123\n}',
    "{\n  'token': 颜色\n  testValue123\n}",
    'note: 颜色 [\ntoken: 颜色, testValue123',
    'token\ufe55testValue123',
    'token\ufe66testValue123',
    'token:\n  >\n    testValue123',
    "token: '中文''testValue123'",
    "token: '中文\\'testValue123'",
    "token: '中文\\''testValue123'",
    "token: ['中文\\''testValue123']",
    '{\n  token: 颜色\n  标识： testValue123\n}',
    '{\n  token: 颜色\n  标识:\u3000testValue123\n}',
    '{\n  token: 颜色\n  标识:\u200b testValue123\n}',
    'token: \u200b"颜色" testValue123',
    'token: \u200b[]testValue123',
    'token: \u200b"颜色"\n  testValue123',
    'token: 中文 testValue123',
    'token: "  testValue123  "',
    `token: "${' '.repeat(700)}testValue123"`,
    '"token": [\n  "颜色",\n  "testValue123"\n]',
    'token: 中文testValue123',
    `https://user:${'p'.repeat(300)}@example.com/db`,
  ]
  assert.equal(new Set(sneaky).size, sneaky.length)
  for (const [idx, body] of sneaky.entries()) {
    await f.service.create({ scope, id: 'sneaky-' + idx, draft: { title: '配置说明', body } })
  }
  await f.drain()
  const pre = await f.ai('status', { estimate: true })
  assert.equal(pre.counts.indexed, 0)
  assert.equal(pre.counts.unindexed, 0)
  assert.equal(pre.counts.sensitive, sneaky.length)
  assert.equal(pre.backfillEstimate.eligible, 0)
  assert.equal(f.calls.length, 0)
  await f.configure(['embedding'], true)
  await f.drain()
  assert.equal(f.calls.length, 0)
  for (const query of sneaky) {
    assert.equal((await f.service.list({ scope, query })).fallback, 'private')
  }
  assert.equal(f.calls.length, 0)
})

test('status counts, key rotation reconciliation, and dashboard polling keep skipped and backfill snapshots consistent', async (t) => {
  const f = fixture(t)
  await f.service.create({
    scope,
    id: 'normal-note',
    draft: { title: '常规记录', body: '每周五统一发版。' },
  })
  await f.service.create({
    scope,
    id: 'theme-note',
    draft: { title: 'Kettu 主题格式', body: '主题结构示例：{ token: 颜色}, 导入后生效。' },
  })
  await f.service.create({
    scope,
    id: 'secret-note',
    draft: { title: '接口凭据', body: 'API_KEY=must-stay-local' },
  })
  await f.service.create({
    scope,
    id: 'protected-note',
    draft: { title: '受保护记录', body: '仅本地保留。' },
  })
  const guardRef = f.service.manage('info', { scope, id: 'protected-note' }).item.ref
  f.service.manage('edit', { scope, ref: guardRef, changes: { protected: true } })

  // Enable cloud embedding with backfill -> theme-note and normal-note index, secret & protected skip.
  await f.configure(['embedding'], true)
  await f.drain()

  const st = await f.ai('status', { estimate: true })
  assert.equal(st.counts.total, 4)
  assert.equal(st.counts.indexed, 2)
  assert.equal(st.counts.unindexed, 0)
  assert.equal(st.counts.protected, 1)
  assert.equal(st.counts.sensitive, 1)
  assert.equal(st.counts.skipped, 2)
  assert.equal(st.backfillEstimate.eligible, 2)
  assert.equal(st.backfillEstimate.sensitive, 1)

  // manage('info') flags public pattern sensitive skip only while cloud embedding is selected.
  assert.equal(f.service.manage('info', { scope, id: 'secret-note' }).item.cloudSkipped, 'sensitive')
  assert.equal(f.service.manage('info', { scope, id: 'theme-note' }).item.cloudSkipped, undefined)
  assert.equal(f.service.manage('info', { scope, id: 'protected-note' }).item.cloudSkipped, undefined)

  // Key rotation matching an already-indexed record reconciles grants, summaries & counts without per-record oracle.
  const dir = mkdtempSync(join(tmpdir(), 'khm-rot-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const rotPath = join(dir, 'rot.db')
  const rot = fixture(t, { path: rotPath })
  await rot.configure(roles)
  await rot.service.create(automaticRecord('ordinary', '包含一段标识 rotKeyVal99 的发布规则。'))
  await rot.service.create({
    scope,
    id: 'peer-note',
    draft: { title: '配套说明', body: '用于对照测试的独立发布说明。' },
  })
  await rot.drain()
  const ordRow = rot.db.getRow('global', 'ordinary')
  const peerRow = rot.db.getRow('global', 'peer-note')
  // Seed an active summary, paired summary, a peer review report referencing ordinary, and an undo marker.
  rot.db.db
    .prepare("INSERT OR REPLACE INTO ai_auto(pk,peer,kind,detail,at,disabled) VALUES(?,?,'summary',?,100,0)")
    .run(ordRow.pk, ordRow.pk, JSON.stringify({ summary: '包含 rotKeyVal99 的摘要。' }))
  rot.db.db
    .prepare("INSERT OR REPLACE INTO ai_auto(pk,peer,kind,detail,at,disabled) VALUES(?,?,'summary',?,100,0)")
    .run(peerRow.pk, ordRow.pk, JSON.stringify({ summary: '关联 rotKeyVal99 的配对摘要。' }))
  rot.db.db
    .prepare("INSERT OR REPLACE INTO ai_auto(pk,peer,kind,detail,at,disabled) VALUES(?,?,'score','{}',100,1)")
    .run(ordRow.pk, ordRow.pk)
  rot.db.db
    .prepare('INSERT OR REPLACE INTO ai_reports(pk,version,report,at) VALUES(?,?,?,100)')
    .run(
      peerRow.pk,
      peerRow.version,
      JSON.stringify({
        importance: { score: 80, label: '高' },
        time: 'none',
        pairs: [
          {
            ref: { id: ordRow.id, pk: ordRow.pk, version: ordRow.version },
            relation: 'similar',
            confidence: 0.9,
          },
        ],
      }),
    )
  assert.equal((await rot.ai('status')).counts.indexed, 2)
  assert.equal(rot.service.getStatus().embeddedCount, 2)
  const beforeRot = await rot.ai('status')
  const embModel = beforeRot.models.find((m) => m.role === 'embedding')
  await rot.ai('connection', {
    role: 'embedding',
    connectionRevision: beforeRot.connectionRevision,
    url: embModel.url,
    model: embModel.model,
    limit: embModel.limit,
    apiKey: 'rotKeyVal99',
    reuse: false,
  })
  const afterRot = await rot.ai('status', { estimate: true })
  assert.equal(afterRot.counts.total, 2)
  assert.equal(afterRot.counts.indexed, 1)
  assert.equal(afterRot.counts.unindexed, 0)
  assert.equal(afterRot.counts.sensitive, 1)
  assert.equal(afterRot.counts.skipped, 1)
  assert.equal(afterRot.backfillEstimate.eligible, 1)
  assert.equal(afterRot.backfillEstimate.sensitive, 1)
  assert.equal(rot.service.getStatus().embeddedCount, 1)
  // Derived summaries involving the newly ineligible source are suppressed, while disabled=1 undo marker survives.
  const ctxText = JSON.stringify(rot.service.getSessionContext({ scope }))
  assert.doesNotMatch(ctxText, /包含 rotKeyVal99 的摘要|关联 rotKeyVal99 的配对摘要/)
  assert.equal(
    rot.db.db.prepare('SELECT count(*) AS n FROM ai_auto WHERE pk=? AND disabled=1').get(ordRow.pk).n,
    1,
  )
  // Surviving peer review reports must drop newly ineligible peers after key rotation.
  const revAfterRot = await rot.ai('review', { offset: 0, limit: 20 })
  const peerReview = revAfterRot.items.find((i) => i.ref.id === 'peer-note')
  assert.ok(peerReview)
  assert.equal(peerReview.pairs.length, 0)
  // Per-record info does NOT act as a configured-secret membership oracle.
  assert.equal(rot.service.manage('info', { scope, id: 'ordinary' }).item.cloudSkipped, undefined)
  rot.close()

  // In-flight search rechecks query against rotated provider keys before dispatching rerank.
  const rerankGate = Promise.withResolvers()
  const rrCalls = []
  const rr = fixture(t, {
    path: join(dir, 'rerank-rot.db'),
    provider: async (url, init) => {
      const body = JSON.parse(init.body)
      rrCalls.push({ url, body })
      if (url.endsWith('/embeddings') && body.input === 'delayedKey77') await rerankGate.promise
      return mockModels(url, init)
    },
  })
  await rr.configure(['embedding', 'rerank'])
  for (let i = 0; i < 4; i++) {
    await rr.service.create({
      scope,
      id: 'rr-' + i,
      draft: { title: '发布清单 ' + i, body: '说明常规版本发布流程 #' + i },
    })
  }
  await rr.drain()
  rrCalls.length = 0
  const searchInFlight = rr.service.list({ scope, query: 'delayedKey77' })
  await new Promise((r) => setImmediate(r))
  const rrSt = await rr.ai('status')
  const rrModel = rrSt.models.find((m) => m.role === 'rerank')
  await rr.ai('connection', {
    role: 'rerank',
    connectionRevision: rrSt.connectionRevision,
    url: rrModel.url,
    model: rrModel.model,
    limit: rrModel.limit,
    apiKey: 'delayedKey77',
    reuse: false,
  })
  rerankGate.resolve()
  const rrRes = await searchInFlight
  assert.equal(rrRes.rerankIssue, 'private')
  assert.ok(!rrCalls.some((c) => c.url.includes('rerank')))
  rr.close()

  // Restart with a changed env key reconciles grants/jobs/summaries at startup and blocks query preflight & similarity.
  const restartPath = join(dir, 'restart-key.db')
  const r1 = fixture(t, { path: restartPath })
  await r1.configure(['embedding'])
  await r1.service.create({
    scope,
    id: 'env-only',
    draft: { title: '环境密钥测试', body: '记录里包含 envRotSecret88 字段。' },
  })
  await r1.service.create({
    scope,
    id: 'sim-target',
    draft: { title: '完全不相关主题', body: '另一个文本内容用于测试向量相似性。' },
  })
  await r1.drain()
  // Give both rows identical normalized vectors so similarity would only come from vectors (not lexical overlap).
  const sameVec = r1.db.getRow('global', 'env-only').embedding
  r1.db.db.prepare('UPDATE memories SET embedding=? WHERE id=?').run(sameVec, 'sim-target')
  r1.close()

  const r2 = fixture(t, { path: restartPath, env: { ...modelEnv, AI_API_KEY: 'envRotSecret88' } })
  const r2Status = await r2.ai('status', { estimate: true })
  assert.equal(r2Status.counts.indexed, 1)
  assert.equal(r2Status.counts.sensitive, 1)
  assert.equal(r2Status.backfillEstimate.eligible, 1)
  // Similar items for sim-target must NOT include env-only via vector similarity after restart reconciliation.
  const sim = r2.service.similar({ scope, id: 'sim-target' })
  assert.ok(!sim.items.some((i) => i.id === 'env-only'))
  // If the only indexed item in a scope becomes ineligible on restart, search falls back to unindexed without calling provider.
  r2.db.db.prepare("DELETE FROM memories WHERE id='sim-target'").run()
  r2.db.db.prepare('DELETE FROM ai_allowed').run()
  r2.close()
  const r3 = fixture(t, { path: restartPath, env: { ...modelEnv, AI_API_KEY: 'envRotSecret88' } })
  const searchRes = await r3.service.list({ scope, query: '其他查询' })
  assert.equal(searchRes.fallback, 'unindexed')
  assert.equal(r3.calls.length, 0)
  // Pending reauthorization aligns both unindexed and pending counts even when queued jobs exist.
  await r3.service.create({ scope, id: 'normal-reauth', draft: { title: '普通', body: '用于待重授权计数对齐测试。' } })
  const reauthRow = r3.db.getRow('global', 'normal-reauth')
  const curRev = r3.db.db.prepare("SELECT revision FROM ai_policy WHERE scope_key='*'").get().revision
  r3.db.db
    .prepare("INSERT OR REPLACE INTO ai_jobs(pk,kind,version,revision,run_at,attempts) VALUES(?,'embedding',?,?,0,0)")
    .run(reauthRow.pk, reauthRow.version, curRev)
  r3.db.db.prepare("UPDATE ai_policy SET signature='stale' WHERE scope_key='*'").run()
  const reauthSt = await r3.ai('status', { estimate: true })
  assert.equal(reauthSt.policy.changed, true)
  assert.equal(reauthSt.counts.unindexed, reauthSt.backfillEstimate.unindexed)
  assert.equal(reauthSt.counts.unindexedPending, 0)
  assert.equal(reauthSt.backfillEstimate.pending, 0)
  r3.close()

  // Verify dashboard renders skipped breakdown in CN and EN on Usage and Features tabs.
  const { dashboard } = await import('../web/intelligence.js')
  const prevDoc = globalThis.document
  t.after(() => {
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  })
  const makeNode = (tag, text = '') => {
    const node = {
      tag,
      textContent: String(text),
      className: '',
      hidden: false,
      disabled: false,
      checked: false,
      value: '',
      children: [],
      dataset: {},
      isConnected: true,
      parentNode: null,
      attributes: new Map(),
      append(...items) {
        for (const item of items) {
          if (item && typeof item === 'object') item.parentNode = this
          this.children.push(item)
        }
      },
      prepend(...items) {
        for (const item of items) {
          if (item && typeof item === 'object') item.parentNode = this
          this.children.unshift(item)
        }
      },
      replaceChildren(...items) {
        this.children = []
        this.append(...items)
      },
      setAttribute(k, v) {
        this.attributes.set(k, String(v))
      },
      addEventListener() {},
      remove() {},
      querySelector() {
        return null
      },
      querySelectorAll() {
        return []
      },
    }
    return node
  }
  globalThis.document = {
    createElementNS: () => makeNode('svg'),
    createTextNode: (txt) => ({ textContent: String(txt) }),
  }
  const collectTexts = (node, out = []) => {
    if (!node) return out
    if (node.textContent) out.push(node.textContent)
    for (const c of node.children || []) collectTexts(c, out)
    return out
  }
  const renderTab = async (tab, trFn = (cn) => cn, overrides = {}) => {
    const root = makeNode('root')
    const inputs = []
    const buttons = []
    await dashboard({
      root,
      key: 'global',
      tr: trFn,
      tab,
      date: () => 'now',
      group: (p, cls) => {
        const n = makeNode('div')
        n.className = cls || ''
        p.append(n)
        return n
      },
      button: (p, label, fn) => {
        const b = makeNode('button', label)
        b.onclick = fn
        buttons.push(b)
        p.append(b)
        return b
      },
      input: (p, label, type, value = '') => {
        const i = makeNode('input')
        i.label = label
        i.type = type
        i.value = String(value ?? '')
        i.valueAsNumber = Number(value || 0)
        i.validity = { valid: true }
        i.reportValidity = () => true
        inputs.push(i)
        p.append(i)
        return i
      },
      add: (p, tag, text) => {
        const n = makeNode(tag, text)
        p.append(n)
        return n
      },
      run: (fn) => fn(),
      refresh: async () => {},
      ask: () => {},
      ignore: async () => {},
      call: (action, params) => f.ai(action, params),
      ...overrides,
    })
    return { texts: collectTexts(root), root, inputs, buttons }
  }

  const usageCn = await renderTab('usage')
  assert.ok(usageCn.texts.includes('已跳过 2 条（敏感过滤 1 / 受保护 1）'))
  const featuresCn = await renderTab('features')
  assert.ok(featuresCn.texts.some((txt) => txt.includes('已跳过 2 条（敏感过滤 1 / 受保护 1）')))

  const usageEn = await renderTab('usage', (_cn, en) => en)
  assert.ok(usageEn.texts.includes('Skipped 2 (sensitive 1 / protected 1)'))
  const featuresEn = await renderTab('features', (_cn, en) => en)
  assert.ok(featuresEn.texts.some((txt) => txt.includes('Skipped 2 (sensitive 1 / protected 1)')))

  // Polling during backfill estimation refreshes consistent snapshot (never mixes stale estimate with new counts).
  const timers = []
  t.mock.method(globalThis, 'setTimeout', (cb) => {
    timers.push(cb)
    return timers.length
  })
  t.mock.method(globalThis, 'clearTimeout', () => {})

  let pollPhase = 0
  const base = await f.ai('status', { estimate: true })
  const statusAt = (phase) => {
    if (phase === 0) {
      return {
        ...base,
        proof: 'proof-stable',
        queue: { pending: 1, failed: 0, retrying: 0 },
        counts: { ...base.counts, total: 4, indexed: 1, unindexed: 1, unindexedPending: 1, unindexedWaiting: 0, protected: 1, sensitive: 1, skipped: 2 },
        backfillEstimate: { ...base.backfillEstimate, eligible: 2, embedding: 1, unindexed: 1, pending: 1, waiting: 0, reusable: 0, sensitive: 1 },
      }
    }
    if (phase === 1) {
      // Normal indexing completion (same proof, embedding drops 1 -> 0).
      return {
        ...base,
        proof: 'proof-stable',
        queue: { pending: 1, failed: 0, retrying: 0 },
        counts: { ...base.counts, total: 4, indexed: 2, unindexed: 0, unindexedPending: 0, unindexedWaiting: 0, protected: 1, sensitive: 1, skipped: 2 },
        backfillEstimate: { ...base.backfillEstimate, eligible: 2, embedding: 0, unindexed: 0, pending: 0, waiting: 0, reusable: 0, sensitive: 1 },
      }
    }
    // Inventory changed (new proof, total 5, sensitive 2).
    return {
      ...base,
      proof: 'proof-changed',
      queue: { pending: 0, failed: 0, retrying: 0 },
      counts: { ...base.counts, total: 5, indexed: 2, unindexed: 0, unindexedPending: 0, unindexedWaiting: 0, protected: 1, sensitive: 2, skipped: 3 },
      backfillEstimate: { ...base.backfillEstimate, eligible: 2, embedding: 0, unindexed: 0, pending: 0, waiting: 0, reusable: 0, sensitive: 2 },
    }
  }
  const pollRes = await renderTab('features', (_cn, en) => en, {
    call: async (action, params = {}) => {
      if (action === 'status') {
        const s = statusAt(pollPhase)
        return params.estimate ? s : { ...s, backfillEstimate: undefined }
      }
      return {}
    },
    poll: async (action, params = {}) => {
      if (action === 'status') {
        const s = statusAt(pollPhase)
        return params.estimate ? s : { ...s, backfillEstimate: undefined }
      }
      return {}
    },
  })
  const backfillBox = pollRes.inputs.find((i) => i.type === 'checkbox')
  backfillBox.checked = true
  backfillBox.onchange()
  await new Promise((r) => setImmediate(r))
  assert.ok(collectTexts(pollRes.root).some((txt) => txt.includes('reusable vectors 1')))

  // Poll phase 1: indexing completed -> estimate automatically refreshes to reusable vectors 2!
  pollPhase = 1
  await timers.shift()()
  await new Promise((r) => setImmediate(r))
  assert.equal(backfillBox.checked, true)
  assert.ok(collectTexts(pollRes.root).some((txt) => txt.includes('reusable vectors 2')))

  // Poll phase 2: inventory changed (proof changed) -> backfill unchecks cleanly instead of showing mixed counts!
  pollPhase = 2
  await timers.shift()()
  await new Promise((r) => setImmediate(r))
  assert.equal(backfillBox.checked, false)
  assert.ok(!collectTexts(pollRes.root).some((txt) => txt.includes('All scopes total 5 · eligible 2')))

  // Race regression: an in-flight estimate superseded by a newer poll (which stops polling) must not commit stale data.
  pollPhase = 0
  const raceGate = Promise.withResolvers()
  let raceEstimateCalls = 0
  const raceRes = await renderTab('features', (_cn, en) => en, {
    call: async (action, params = {}) => {
      if (action === 'status') {
        if (params.estimate) {
          raceEstimateCalls++
          if (raceEstimateCalls === 1) return raceGate.promise
          return statusAt(pollPhase)
        }
        return { ...statusAt(pollPhase), backfillEstimate: undefined }
      }
      return {}
    },
    poll: async (action, params = {}) => {
      if (action === 'status') {
        const s = statusAt(pollPhase)
        return params.estimate ? s : { ...s, backfillEstimate: undefined }
      }
      return {}
    },
  })
  const raceBox = raceRes.inputs.find((i) => i.type === 'checkbox')
  const raceSave = raceRes.buttons.find((b) => b.textContent === 'Save settings')
  // 1. Start estimate (in-flight on phase 0, total 4).
  raceBox.checked = true
  raceBox.onchange()
  await new Promise((r) => setImmediate(r))
  // 2. Newer poll arrives (phase 2, total 5, queue.pending 0 -> polling stops!).
  pollPhase = 2
  await timers.shift()()
  await new Promise((r) => setImmediate(r))
  // 3. Stale phase-0 estimate resolves -> MUST trigger re-fetch and reject/uncheck on proof mismatch!
  raceGate.resolve(statusAt(0))
  await new Promise((r) => setImmediate(r))
  await new Promise((r) => setImmediate(r))
  assert.equal(raceBox.checked, false)
  assert.equal(raceSave.disabled, true)
  assert.ok(!collectTexts(raceRes.root).some((txt) => txt.includes('All scopes total 4 · eligible 2')))

  // In Basic mode, manage('info') omits cloudSkipped and Usage omits skipped caption.
  await f.configure([])
  assert.equal(f.service.manage('info', { scope, id: 'secret-note' }).item.cloudSkipped, undefined)
  const basicUsage = await renderTab('usage')
  assert.ok(!basicUsage.texts.some((txt) => txt.includes('已跳过')))
  assert.ok(basicUsage.texts.some((txt) => txt.includes('已缓存 2 条')))
})
