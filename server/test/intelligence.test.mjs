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
import { verifyDraft } from '../src/judgment.mjs'
import { modelEnv, mockModels, scope, samples } from './mock-models.mjs'

const project = { layer: 'project', projectKey: 'review' }
function fixture(
  t,
  { env = modelEnv, provider = mockModels, path = ':memory:', token = 'sample-auth' } = {},
) {
  let time = 1800000000000
  const db = new MemoryDatabase(path)
  const calls = []
  const config = { dbPath: path, apiToken: token, ai: modelConfig(env), maxRevisionsPerEntry: 30 }
  const service = new HybridMemoryService({
    config,
    db,
    now: () => time,
    fetchImpl: (url, init) => {
      calls.push({ url, params: JSON.parse(init.body) })
      assert.equal(init.redirect, 'error')
      return provider(url, init)
    },
  })
  const ai = (action, data = {}) => service.intelligent(action, { scope, ...data })
  const configure = async (selected = roles, backfill = false) => {
    const { proof, policy } = await ai('status')
    return ai('configure', { proof, revision: policy.revision, roles: selected, backfill })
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
    f.ai('configure', { proof: before.proof, revision: 0, roles, backfill: true }),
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

test('only new, non-sensitive, in-scope content can be queued or used as a peer', async (t) => {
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
  assert.equal((await f.ai('status')).queue.pending, 3)
  assert.equal(f.service.getSessionContext({ scope }).total, 4)
  assert.equal(f.calls.length, 0)
  await f.drain()
  assert.equal(f.calls.length, 4)
  assert.doesNotMatch(JSON.stringify(f.calls), /周三|secret-value/)
  assert.deepEqual((await f.ai('review')).items[0].pairs, [])
  assert.equal((await f.service.list({ scope, query: 'release-fri' })).fallback, 'exact')
  assert.equal((await f.service.list({ scope, query: 'API_KEY=abc' })).fallback, 'private')
  assert.equal((await f.service.list({ scope: project, query: '发布' })).mode, 'keyword')
  assert.equal(f.calls.length, 4)
  assert.equal((await f.service.list({ scope, query: modelEnv.AI_API_KEY })).fallback, 'private')
  assert.equal(f.calls.length, 4)
  assert.deepEqual(
    (await f.service.list({ scope, query: '上线日期' })).items.map((r) => r.id),
    ['release-fri'],
  )
  assert.equal(f.service.getStatus().embeddedCount, 1)
  await f.configure([])
  assert.equal((await f.service.list({ scope, query: '上线日期' })).total, 0)
  await f.ai('clearVectors', { revision: 2 })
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
  await f.ai('pause', { revision: 1, paused: true })
  f.advance(31000)
  assert.equal(await f.service.ai.tick(), false)
  await f.ai('pause', { revision: 1, paused: false })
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

test('slow query aborts at 500ms, shape mismatch returns keywords, session context stays synchronous', async (t) => {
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
  await f.ai('pause', { paused: true, revision: 1 })
  await f.service.create(samples[0])
  const before = await f.ai('status')
  await assert.rejects(
    f.ai('configure', { roles, proof: before.proof, revision: 1, backfill: 'false' }),
    { code: 'invalid_params' },
  )
  assert.equal((await f.ai('status')).queue.pending, 3)
  await f.configure(roles, true)
  assert.ok((await f.ai('status')).policy.paused)
  assert.equal(await f.service.ai.tick(), false)
  await f.ai('pause', { paused: false, revision: 2 })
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
    f.ai('configure', { revision: 0, roles, backfill: true, proof: before.proof }),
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
  await f.ai('clearVectors', { revision: 2 })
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
  await f.ai('retry', { revision: 1 })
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

test('editing an active endpoint invalidates exactly the affected authorizations, even after revert', async (t) => {
  const f = fixture(t)
  await f.configure(['embedding', 'chat'])
  const p = await f.ai('status', { scope: project })
  await f.ai('configure', { scope: project, revision: 0, proof: p.proof, roles: ['embedding'] })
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
  assert.deepEqual((await f.ai('status', { scope: project })).policy.enabled, ['embedding'])
  await change({ reset: true })
  assert.deepEqual((await f.ai('status')).policy.enabled, [])
  assert.deepEqual((await f.configure(['embedding', 'chat'])).policy.enabled, ['embedding', 'chat'])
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
  f.db.db.exec('ALTER TABLE ai_allowed DROP COLUMN extras')
  f.close()
  const b = fixture(t, { path })
  assert.deepEqual((await b.ai('status')).policy.enabled, ['embedding', 'decision'])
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
  assert.equal((await f.ai('optimizations', { scope: project })).total, 0)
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
    if (action === 'pause') await f.ai('pause', { revision: 1, paused: true })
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
  assert.equal(chats.length, 1)
  assert.doesNotMatch(JSON.stringify(chats), /旧配置|另一个项目/)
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
  assert.equal(history.eligible, 4)
  assert.equal(history.embedding, 3)
  assert.equal(history.chat, 2)
  assert.ok(history.embeddingInput >= 1900)
  assert.doesNotMatch(
    JSON.stringify(status),
    /演示正文|example|dummy-key|sample-auth|本地记录|已移除|生产发布计划/,
  )
  const forecast = estimateUsage(roles, { history, searches: 30 })
  assert.equal(forecast.rerank.calls, 0)
  assert.equal(forecast.decision.calls, 6)
  assert.equal(forecast.chat.calls, 2)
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
    await f.ai('pause', { paused: true, revision: 1 })
    await setLimit(2)
    assert.equal(await f.service.ai.tick(), false)
    await f.ai('pause', { paused: false, revision: 1 })
    await f.drain()
    const status = await f.ai('status')
    assert.equal(status.queue.pending, 0)
    assert.equal(status.usage.find((u) => u.role === role).calls, 2)
    assert.equal(status.policy.revision, 1)
  }
})
