import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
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
  const config = { apiToken: token, ai: modelConfig(env), maxRevisionsPerEntry: 30 }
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
    [false, false, false],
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
  assert.equal((await f.ai('status')).queue.pending, 2)
  assert.equal(f.service.getSessionContext({ scope }).total, 4)
  assert.equal(f.calls.length, 0)
  await f.drain()
  assert.equal(f.calls.length, 2)
  assert.doesNotMatch(JSON.stringify(f.calls), /周三|secret-value/)
  assert.deepEqual((await f.ai('review')).items[0].pairs, [])
  assert.equal((await f.service.list({ scope, query: 'release-fri' })).fallback, 'exact')
  assert.equal((await f.service.list({ scope, query: 'API_KEY=abc' })).fallback, 'private')
  assert.equal((await f.service.list({ scope: project, query: '发布' })).mode, 'keyword')
  assert.equal(f.calls.length, 2)
  assert.equal((await f.service.list({ scope, query: modelEnv.AI_API_KEY })).fallback, 'private')
  assert.equal(f.calls.length, 2)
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
  assert.equal(f.calls.length, 4)
  assert.ok(
    f.calls.every((c) => !c.params.messages && Object.keys(c.params.questions || {}).length <= 11),
  )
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
  assert.equal(f.calls.length, 6)
  assert.ok(f.calls[4].url.endsWith('/chat/completions'))
  assert.ok(f.calls[5].params.questions.complete)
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
  assert.equal(resumed.calls.length, 2)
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
  assert.equal(f.calls.length, 2)
  assert.deepEqual(f.calls[1].params.state.candidates, {})
  for (const query of secrets)
    assert.equal((await f.service.list({ scope, query })).fallback, 'private')
  assert.equal(f.calls.length, 2)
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
  assert.equal((await f.ai('status')).queue.pending, 4)
  await f.drain()
  assert.equal(f.calls.length, 4)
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
  await f.configure(['decision'])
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
  assert.equal((await f.ai('status')).queue.pending, 2)
  await f.configure(roles, true)
  assert.ok((await f.ai('status')).policy.paused)
  assert.equal(await f.service.ai.tick(), false)
  await f.ai('pause', { paused: false, revision: 2 })
  await f.drain()
  assert.equal(f.calls.length, 2)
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
    await f.configure(['decision'])
    for (let i = 0; i < 70; i++) {
      await f.service.create({
        scope,
        id: 'm' + i,
        draft: { title: '发布记录', body: i === 1 ? '生产发布计划，标记为私有' : '生产发布计划' },
      })
    }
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
