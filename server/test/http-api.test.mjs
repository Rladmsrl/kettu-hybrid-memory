import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { loadConfig } from '../src/config.mjs'
import { MemoryDatabase } from '../src/db.mjs'
import { createEmbeddingClient } from '../src/embeddings.mjs'
import { createMemoryHttpServer } from '../src/http.mjs'
import { HybridMemoryService } from '../src/service.mjs'

async function startTestServer(token = 'super-secret-token') {
  const config = loadConfig({
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    apiToken: token,
    embeddingMode: 'off',
    embeddingApiKey: '',
  })
  const db = new MemoryDatabase(':memory:')
  const embeddings = createEmbeddingClient(config.embedding)
  const service = new HybridMemoryService({ db, embeddings, config })
  const server = createMemoryHttpServer({ service, config })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    service,
    baseUrl: `http://127.0.0.1:${port}`,
    token,
    close: async () => {
      await new Promise((resolve) => server.close(resolve))
      db.close()
    },
  }
}

/**
 * Loads plugin/script.js into an isolated VM simulating Kettu's Tier 2 QuickJS sandbox API.
 */
function loadKettuPluginSandbox({
  serverUrl,
  apiToken,
  mockFetch,
  compose,
  appLocale,
  failStatusSet = false,
  withConsole = true,
}) {
  const listeners = new Map()
  const storage = new Map()
  const refreshedViews = []
  let randomSeq = 0
  let lastStatus = null
  const kettu = {
    on(event, fn) {
      listeners.set(event, fn)
      return () => listeners.delete(event)
    },
    async call(name, ...args) {
      if (name === 'ui.compose' && compose) return compose(JSON.parse(JSON.stringify(args[0])))
      if (name === 'app.locale') {
        if (appLocale !== undefined) return appLocale
        throw new Error('app.locale not configured')
      }
      if (name === 'settings.get') {
        if (args[0] === 'serverUrl') return serverUrl
        throw new Error(`Unknown setting: ${args[0]}`)
      }
      if (name === 'settings.secret') {
        if (args[0] === 'apiToken') return apiToken
        throw new Error(`Unknown secret: ${args[0]}`)
      }
      if (name === 'status.set') {
        if (failStatusSet) throw new Error('status.set rejected')
        lastStatus = args[0]
        return null
      }
      if (name === 'storage.get') {
        return storage.has(args[0]) ? JSON.parse(JSON.stringify(storage.get(args[0]))) : null
      }
      if (name === 'storage.set') {
        storage.set(args[0], JSON.parse(JSON.stringify(args[1])))
        return null
      }
      if (name === 'storage.delete') {
        storage.delete(args[0])
        return null
      }
      if (name === 'random.bytes') {
        randomSeq++
        return `rand${randomSeq}abcdef0123456789`.slice(0, Math.max(8, (args[0] || 8) * 2))
      }
      if (name === 'views.refresh') {
        refreshedViews.push(args[0]?.view || '*')
        return null
      }
      if (name === 'network.fetch') {
        if (mockFetch) return mockFetch(...args)
        const [url, init = {}] = args
        const res = await fetch(url, {
          method: init.method || 'GET',
          headers: init.headers || {},
          body: init.body,
          signal: init.timeoutMs ? AbortSignal.timeout(init.timeoutMs) : undefined,
        })
        const headers = {}
        res.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v
        })
        return {
          status: res.status,
          headers,
          body: await res.text(),
        }
      }
      throw new Error(`Unsupported kettu.call: ${name}`)
    },
  }

  const scriptPath = path.resolve(process.cwd(), 'plugin/script.js')
  const code = fs.readFileSync(scriptPath, 'utf8')
  const ctx = vm.createContext({
    kettu,
    ...(withConsole ? { console } : {}),
    module: { exports: {} },
    exports: {},
    setTimeout,
    clearTimeout,
  })
  vm.runInContext(code, ctx, { filename: 'plugin/script.js' })

  return {
    emit: async (event, payload) => {
      const fn = listeners.get(event)
      if (!fn) throw new Error(`No listener registered for ${event}`)
      const out = await fn(payload)
      return out === undefined ? undefined : JSON.parse(JSON.stringify(out))
    },
    getStatusBanner: () => lastStatus,
    storage,
    listeners,
    getRefreshedViews: () => [...refreshedViews],
  }
}

test('HTTP auth enforcement and full 7-hook Kettu plugin sandbox end-to-end flow', async () => {
  const srv = await startTestServer('tok-123')
  try {
    // Unauthenticated request fails with 401
    const unauth = await fetch(`${srv.baseUrl}/v1/status`)
    assert.equal(unauth.status, 401)

    // Wrong token via plugin returns auth_failed
    const badPlugin = loadKettuPluginSandbox({ serverUrl: srv.baseUrl, apiToken: 'wrong' })
    const badStatus = await badPlugin.emit('memory.getStatus', {})
    assert.equal(badStatus.healthy, false)
    const badCreate = await badPlugin.emit('memory.create', {
      scope: { layer: 'global' },
      draft: { title: 'Test', description: '', body: 'Hi' },
      source: { agentId: null, sessionId: null },
    })
    assert.equal(badCreate.ok, false)
    assert.equal(badCreate.code, 'auth_failed')

    // Valid plugin executes all 7 memory.* hooks + Trash view restore/purge
    const plugin = loadKettuPluginSandbox({ serverUrl: srv.baseUrl, apiToken: srv.token })

    const st = await plugin.emit('memory.getStatus', {})
    assert.equal(st.healthy, true)
    assert.deepEqual(st.counts, { global: 0, project: 0, bot: 0 })
    assert.match(plugin.getStatusBanner(), /关键词搜索 · 暂无记忆/)

    const scope = { layer: 'project', projectKey: 'sample-library', projectName: 'sample-library' }
    const created = await plugin.emit('memory.create', {
      scope,
      draft: {
        title: '示例图书整理流程',
        description: '简体版和繁体版图书整理',
        body: '先核对书名，再按版本分类。',
      },
      source: { agentId: 'test-agent-b', sessionId: 'sess-1' },
    })
    assert.equal(created.ok, true)
    const id = created.entry.id

    const got = await plugin.emit('memory.get', { scope, id })
    assert.equal(got.title, '示例图书整理流程')

    const ctx = await plugin.emit('memory.getSessionContext', {
      scope,
      maxBytes: 4096,
      projectName: 'sample-library',
    })
    assert.equal(ctx.kind, 'entries')
    assert.equal(ctx.entries.length, 1)
    assert.equal(ctx.entries[0].id, id)

    const listed = await plugin.emit('memory.list', {
      scope,
      query: '繁体版',
      offset: 0,
      limit: 20,
    })
    assert.equal(listed.items.length, 1)
    assert.equal(listed.items[0].id, id)

    const updated = await plugin.emit('memory.update', {
      scope,
      id,
      draft: {
        title: '示例图书整理流程（已更新）',
        description: '简体版和繁体版图书整理',
        body: '已更新说明。',
      },
      source: { agentId: 'test-agent-b', sessionId: 'sess-2' },
    })
    assert.equal(updated.ok, true)
    assert.equal(updated.entry.title, '示例图书整理流程（已更新）')

    // Soft-delete -> appears in Kettu plugin Trash view -> Restore -> active again -> Delete -> Purge
    const deleted = await plugin.emit('memory.delete', { scope, id })
    assert.deepEqual(deleted, { ok: true, deleted: true })

    const trashView = await plugin.emit('view.data', { view: 'trash', locale: 'zh-CN' })
    assert.equal(trashView.rows.length, 1)
    assert.equal(trashView.rows[0].title, '示例图书整理流程（已更新）')

    const restoreAction = await plugin.emit('view.action', {
      view: 'trash',
      action: trashView.rows[0].actions[0].id,
      locale: 'zh-CN',
    })
    assert.ok(restoreAction.notice.includes('已恢复'))

    const gotAgain = await plugin.emit('memory.get', { scope, id })
    assert.equal(gotAgain.id, id)

    // Delete & permanently purge
    await plugin.emit('memory.delete', { scope, id })
    const trashView2 = await plugin.emit('view.data', { view: 'trash', locale: 'zh-CN' })
    const purgeAction = await plugin.emit('view.action', {
      view: 'trash',
      action: trashView2.rows[0].actions[1].id,
      locale: 'zh-CN',
    })
    assert.ok(purgeAction.notice.includes('永久清除'))

    const trashView3 = await plugin.emit('view.data', { view: 'trash', locale: 'zh-CN' })
    assert.equal(trashView3.rows.length, 0)
  } finally {
    await srv.close()
  }
})

test('trash actions resist separator collisions, stale deletes and replay over HTTP', async (t) => {
  const srv = await startTestServer()
  t.after(srv.close)
  const { emit } = loadKettuPluginSandbox({ serverUrl: srv.baseUrl, apiToken: srv.token })
  const make = async (projectKey, id, title) => {
    const scope = { layer: 'project', projectKey }
    assert.equal((await emit('memory.create', { scope, id, draft: { title } })).ok, true)
    await emit('memory.delete', { scope, id })
    return { scope, id }
  }
  const a = await make('team::sub', 'note', 'A')
  await make('team', 'sub::note', 'B')
  await make('键'.repeat(200), 'a'.repeat(128), 'C')
  const view = () => emit('view.data', { view: 'trash' })
  const act = (action) => emit('view.action', { view: 'trash', action })
  const { rows } = await view()
  const actions = rows.flatMap((row) => row.actions.map((action) => action.id))
  assert.equal(new Set(actions).size, 6)
  assert.ok(actions.every((x) => /^[A-Za-z0-9_.:-]{1,64}$/.test(x)))
  const [restore, purge] = rows.find((x) => x.title === 'A').actions
  assert.ok((await act(restore.id)).notice)
  assert.ok((await act(purge.id)).error)
  await emit('memory.delete', a)
  assert.ok((await act(purge.id)).error)
  assert.ok((await act('purge:project:team::sub::note')).error)
  const fresh = (await view()).rows.find((x) => x.title === 'A').actions[1].id
  const results = await Promise.all([act(fresh), act(fresh)])
  assert.equal(results.filter((x) => x.notice).length, 1)
  assert.deepEqual((await view()).rows.map((x) => x.title).sort(), ['B', 'C'])
  const response = await fetch(
    srv.baseUrl + '/v1/revisions?scopeKey=project%3Ateam%3A%3Asub&id=note',
    {
      headers: { authorization: 'Bearer ' + srv.token },
    },
  )
  assert.deepEqual(await response.json(), { revisions: [] })
})

test('trash navigation reaches all 101 items with equal deletion timestamps', async (t) => {
  const srv = await startTestServer()
  t.after(srv.close)
  const { emit } = loadKettuPluginSandbox({ serverUrl: srv.baseUrl, apiToken: srv.token })
  const entries = Array.from({ length: 101 }, (_, i) => ({
    scope: { layer: 'global' },
    id: 'n' + i,
    title: 'item ' + i,
    deletedAt: 123,
  }))
  assert.equal((await srv.service.importEntries(entries)).created, 101)
  let request = { view: 'trash' }
  const ids = new Set()
  for (let i = 0; i < 5; i++) {
    const page = await emit('view.data', request)
    assert.match(page.scope[0], /101/)
    if (i > 0) assert.ok(page.actions.find((x) => x.id === 'prev'))
    for (const row of page.rows) ids.add(row.id)
    request = page.actions.find((x) => x.id === 'next')?.open
  }
  assert.equal(request, undefined)
  assert.equal(ids.size, 101)
})

test('plugin rejects empty health, false purge success, and remote HTTP before sending a secret', async () => {
  let calls = 0
  const mockFetch = async (url) => {
    calls++
    return { status: 200, body: url.endsWith('/purge') ? '{"ok":true,"purged":false}' : '{}' }
  }
  const plugin = loadKettuPluginSandbox({
    serverUrl: 'http://127.0.0.1:8787',
    apiToken: 'test',
    mockFetch,
  })
  assert.equal((await plugin.emit('memory.getStatus')).healthy, false)
  assert.ok(
    (await plugin.emit('view.action', { view: 'trash', action: 'purge:' + 'a'.repeat(32) })).error,
  )
  const insecure = loadKettuPluginSandbox({
    serverUrl: 'http://example.org',
    apiToken: 'test',
    mockFetch,
  })
  assert.equal((await insecure.emit('memory.getStatus')).healthy, false)
  assert.equal(calls, 2)
})

test('management resources are static and scope and similarity endpoints need a token', async (t) => {
  const srv = await startTestServer()
  t.after(srv.close)
  const home = await fetch(srv.baseUrl)
  assert.match(home.headers.get('content-security-policy'), /frame-ancestors 'none'/)
  assert.match(await home.text(), /Kettu Hybrid Memory/)
  for (const [url, method] of [
    ['/v1/scopes', 'GET'],
    ['/v1/memory/similar', 'POST'],
  ])
    assert.equal((await fetch(srv.baseUrl + url, { method })).status, 401)
  const scope = { layer: 'bot', botId: 'B' }
  for (const id of ['one', 'two']) await srv.service.create({ scope, id, draft: { title: 'text' } })
  const headers = { authorization: 'Bearer ' + srv.token }
  const scopes = await fetch(srv.baseUrl + '/v1/scopes', { headers })
  assert.deepEqual((await scopes.json()).scopes, ['bot:B'])
  const result = await fetch(srv.baseUrl + '/v1/memory/similar', {
    method: 'POST',
    headers,
    body: JSON.stringify({ scope, id: 'one' }),
  })
  assert.deepEqual(
    (await result.json()).items.map((x) => x.id),
    ['two'],
  )
})

test('plugin diagnoses setup, HTTP 401, timeout, old server and vector fallback without reflecting secrets', async () => {
  const base = { healthy: true, summary: 'private', counts: { global: 1, project: 0, bot: 0 } }
  for (const [url, response, payload, match] of [
    ['', null, {}, /填写服务地址和 API 令牌/],
    ['local', { status: 401, body: 'private' }, {}, /核对 API 令牌/],
    ['local', null, {}, /连接超时/],
    ['local', { status: 200, body: JSON.stringify(base) }, {}, /0\.2\.x.*0\.2\.2/],
    [
      'local',
      { status: 200, body: JSON.stringify({ ...base, version: '0.2.1', apiVersion: 1 }) },
      {},
      /v0\.2\.1 · 关键词搜索 · 1 条记忆 · 升级服务端至 0\.2\.2 可用自动整理/,
    ],
    [
      'local',
      {
        status: 200,
        body: JSON.stringify({
          ...base,
          apiVersion: 1,
          version: '0.2.0',
          embeddingState: 'degraded',
          embeddingEnabled: true,
          embeddedCount: 0,
        }),
      },
      {},
      /语义搜索异常，已回退关键词 · 1 条记忆/,
    ],
    [
      'local',
      {
        status: 200,
        body: JSON.stringify({
          ...base,
          counts: { global: 18, project: 0, bot: 0 },
          apiVersion: 1,
          version: '0.2.2',
          embeddingState: 'ready',
          embeddingEnabled: true,
          embeddedCount: 0,
        }),
      },
      {},
      /^v0\.2\.2 · 语义搜索可用 · 18 条记忆（已索引 0 条）$/,
    ],
    [
      'local',
      {
        status: 200,
        body: JSON.stringify({
          ...base,
          counts: { global: 18, project: 0, bot: 0 },
          apiVersion: 1,
          version: '0.2.2',
          embeddingState: 'missing_key',
          embeddingEnabled: true,
          embeddedCount: 0,
        }),
      },
      {},
      /^v0\.2\.2 · 语义搜索配置异常，已回退关键词 · 18 条记忆$/,
    ],
    [
      'local',
      {
        status: 200,
        body: JSON.stringify({
          ...base,
          apiVersion: 1,
          version: '0.2.4',
          embeddingState: 'needs_consent',
          embeddingEnabled: true,
          localSemantic: { state: 'ready', indexed: 1 },
        }),
      },
      {},
      /语义搜索待确认，已回退本地语义/,
    ],
    [
      'local',
      {
        status: 200,
        body: JSON.stringify({
          ...base,
          counts: { global: 18, project: 0, bot: 0 },
          apiVersion: 1,
          version: '0.2.2',
          embeddingState: 'ready',
          embeddingEnabled: true,
          embeddedCount: 0,
        }),
      },
      { locale: 'en-US' },
      /^v0\.2\.2 · Semantic ready · 18 memories \(0 indexed\)$/,
    ],
  ]) {
    const plugin = loadKettuPluginSandbox({
      serverUrl: url && 'http://127.0.0.1:1234',
      apiToken: 'private',
      mockFetch: async () => {
        if (!response) throw new Error('timeout private')
        return response
      },
    })
    await plugin.emit('settings.changed', payload)
    assert.match(plugin.getStatusBanner(), match)
    assert.doesNotMatch(plugin.getStatusBanner(), /private/)
  }

  const pluginEn = loadKettuPluginSandbox({
    serverUrl: 'http://127.0.0.1:1234',
    apiToken: 'private',
    appLocale: 'en-US',
    mockFetch: async (url) => {
      if (url.endsWith('/v1/memory/status')) {
        return {
          status: 200,
          body: JSON.stringify({
            ...base,
            counts: { global: 18, project: 0, bot: 0 },
            apiVersion: 1,
            version: '0.2.2',
            embeddingState: 'ready',
            embeddingEnabled: true,
            embeddedCount: 0,
          }),
        }
      }
      return { status: 200, body: JSON.stringify({ items: [], total: 0, hasMore: false }) }
    },
  })
  await pluginEn.emit('memory.getStatus', {})
  assert.equal(
    pluginEn.getStatusBanner(),
    'v0.2.2 · Semantic ready · 18 memories (0 indexed)',
  )
  await pluginEn.emit('app.locale', { locale: 'zh-CN' })
  assert.equal(
    pluginEn.getStatusBanner(),
    'v0.2.2 · 语义搜索可用 · 18 条记忆（已索引 0 条）',
  )

  const pluginView = loadKettuPluginSandbox({
    serverUrl: 'http://127.0.0.1:1234',
    apiToken: 'private',
    mockFetch: async (url) => {
      if (url.endsWith('/v1/memory/status')) {
        return {
          status: 200,
          body: JSON.stringify({
            ...base,
            counts: { global: 18, project: 0, bot: 0 },
            apiVersion: 1,
            version: '0.2.2',
            embeddingState: 'ready',
            embeddingEnabled: true,
            embeddedCount: 3,
          }),
        }
      }
      return { status: 200, body: JSON.stringify({ items: [], total: 0, hasMore: false }) }
    },
  })
  assert.equal(pluginView.getStatusBanner(), null)
  await pluginView.emit('view.data', { view: 'trash', locale: 'zh-CN' })
  assert.equal(
    pluginView.getStatusBanner(),
    'v0.2.2 · 语义搜索可用 · 18 条记忆（已索引 3 条）',
  )

  // Bare QuickJS without console global does not throw when status.set fails.
  const barePlugin = loadKettuPluginSandbox({
    serverUrl: 'http://127.0.0.1:1234',
    apiToken: 'private',
    failStatusSet: true,
    withConsole: false,
    mockFetch: async () => ({
      status: 200,
      body: JSON.stringify({
        ...base,
        apiVersion: 1,
        version: '0.2.3',
        embeddingState: 'timeout',
        embeddingEnabled: true,
        embeddedCount: 0,
      }),
    }),
  })
  const bareOut = await barePlugin.emit('memory.getStatus', {})
  assert.match(bareOut.summary, /语义搜索异常，已回退关键词/)

  // Delayed earlier refresh must not overwrite a newer locale status result.
  const gate = Promise.withResolvers()
  let seqCalls = 0
  const racePlugin = loadKettuPluginSandbox({
    serverUrl: 'http://127.0.0.1:1234',
    apiToken: 'private',
    mockFetch: async () => {
      const idx = ++seqCalls
      if (idx === 1) await gate.promise
      return {
        status: 200,
        body: JSON.stringify({
          ...base,
          counts: { global: 18, project: 0, bot: 0 },
          apiVersion: 1,
          version: '0.2.3',
          embeddingState: 'ready',
          embeddingEnabled: true,
          embeddedCount: 5,
        }),
      }
    },
  })
  const slowZh = racePlugin.emit('app.locale', { locale: 'zh-CN' })
  await racePlugin.emit('app.locale', { locale: 'en-US' })
  assert.equal(
    racePlugin.getStatusBanner(),
    'v0.2.3 · Semantic ready · 18 memories (5 indexed)',
  )
  gate.resolve()
  await slowZh
  assert.equal(
    racePlugin.getStatusBanner(),
    'v0.2.3 · Semantic ready · 18 memories (5 indexed)',
  )

  // Real HybridMemoryService missing_key and needs_consent states surface truthfully to plugin.
  const { modelConfig } = await import('../src/models.mjs')
  const { modelEnv } = await import('./mock-models.mjs')
  const realDb = new MemoryDatabase(':memory:')
  const realCfg = {
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    apiToken: 'tok-real',
    ai: modelConfig({ ...modelEnv, AI_API_KEY: '', AI_EMBEDDING_API_KEY: '' }),
    maxRevisionsPerEntry: 30,
  }
  const realService = new HybridMemoryService({ db: realDb, config: realCfg })
  await realService.create({
    scope: { layer: 'global' },
    id: 'one',
    draft: { title: '测试', body: '正文' },
  })
  const sig = realService.ai.authorization(['embedding'])
  realDb.db
    .prepare("INSERT INTO ai_policy(scope_key,revision,roles,signature,paused) VALUES('*',1,'[\"embedding\"]',?,0)")
    .run(sig)
  const realServer = createMemoryHttpServer({ service: realService, config: realCfg })
  await new Promise((r) => realServer.listen(0, '127.0.0.1', r))
  try {
    const realPlugin = loadKettuPluginSandbox({
      serverUrl: `http://127.0.0.1:${realServer.address().port}`,
      apiToken: 'tok-real',
    })
    const stMissing = await realPlugin.emit('memory.getStatus', {})
    assert.match(stMissing.summary, /语义搜索配置异常，已回退关键词/)
    realDb.db.prepare("UPDATE ai_policy SET signature='changed' WHERE scope_key='*'").run()
    const stConsent = await realPlugin.emit('memory.getStatus', {})
    assert.match(stConsent.summary, /语义搜索待确认，已回退关键词/)
  } finally {
    await new Promise((r) => realServer.close(r))
    realDb.close()
  }
})

test('authenticated organizer, Kettu context ordering, automatic cleanup and plugin restore', async (t) => {
  const srv = await startTestServer()
  t.after(srv.close)
  let time = 1800000000000
  srv.service.now = () => time
  const plugin = loadKettuPluginSandbox({ serverUrl: srv.baseUrl, apiToken: srv.token })
  const scope = { layer: 'global' }
  async function call(action, payload = {}, status = 200) {
    const response = await fetch(srv.baseUrl + '/v1/manage/' + action, {
      method: 'POST',
      headers:
        status === 401
          ? {}
          : { authorization: 'Bearer ' + srv.token, 'content-type': 'application/json' },
      body: JSON.stringify({ scope, ...payload }),
    })
    assert.equal(response.status, status)
    return response.json()
  }
  for (const action of [
    'info',
    'settings',
    'review',
    'archives',
    'preview',
    'save',
    'run',
    'edit',
    'merge',
    'resolve',
    'restore',
    'ignore',
    'archive',
    'compare',
  ])
    await call(action, {}, 401)
  await call('constructor', {}, 400)
  await call('settings', { scope: null }, 400)
  await call('save', { policy: {} }, 400)
  await call('edit', { ref: { id: 'bad\0id' } }, 400)
  for (const [id, body] of [
    ['a', '始终使用中文'],
    ['b', '临时选择英文'],
  ]) {
    const out = await plugin.emit('memory.create', {
      id,
      scope,
      draft: { title: '语言选择', body },
    })
    assert.ok(out.ok)
    time++
  }
  const context = async () =>
    (await plugin.emit('memory.getSessionContext', { scope, maxBytes: 4096 })).entries.map(
      (e) => e.id,
    )
  assert.deepEqual(await context(), ['a', 'b'])
  const { item } = await call('info', { id: 'b' })
  await call('edit', { ref: item.ref, changes: { score: 100, expiresAt: time } })
  assert.deepEqual(await context(), ['b', 'a'])
  await call('archive', { ref: item.ref }, 409)
  const policy = {
    ...(await call('settings')).policy,
    autoArchive: true,
    autoCleanup: true,
    cleanupDays: 1,
  }
  const { proof } = await call('preview', { policy })
  await call('save', { policy, proof: 'bad' }, 409)
  await call('save', { policy, proof, applyNow: true })
  assert.equal((await call('archives')).total, 1)
  assert.deepEqual(await context(), ['a'])
  time += 86400000
  srv.service.maintain()
  const trash = await plugin.emit('view.data', { view: 'trash', locale: 'zh-CN' })
  assert.match(trash.rows[0].subtitle, /过期清理/)
  await plugin.emit('view.action', {
    view: 'trash',
    action: trash.rows[0].actions[0].id,
    locale: 'zh-CN',
  })
  assert.deepEqual(await context(), ['b', 'a'])
  assert.ok((await call('info', { id: 'b' })).item.protected)
})

test('web session login, CSRF guards, persistence across restart, token rotation, logout and rate limit', async (t) => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'khm-web-sess-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const dbPath = path.join(dir, 'memory.db')

  async function bootServer(token, extraCfg = {}) {
    const config = loadConfig({
      host: '127.0.0.1',
      port: 0,
      dbPath,
      apiToken: token,
      embeddingMode: 'off',
      embeddingApiKey: '',
      ...extraCfg,
    })
    const db = new MemoryDatabase(dbPath)
    const embeddings = createEmbeddingClient(config.embedding)
    const service = new HybridMemoryService({ db, embeddings, config })
    const server = createMemoryHttpServer({ service, config })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const { port } = server.address()
    return {
      db,
      service,
      baseUrl: `http://127.0.0.1:${port}`,
      close: async () => {
        server.closeAllConnections?.()
        await new Promise((resolve) => server.close(resolve))
        db.close()
      },
    }
  }

  let srv = await bootServer('tok-web-1')
  t.after(async () => {
    if (srv) await srv.close()
  })
  const webHeaders = { 'x-khm-session': '1', 'content-type': 'application/json' }

  // 1. Missing CSRF header or cross-site origin rejected with 403
  assert.equal((await fetch(srv.baseUrl + '/v1/session')).status, 403)
  assert.equal(
    (
      await fetch(srv.baseUrl + '/v1/session', {
        headers: { 'x-khm-session': '1', 'sec-fetch-site': 'cross-site' },
      })
    ).status,
    403,
  )
  assert.equal(
    (
      await fetch(srv.baseUrl + '/v1/session/login', {
        method: 'POST',
        headers: { ...webHeaders, origin: 'https://evil.example' },
        body: JSON.stringify({ token: 'tok-web-1' }),
      })
    ).status,
    403,
  )

  // 2. Unauthenticated GET /v1/session returns 200 without console-noisy 401
  const before = await fetch(srv.baseUrl + '/v1/session', { headers: { 'x-khm-session': '1' } })
  assert.equal(before.status, 200)
  assert.deepEqual(await before.json(), { ok: true, authenticated: false, requiresAuth: true })

  // 3. Invalid token returns 401 and sets no cookie
  const badLogin = await fetch(srv.baseUrl + '/v1/session/login', {
    method: 'POST',
    headers: webHeaders,
    body: JSON.stringify({ token: 'wrong-token', remember: true }),
  })
  assert.equal(badLogin.status, 401)
  assert.equal(badLogin.headers.get('set-cookie'), null)

  // 4. Valid login (remember=true) sets HttpOnly SameSite=Strict Max-Age cookie
  const loginRes = await fetch(srv.baseUrl + '/v1/session/login', {
    method: 'POST',
    headers: webHeaders,
    body: JSON.stringify({ token: 'tok-web-1', remember: true }),
  })
  assert.equal(loginRes.status, 200)
  const setCookie = loginRes.headers.get('set-cookie') || ''
  assert.match(setCookie, /^khm_session=[A-Za-z0-9_-]+;/)
  assert.match(setCookie, /HttpOnly/)
  assert.match(setCookie, /SameSite=Strict/)
  assert.match(setCookie, /Max-Age=2592000/)
  assert.doesNotMatch(setCookie, /Secure/)
  const cookiePair = setCookie.split(';')[0]

  // 5. Cookie works for authenticated endpoints WITH x-khm-session, rejected WITHOUT it or cross-site
  assert.equal(
    (await fetch(srv.baseUrl + '/v1/status', { headers: { cookie: cookiePair } })).status,
    401,
  )
  assert.equal(
    (
      await fetch(srv.baseUrl + '/v1/status', {
        headers: { cookie: cookiePair, 'x-khm-session': '1', 'sec-fetch-site': 'cross-site' },
      })
    ).status,
    401,
  )
  const authedStatus = await fetch(srv.baseUrl + '/v1/status', {
    headers: { cookie: cookiePair, 'x-khm-session': '1' },
  })
  assert.equal(authedStatus.status, 200)
  const sessionCheck = await fetch(srv.baseUrl + '/v1/session', {
    headers: { cookie: cookiePair, 'x-khm-session': '1' },
  })
  assert.deepEqual(await sessionCheck.json(), { ok: true, authenticated: true, requiresAuth: true })

  // 6. Session survives server restart (SQLite-backed)
  await srv.close()
  srv = await bootServer('tok-web-1')
  assert.equal(
    (
      await fetch(srv.baseUrl + '/v1/scopes', {
        headers: { cookie: cookiePair, 'x-khm-session': '1' },
      })
    ).status,
    200,
  )

  // 7. Transient login (remember=false) omits Max-Age; proxied HTTPS sets Secure
  const transientRes = await fetch(srv.baseUrl + '/v1/session/login', {
    method: 'POST',
    headers: { ...webHeaders, cookie: cookiePair },
    body: JSON.stringify({ token: 'tok-web-1', remember: false }),
  })
  assert.equal(transientRes.status, 200)
  const transientCookie = transientRes.headers.get('set-cookie') || ''
  assert.doesNotMatch(transientCookie, /Max-Age=/)
  // Old session was rotated/revoked on re-login
  assert.equal(
    (
      await fetch(srv.baseUrl + '/v1/status', {
        headers: { cookie: cookiePair, 'x-khm-session': '1' },
      })
    ).status,
    401,
  )
  const freshCookiePair = transientCookie.split(';')[0]

  // 8. Logout revokes session and clears cookie
  const logoutRes = await fetch(srv.baseUrl + '/v1/session/logout', {
    method: 'POST',
    headers: { 'x-khm-session': '1', cookie: freshCookiePair },
  })
  assert.equal(logoutRes.status, 200)
  assert.match(logoutRes.headers.get('set-cookie') || '', /Max-Age=0/)
  assert.equal(
    (
      await fetch(srv.baseUrl + '/v1/status', {
        headers: { cookie: freshCookiePair, 'x-khm-session': '1' },
      })
    ).status,
    401,
  )

  // 9. Login again, then rotate API_TOKEN -> old session automatically invalidated and cleared
  const login2 = await fetch(srv.baseUrl + '/v1/session/login', {
    method: 'POST',
    headers: webHeaders,
    body: JSON.stringify({ token: 'tok-web-1', remember: true }),
  })
  const cookie2 = (login2.headers.get('set-cookie') || '').split(';')[0]
  await srv.close()
  srv = await bootServer('tok-web-2-rotated', {
    allowProxyHttp: true,
    publicBaseUrl: 'https://mem.example.com',
  })
  const staleCheck = await fetch(srv.baseUrl + '/v1/session', {
    headers: { cookie: cookie2, 'x-khm-session': '1', 'x-forwarded-proto': 'https' },
  })
  assert.deepEqual(await staleCheck.json(), { ok: true, authenticated: false, requiresAuth: true })
  assert.match(staleCheck.headers.get('set-cookie') || '', /Max-Age=0/)
  assert.match(staleCheck.headers.get('set-cookie') || '', /Secure/)

  // Proxied HTTPS login requires canonical Host matching publicBaseUrl and sets Secure cookie
  const httpMod = await import('node:http')
  const { port: srvPort } = new URL(srv.baseUrl)
  const rawPost = (reqPath, headers, bodyStr) =>
    new Promise((resolve, reject) => {
      const req = httpMod.request(
        { host: '127.0.0.1', port: Number(srvPort), path: reqPath, method: 'POST', headers },
        (res) => {
          const chunks = []
          res.on('data', (c) => chunks.push(c))
          res.on('end', () =>
            resolve({
              status: res.statusCode,
              headers: res.headers,
              body: Buffer.concat(chunks).toString('utf8'),
            }),
          )
        },
      )
      req.on('error', reject)
      req.end(bodyStr)
    })
  const httpsLogin = await rawPost(
    '/v1/session/login',
    {
      ...webHeaders,
      host: 'mem.example.com',
      origin: 'https://mem.example.com',
      'x-forwarded-proto': 'https',
    },
    JSON.stringify({ token: 'tok-web-2-rotated', remember: true }),
  )
  assert.equal(httpsLogin.status, 200)
  assert.match(String(httpsLogin.headers['set-cookie'] || ''), /Secure/)

  // Non-canonical Host with publicBaseUrl rejected (both with and without Origin)
  const spoofedHost = await rawPost(
    '/v1/session/login',
    {
      ...webHeaders,
      host: 'evil.example.com',
      origin: 'https://evil.example.com',
      'x-forwarded-proto': 'https',
    },
    JSON.stringify({ token: 'tok-web-2-rotated', remember: true }),
  )
  assert.equal(spoofedHost.status, 403)
  const spoofedNoOrigin = await rawPost(
    '/v1/session/login',
    {
      ...webHeaders,
      host: 'evil.example.com',
      'x-forwarded-proto': 'https',
    },
    JSON.stringify({ token: 'tok-web-2-rotated', remember: true }),
  )
  assert.equal(spoofedNoOrigin.status, 403)

  // GET /v1/session enforces the same Bearer failure rate limiter
  for (let i = 0; i < 60; i++) {
    const r = await fetch(srv.baseUrl + '/v1/session', {
      headers: {
        'x-khm-session': '1',
        authorization: 'Bearer bad-sess-' + i,
        'x-forwarded-for': '203.0.113.77',
      },
    })
    assert.equal(r.status, 200)
    assert.equal((await r.json()).authenticated, false)
  }
  const sessLimited = await fetch(srv.baseUrl + '/v1/session', {
    headers: {
      'x-khm-session': '1',
      authorization: 'Bearer tok-web-2-rotated',
      'x-forwarded-for': '203.0.113.77',
    },
  })
  assert.equal(sessLimited.status, 429)

  // Malformed JSON shapes (null, array, non-boolean remember) return 400 and never crash server
  for (const badBody of ['null', '[]', '"str"', JSON.stringify({ token: 'tok-web-2-rotated', remember: 'yes' })]) {
    const r = await fetch(srv.baseUrl + '/v1/session/login', {
      method: 'POST',
      headers: webHeaders,
      body: badBody,
    })
    assert.equal(r.status, 400)
  }
  assert.equal((await fetch(srv.baseUrl + '/healthz')).status, 200)

  // Session store error returns 500 cleanly without crashing the server
  const origHas = srv.db.hasValidWebSession.bind(srv.db)
  srv.db.hasValidWebSession = () => {
    throw new Error('simulated sqlite failure')
  }
  const dbFailRes = await fetch(srv.baseUrl + '/v1/session', {
    headers: { cookie: 'khm_session=abc123', 'x-khm-session': '1' },
  })
  assert.equal(dbFailRes.status, 500)
  srv.db.hasValidWebSession = origHas
  assert.equal((await fetch(srv.baseUrl + '/healthz')).status, 200)

  // 10. Repeated failed logins hit 429 rate limit
  for (let i = 0; i < 20; i++) {
    const r = await fetch(srv.baseUrl + '/v1/session/login', {
      method: 'POST',
      headers: { ...webHeaders, 'x-forwarded-for': '203.0.113.9' },
      body: JSON.stringify({ token: 'bad-' + i }),
    })
    assert.equal(r.status, 401)
  }
  const limited = await fetch(srv.baseUrl + '/v1/session/login', {
    method: 'POST',
    headers: { ...webHeaders, 'x-forwarded-for': '203.0.113.9' },
    body: JSON.stringify({ token: 'tok-web-2-rotated' }),
  })
  assert.equal(limited.status, 429)

  // 11. Repeated bad Bearer tokens also hit 429 rate limit
  for (let i = 0; i < 60; i++) {
    const r = await fetch(srv.baseUrl + '/v1/status', {
      headers: { authorization: 'Bearer bad-' + i, 'x-forwarded-for': '203.0.113.55' },
    })
    assert.equal(r.status, 401)
  }
  const bearerLimited = await fetch(srv.baseUrl + '/v1/status', {
    headers: { authorization: 'Bearer tok-web-2-rotated', 'x-forwarded-for': '203.0.113.55' },
  })
  assert.equal(bearerLimited.status, 429)
  await srv.close()
  srv = null
})

test('web session CRUD, optimistic version conflict protection, project name preservation and trash purge', async (t) => {
  const srv = await startTestServer('tok-crud-1')
  t.after(() => srv.close())
  const db = srv.service.db
  const login = await fetch(srv.baseUrl + '/v1/session/login', {
    method: 'POST',
    headers: { 'x-khm-session': '1', 'content-type': 'application/json' },
    body: JSON.stringify({ token: 'tok-crud-1', remember: true }),
  })
  assert.equal(login.status, 200)
  const cookie = (login.headers.get('set-cookie') || '').split(';')[0]
  const post = async (route, body, expectedStatus = 200) => {
    const res = await fetch(srv.baseUrl + '/v1/' + route, {
      method: 'POST',
      headers: { cookie, 'x-khm-session': '1', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
    assert.equal(res.status, expectedStatus, `${route} expected ${expectedStatus}, got ${res.status}`)
    return res.json()
  }

  // 1. Create with auto-generated ID and custom ID; duplicate custom ID returns 409
  const created = await post('memory/create', {
    scope: { layer: 'project', projectKey: 'proj-alpha', projectName: 'Alpha Studio' },
    draft: { title: '发布检查清单', description: '发版前必核对项', body: '核对版本号和校验文件' },
  })
  assert.equal(created.ok, true)
  const autoId = created.entry.id
  assert.ok(autoId)

  const custom = await post('memory/create', {
    scope: { layer: 'global' },
    id: 'release-rule',
    draft: { title: '版本规则', description: '小步递增', body: '优先沿用补丁号递增' },
  })
  assert.equal(custom.ok, true)
  assert.equal(custom.entry.id, 'release-rule')

  const dup = await post(
    'memory/create',
    {
      scope: { layer: 'global' },
      id: 'release-rule',
      draft: { title: '重复', description: '', body: 'dup' },
    },
    409,
  )
  assert.equal(dup.code, 'duplicate')

  // 2. Edit with expectedVersion succeeds, preserves project_name when omitted, and records revision
  const info1 = await post('manage/info', {
    scope: { layer: 'project', projectKey: 'proj-alpha' },
    id: autoId,
  })
  assert.equal(info1.item.ref.version, 1)

  const updated = await post('memory/update', {
    scope: { layer: 'project', projectKey: 'proj-alpha' },
    id: autoId,
    expectedVersion: 1,
    draft: { title: '发布检查清单（新版）', description: '发版前核对', body: '补充打包验证' },
  })
  assert.equal(updated.ok, true)
  assert.equal(updated.entry.title, '发布检查清单（新版）')
  const rawRow = db.getRow('project:proj-alpha', autoId, false)
  assert.equal(rawRow.project_name, 'Alpha Studio')
  assert.equal(rawRow.version, 2)

  // 3. Stale expectedVersion on update and delete returns 409 without mutating
  const staleUpdate = await post(
    'memory/update',
    {
      scope: { layer: 'project', projectKey: 'proj-alpha' },
      id: autoId,
      expectedVersion: 1,
      draft: { title: '过期覆盖', description: '', body: 'stale' },
    },
    409,
  )
  assert.equal(staleUpdate.code, 'conflict')
  const staleDelete = await post(
    'memory/delete',
    {
      scope: { layer: 'project', projectKey: 'proj-alpha' },
      id: autoId,
      expectedVersion: 1,
    },
    409,
  )
  assert.equal(staleDelete.code, 'conflict')
  assert.equal(db.getRow('project:proj-alpha', autoId, false).title, '发布检查清单（新版）')

  // 4. Current expectedVersion soft-deletes to Trash; permanent purge removes entry & revisions
  const delRes = await post('memory/delete', {
    scope: { layer: 'project', projectKey: 'proj-alpha' },
    id: autoId,
    expectedVersion: 2,
  })
  assert.equal(delRes.ok, true)
  assert.equal(delRes.deleted, true)
  assert.equal(db.getRow('project:proj-alpha', autoId, false), null)

  const trashRes = await fetch(srv.baseUrl + '/v1/trash?scopeKey=' + encodeURIComponent('project:proj-alpha'), {
    headers: { cookie, 'x-khm-session': '1' },
  })
  assert.equal(trashRes.status, 200)
  const trashPage = await trashRes.json()
  assert.equal(trashPage.total, 1)
  const trashId = trashPage.items[0].trashId

  const purgeRes = await post('trash/purge', {
    scopeKey: 'project:proj-alpha',
    id: autoId,
    trashId,
  })
  assert.equal(purgeRes.ok, true)
  assert.equal(purgeRes.purged, true)
  assert.equal(db.getRow('project:proj-alpha', autoId, true), null)
  assert.equal(db.listRevisions('project:proj-alpha', autoId, 10).length, 0)

  // 5. Re-purging same trashId fails with 409
  await post('trash/purge', { scopeKey: 'project:proj-alpha', id: autoId, trashId }, 409)

  // 6. Web assets expose create/edit/delete/purge controls
  const html = await (await fetch(srv.baseUrl + '/')).text()
  const appJs = await (await fetch(srv.baseUrl + '/app.js')).text()
  assert.match(html, /id="create-memory"/)
  assert.match(appJs, /memory\/create/)
  assert.match(appJs, /memory\/update/)
  assert.match(appJs, /memory\/delete/)
  assert.match(appJs, /trash\/purge/)
})

test('0.2.5 cross-scope search-all endpoint, scope details and Kettu 0.1.98 slots/views flow', async (t) => {
  const srv = await startTestServer('tok-025')
  t.after(() => srv.close())

  // 1. Auth and validation on /v1/memory/search-all
  assert.equal(
    (await fetch(srv.baseUrl + '/v1/memory/search-all', { method: 'POST', body: '{}' })).status,
    401,
  )
  const headers = {
    authorization: 'Bearer ' + srv.token,
    'content-type': 'application/json',
  }
  const badLayer = await fetch(srv.baseUrl + '/v1/memory/search-all', {
    method: 'POST',
    headers,
    body: JSON.stringify({ layer: 'invalid' }),
  })
  assert.equal(badLayer.status, 400)
  const badScope = await fetch(srv.baseUrl + '/v1/memory/search-all', {
    method: 'POST',
    headers,
    body: JSON.stringify({ scopeKey: 'bad-prefix' }),
  })
  assert.equal(badScope.status, 400)
  const blankProjectScope = await fetch(srv.baseUrl + '/v1/memory/search-all', {
    method: 'POST',
    headers,
    body: JSON.stringify({ scopeKey: 'project:   ' }),
  })
  assert.equal(blankProjectScope.status, 400)
  const conflictingScope = await fetch(srv.baseUrl + '/v1/memory/search-all', {
    method: 'POST',
    headers,
    body: JSON.stringify({ layer: 'global', scopeKey: 'project:proj-web' }),
  })
  assert.equal(conflictingScope.status, 400)

  // Seed global, project, and bot memories
  await srv.service.create({
    scope: { layer: 'global' },
    id: 'release-day',
    draft: { title: '每周五发布', description: '发版节奏约定', body: '每周五下午三点打包发布。' },
  })
  await srv.service.create({
    scope: { layer: 'project', projectKey: 'proj-web', projectName: 'Web App' },
    id: 'deploy-port',
    draft: { title: '前端开发端口', description: '本地调试约定', body: '默认监听 5173，发布前核对环境。' },
  })
  await srv.service.create({
    scope: { layer: 'bot', botId: 'ops-bot', botName: 'Ops Bot' },
    id: 'alert-rule',
    draft: { title: '告警静默窗口', description: '凌晨发布静默', body: '凌晨两点到四点不发低优先级告警。' },
  })

  // 2. /v1/scopes returns backward-compatible scopes array plus enriched details
  const scopesRes = await (await fetch(srv.baseUrl + '/v1/scopes', { headers })).json()
  assert.deepEqual(scopesRes.scopes, ['bot:ops-bot', 'global', 'project:proj-web'])
  assert.equal(scopesRes.details.length, 3)
  assert.equal(scopesRes.details.find((d) => d.scopeKey === 'project:proj-web').projectName, 'Web App')
  assert.equal(scopesRes.details.find((d) => d.scopeKey === 'project:proj-web').activeCount, 1)

  // 3. Cross-scope search-all matches across layers and supports layer/scopeKey filters
  const allMatch = await (
    await fetch(srv.baseUrl + '/v1/memory/search-all', {
      method: 'POST',
      headers,
      body: JSON.stringify({ query: '发布' }),
    })
  ).json()
  assert.equal(allMatch.total, 3)
  assert.equal(allMatch.items.length, 3)
  assert.ok(allMatch.items.every((item) => item.scopeKey && item.layer))

  const projOnly = await (
    await fetch(srv.baseUrl + '/v1/memory/search-all', {
      method: 'POST',
      headers,
      body: JSON.stringify({ query: '发布', layer: 'project' }),
    })
  ).json()
  assert.equal(projOnly.total, 1)
  assert.equal(projOnly.items[0].id, 'deploy-port')
  assert.equal(projOnly.items[0].projectName, 'Web App')

  // 4. Plugin Kettu 0.1.98 slots & views end-to-end
  const plugin = loadKettuPluginSandbox({ serverUrl: srv.baseUrl, apiToken: srv.token })

  // 4a. search.source (slot.search) returns cross-scope hits opening memory-detail
  assert.deepEqual(
    await plugin.emit('slot.search', { id: 'memory-search', query: '   ', locale: 'zh-CN' }),
    [],
  )
  const searchRows = await plugin.emit('slot.search', {
    id: 'memory-search',
    query: '发布',
    locale: 'zh-CN',
  })
  assert.equal(searchRows.length, 3)
  const projHit = searchRows.find((r) => r.open?.params?.id === 'deploy-port')
  assert.equal(projHit.open.view, 'memory-detail')
  assert.deepEqual(projHit.open.params, { layer: 'project', key: 'proj-web', id: 'deploy-port' })
  assert.match(projHit.subtitle, /项目 · Web App/)

  // 4b. overview.card shows compact health stats & quick actions
  const card = await plugin.emit('view.data', { view: 'overview-card', locale: 'zh-CN' })
  assert.equal(card.blocks[0].type, 'stats')
  assert.equal(card.blocks[0].items[0].value, 3)
  assert.equal(card.blocks[1].type, 'buttons')

  // 4c. message.action (slot.run -> save-memory form -> create with projectKey & long body >2000 chars)
  const longBody = '# 长篇发版总结\n核心结论摘要\n' + '详细内容。'.repeat(550)
  assert.ok(Array.from(longBody).length > 2000)
  const clipRes = await plugin.emit('slot.run', {
    slot: 'message.action',
    id: 'save-to-memory',
    locale: 'zh-CN',
    text: longBody,
    session: {
      id: 'sess-98',
      agentId: 'codex',
      title: '发版复盘',
      projectKey: 'proj-new',
      projectName: 'Brand New Repo',
    },
  })
  assert.equal(clipRes.open.view, 'save-memory')
  assert.ok(clipRes.open.params.draft)

  const saveForm = await plugin.emit('view.data', {
    view: 'save-memory',
    params: clipRes.open.params,
    locale: 'zh-CN',
  })
  const scopeField = saveForm.fields.find((f) => f.key === 'scope')
  assert.equal(scopeField.value, 'project:proj-new')
  assert.ok(scopeField.options.some((o) => o.value === 'project:proj-new' && o.label.includes('Brand New Repo')))
  const titleField = saveForm.fields.find((f) => f.key === 'title')
  assert.equal(titleField.value, '长篇发版总结')
  const bodyField = saveForm.fields.find((f) => f.key === 'body')
  assert.equal(Array.from(bodyField.value).length, 2000)
  const keepFullField = saveForm.fields.find((f) => f.key === 'keepFull')
  assert.equal(keepFullField.value, true)

  const saved = await plugin.emit('view.action', {
    view: 'save-memory',
    action: 'save',
    params: clipRes.open.params,
    locale: 'zh-CN',
    values: {
      scope: 'project:proj-new',
      title: titleField.value,
      description: '完整保留长正文测试',
      body: bodyField.value,
      keepFull: true,
    },
  })
  assert.match(saved.notice, /已存入混合记忆/)
  assert.equal(saved.open.view, 'memory-detail')
  const createdId = saved.open.params.id
  const storedEntry = srv.service.get({
    scope: { layer: 'project', projectKey: 'proj-new' },
    id: createdId,
  })
  assert.equal(storedEntry.body, longBody)
  assert.equal(storedEntry.source.agentId, 'codex')
  assert.equal(storedEntry.source.sessionId, 'sess-98')

  // 4d. memory-detail renders body & revisions; edit-memory preserves >2000-char body when keepLongBody=true
  const detailView = await plugin.emit('view.data', {
    view: 'memory-detail',
    params: saved.open.params,
    locale: 'zh-CN',
  })
  assert.equal(detailView.blocks[0].type, 'heading')
  assert.ok(detailView.blocks.some((b) => b.type === 'disclosure' && b.id === 'revisions-disclosure'))

  const editForm = await plugin.emit('view.data', {
    view: 'edit-memory',
    params: saved.open.params,
    locale: 'zh-CN',
  })
  assert.ok(editForm.fields.some((f) => f.key === 'keepLongBody' && f.value === true))
  const edited = await plugin.emit('view.action', {
    view: 'edit-memory',
    action: 'update',
    params: saved.open.params,
    locale: 'zh-CN',
    values: {
      title: '长篇发版总结（已改标题）',
      description: '修改摘要不截断正文',
      body: editForm.fields.find((f) => f.key === 'body').value,
      keepLongBody: true,
    },
  })
  assert.match(edited.notice, /已更新/)
  const afterEdit = srv.service.get({
    scope: { layer: 'project', projectKey: 'proj-new' },
    id: createdId,
  })
  assert.equal(afterEdit.title, '长篇发版总结（已改标题）')
  assert.equal(afterEdit.body, longBody)

  // 4e. home sidebar page renders tabs, applies search filter, deletes to trash, restores from trash tab
  const home1 = await plugin.emit('view.data', { view: 'home', locale: 'zh-CN' })
  const tabsBlock = home1.blocks.find((b) => b.type === 'tabs' && b.id === 'home-tabs')
  assert.equal(tabsBlock.tabs.length, 3)
  const memTable1 = tabsBlock.tabs[0].blocks.find((b) => b.type === 'table' && b.id === 'memories-table')
  assert.equal(memTable1.rows.length, 4)

  await plugin.emit('view.action', {
    view: 'home',
    action: 'apply-filter',
    locale: 'zh-CN',
    values: { q: '5173', scope: 'all' },
  })
  const homeFiltered = await plugin.emit('view.data', {
    view: 'home',
    locale: 'zh-CN',
    tables: { 'memories-table': { page: 5 } },
  })
  const filteredTable = homeFiltered.blocks
    .find((b) => b.id === 'home-tabs')
    .tabs[0].blocks.find((b) => b.id === 'memories-table')
  assert.equal(filteredTable.paging.page, 1)
  assert.equal(filteredTable.rows.length, 1)
  assert.equal(filteredTable.rows[0].actions[0].open.params.id, 'deploy-port')

  // Delete row from home table -> restore from home trash tab
  const delNotice = await plugin.emit('view.action', {
    view: 'home',
    action: 'delete-memory',
    row: filteredTable.rows[0].id,
    locale: 'zh-CN',
  })
  assert.match(delNotice.notice, /移入回收站/)

  const homeWithTrash = await plugin.emit('view.data', { view: 'home', locale: 'zh-CN' })
  const trashTable = homeWithTrash.blocks
    .find((b) => b.id === 'home-tabs')
    .tabs[1].blocks.find((b) => b.id === 'trash-table')
  assert.equal(trashTable.rows.length, 1)

  const restoreNotice = await plugin.emit('view.action', {
    view: 'home',
    action: 'restore-trash',
    row: trashTable.rows[0].id,
    locale: 'zh-CN',
  })
  assert.match(restoreNotice.notice, /已恢复/)
  assert.ok(plugin.getRefreshedViews().includes('overview-card'))

  // 4f. Graceful fallback when connected to an older 0.2.4 server without /v1/memory/search-all
  const fallbackPlugin = loadKettuPluginSandbox({
    serverUrl: srv.baseUrl,
    apiToken: srv.token,
    mockFetch: async (url, init = {}) => {
      if (url.endsWith('/v1/memory/search-all')) {
        return { status: 404, headers: {}, body: JSON.stringify({ ok: false, code: 'not_found' }) }
      }
      const res = await fetch(url, {
        method: init.method || 'GET',
        headers: init.headers || {},
        body: init.body,
      })
      return { status: res.status, headers: {}, body: await res.text() }
    },
  })
  const fallbackRows = await fallbackPlugin.emit('slot.search', {
    id: 'memory-search',
    query: '5173',
    locale: 'zh-CN',
  })
  assert.equal(fallbackRows.length, 1)
  assert.equal(fallbackRows[0].open.params.id, 'deploy-port')

  // 4g. Cross-scope local semantic search works across global, project and bot scopes
  const { LocalEmbedder } = await import('../src/local-semantic.mjs')
  const semDb = new MemoryDatabase(':memory:')
  t.after(() => semDb.close())
  const semCfg = loadConfig({
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    apiToken: 'tok-sem',
    embeddingMode: 'off',
    embeddingApiKey: '',
  })
  const embedder = new LocalEmbedder({
    model: 'jina-v2-base-zh',
    spec: { dimensions: 4, minSimilarity: 0.5, relatedSimilarity: 0.8, pooling: 'mean', revision: 'test1234' },
    embedFn: async (text) =>
      /上线|发布|周五|release/i.test(text) ? [1, 0, 0, 0] : [0, 1, 0, 0],
  })
  const semService = new HybridMemoryService({ db: semDb, config: semCfg, localEmbedder: embedder })
  t.after(() => semService.close())
  await semService.local.start()
  await semService.create({
    scope: { layer: 'global' },
    id: 'g1',
    draft: { title: '每周五发版', description: '约定', body: '周五固定打包' },
  })
  await semService.create({
    scope: { layer: 'project', projectKey: 'p1', projectName: 'Alpha' },
    id: 'p1',
    draft: { title: 'release pipeline', description: 'CI', body: 'ship via github actions' },
  })
  await semService.create({
    scope: { layer: 'bot', botId: 'b1', botName: 'Helper' },
    id: 'b1',
    draft: { title: '配色方案', description: 'UI', body: '浅色背景' },
  })
  await semService.local.drain()
  const semHit = await semService.searchAll({ query: '什么时候上线' })
  assert.equal(semHit.mode, 'semantic')
  assert.equal(semHit.local, true)
  assert.deepEqual(
    semHit.items.map((x) => x.id).sort(),
    ['g1', 'p1'],
  )

  // 4h. scopeDetails picks latest active projectName (not alphabetically max) & similar badge renders
  let tClock = 1790000000000
  srv.service.now = () => (tClock += 1000)
  await srv.service.create({
    scope: { layer: 'project', projectKey: 'proj-rename', projectName: 'Zeta Old' },
    id: 'sim-a',
    draft: { title: '发布检查流程', description: '步骤一二三', body: '发布前检查数据库备份与校验值。' },
  })
  await srv.service.create({
    scope: { layer: 'project', projectKey: 'proj-rename', projectName: 'Alpha New' },
    id: 'sim-b',
    draft: { title: '发布检查流程', description: '步骤一二三', body: '发布前检查数据库备份与校验值。' },
  })
  const renamedScopes = await (await fetch(srv.baseUrl + '/v1/scopes', { headers })).json()
  assert.equal(
    renamedScopes.details.find((d) => d.scopeKey === 'project:proj-rename').projectName,
    'Alpha New',
  )
  const simDetail = await plugin.emit('view.data', {
    view: 'memory-detail',
    params: { layer: 'project', key: 'proj-rename', id: 'sim-a' },
    locale: 'zh-CN',
  })
  const simBox = simDetail.blocks.find((b) => b.id === 'similar-disclosure')
  assert.ok(simBox)
  assert.equal(simBox.blocks[0].rows[0].badges[0].text, '内容完全相同')

  // 4i. Verify plain-language status badges across all server states
  const badgeCases = [
    [{ embeddingEnabled: false, embeddingState: 'off', embeddingMode: 'off' }, '仅关键词搜索'],
    [{ embeddingEnabled: true, embeddingState: 'ready', embeddingMode: 'builtin' }, '本地语义已就绪'],
    [{ embeddingEnabled: true, embeddingState: 'untested', embeddingMode: 'builtin', localSemantic: { state: 'downloading', indexed: 0 } }, '本地模型下载中'],
    [{ embeddingEnabled: true, embeddingState: 'untested', embeddingMode: 'builtin', localSemantic: { state: 'loading', indexed: 0 } }, '本地模型加载中'],
    [{ embeddingEnabled: true, embeddingState: 'unavailable', embeddingMode: 'builtin' }, '本地模型不可用 · 用关键词'],
    [{ embeddingEnabled: true, embeddingState: 'ready', embeddingMode: 'remote', cloudMode: true }, '云端语义已就绪'],
    [{ embeddingEnabled: true, embeddingState: 'untested', embeddingMode: 'remote', cloudMode: true }, '云端已配置 · 待首次查询'],
    [{ embeddingEnabled: true, embeddingState: 'needs_consent', embeddingMode: 'remote', localSemantic: { state: 'ready', indexed: 2 } }, '云端待授权 · 用本地语义'],
    [{ embeddingEnabled: true, embeddingState: 'missing_key', embeddingMode: 'remote' }, '云端配置有误 · 用关键词'],
    [{ embeddingEnabled: true, embeddingState: 'timeout', embeddingMode: 'remote', cloudMode: true, localSemantic: { state: 'ready', indexed: 2 } }, '云端超时 · 用本地语义'],
    [{ embeddingEnabled: true, embeddingState: 'auth', embeddingMode: 'remote', cloudMode: true }, '云端密钥无效 · 用关键词'],
    [{ embeddingEnabled: true, embeddingState: 'limited', embeddingMode: 'remote', cloudMode: true, localSemantic: { state: 'ready', indexed: 2 } }, '云端限流 · 用本地语义'],
    [{ embeddingEnabled: true, embeddingState: 'offline', embeddingMode: 'remote', cloudMode: true, localSemantic: { state: 'ready', indexed: 2 } }, '云端暂不可达 · 用本地语义'],
  ]
  for (const [override, expectedBadge] of badgeCases) {
    const p = loadKettuPluginSandbox({
      serverUrl: 'http://127.0.0.1:8787',
      apiToken: 'tok',
      mockFetch: async () => ({
        status: 200,
        headers: {},
        body: JSON.stringify({
          healthy: true,
          version: '0.2.5',
          apiVersion: 1,
          summary: 'ok',
          counts: { global: 2, project: 0, bot: 0 },
          trashCount: 0,
          embeddedCount: 2,
          ...override,
        }),
      }),
    })
    const cardView = await p.emit('view.data', { view: 'overview-card', locale: 'zh-CN' })
    assert.equal(cardView.blocks[0].items[1].value, expectedBadge)
    assert.ok(cardView.blocks[0].items[1].value.length <= 40)
  }
})

test('createMemoryHttpServer configures reverse-proxy-safe keepAliveTimeout and headersTimeout', async (t) => {
  const config = loadConfig({
    host: '127.0.0.1',
    port: 0,
    dbPath: ':memory:',
    apiToken: 'tok-timeout-check',
    embeddingMode: 'off',
    embeddingApiKey: '',
  })
  const db = new MemoryDatabase(':memory:')
  const embeddings = createEmbeddingClient(config.embedding)
  const service = new HybridMemoryService({ db, embeddings, config })
  const server = createMemoryHttpServer({ service, config })
  t.after(async () => {
    if (server.listening) await new Promise((resolve) => server.close(resolve))
    db.close()
  })
  assert.equal(server.keepAliveTimeout, 65_000)
  assert.equal(server.headersTimeout, 66_000)
  assert.ok(server.headersTimeout > server.keepAliveTimeout)

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const res = await fetch(`http://127.0.0.1:${server.address().port}/healthz`)
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('keep-alive'), 'timeout=65')
})

test('0.2.6 exposes opt-in actions with unchanged permissions and no per-message hooks', () => {
  const manifest = JSON.parse(fs.readFileSync('plugin/plugin.json', 'utf8'))
  const { slots, views, permissions, kettu, mentions } = manifest.extensions['sh.kettu']
  assert.equal(manifest.version, JSON.parse(fs.readFileSync('package.json', 'utf8')).version)
  assert.equal(kettu, '>=0.1.98')
  assert.deepEqual(permissions, ['network.custom', 'sessions.summary'])
  assert.equal(mentions, undefined)
  const plugin = loadKettuPluginSandbox({})
  assert.equal(plugin.listeners.has('session.beforeSend'), false)
  assert.equal(new Set(slots.map((s) => s.id)).size, slots.length)
  for (const slot of slots) {
    if (slot.view) assert.ok(views.some((v) => v.id === slot.view && !v.page))
  }
  const entry = (name) => slots.find((s) => s.slot === name)
  assert.equal(entry('usage.card').view, entry('overview.card').view)
  assert.equal(entry('statusbar.item').view, 'home')
  const menu = slots.filter((s) => s.slot === 'menu.item' && s.when.in.includes('composer'))
  assert.deepEqual(menu.map((s) => s.id), ['find-memory-menu', 'save-memory-draft'])
  for (const item of menu) {
    assert.deepEqual(item.when.in, ['composer'])
    assert.equal(item.of, undefined)
  }
  assert.deepEqual(slots.filter((s) => s.slot === 'composer.action').map((s) => [s.id, s.of]),
    [['find-memory', menu[0].id]])
})

test('composer lookup isolates project, global and sidebar filters and prepares scoped drafts', async (t) => {
  const srv = await startTestServer()
  t.after(srv.close)
  const project = { projectKey: 'p1', projectName: 'First' }
  const scope = { layer: 'project', ...project }
  for (const [target, id, title, body] of [
    [scope, 'rule', '部署规范', '仅在周五发布。'],
    [scope, 'owner', '联系人', '小明\n小林'],
    [{ layer: 'project', projectKey: 'p2' }, 'rule', '另一个项目', '不可混入'],
    [{ layer: 'global' }, 'rule', '全局约定', '全局正文'],
    [{ layer: 'bot', botId: 'ops' }, 'rule', '机器人', '机器人正文'],
  ]) {
    assert.ok((await srv.service.create({ scope: target, id, draft: { title, body } })).ok)
  }
  const drafts = []
  const plugin = loadKettuPluginSandbox({
    serverUrl: srv.baseUrl, apiToken: srv.token, compose: (o) => drafts.push(o),
  })
  const sidebar = { scope: 'project:p2', query: '另一个' }
  plugin.storage.set('home_filter', sidebar)
  const find = (extra) => plugin.emit('slot.run', {
    slot: 'menu.item', in: 'composer', id: 'find-memory-menu', locale: 'zh-CN', text: 'do not upload', ...extra,
  })
  const quick = (await find({ project })).open
  assert.equal(quick.view, 'quick-memory')
  assert.deepEqual(quick.params, { layer: 'project', key: 'p1', name: 'First' })
  assert.deepEqual((await find({ session: project })).open, quick)
  assert.deepEqual((await find({})).open.params, { layer: 'global' })
  assert.equal(await find({ in: 'message', project }), undefined)
  for (const source of [{ project }, { session: project }, {}]) {
    const button = await plugin.emit('slot.run', { slot: 'composer.action', id: 'find-memory', ...source })
    assert.deepEqual(button, await find(source))
  }
  const recent = await plugin.emit('view.data', { ...quick, locale: 'zh-CN' })
  const list = recent.blocks.find((b) => b.type === 'list')
  assert.deepEqual(list.rows.map((r) => r.title).sort(), ['联系人', '部署规范'].sort())
  assert.match(list.title, /最近更新/)
  const search = await plugin.emit('view.action', { ...quick, action: 'search', values: { q: ' 部署 ' } })
  const result = await plugin.emit('view.data', search.open)
  assert.equal(result.blocks[1].rows.length, 1)
  const detail = result.blocks[1].rows[0].actions[0].open
  assert.deepEqual(detail.params, { id: 'rule', layer: 'project', key: 'p1' })
  const global = (await plugin.emit('view.action', {
    ...quick, action: 'search', values: { layer: 'global', q: '全局' },
  })).open
  const globals = await plugin.emit('view.data', global)
  assert.deepEqual(globals.blocks[1].rows.map((r) => r.title), ['全局约定'])
  assert.deepEqual(plugin.storage.get('home_filter'), sidebar)
  assert.doesNotMatch(JSON.stringify([...plugin.storage]), /do not upload/)
  const detailView = await plugin.emit('view.data', detail)
  assert.ok(detailView.blocks.some((b) => b.actions?.find((a) => a.id === 'compose-memory')))
  assert.equal(detailView.blocks.find((b) => b.id === 'plain-text').blocks[0].code, '仅在周五发布。')
  assert.equal(drafts.length, 0)
  await plugin.emit('view.action', { ...detail, action: 'compose-memory' })
  assert.equal(drafts[0].project, 'p1')
  assert.match(drafts[0].text, /> 部署规范\n> 仅在周五发布。/)
  const select = recent.blocks.find((b) => b.type === 'disclosure').blocks[0]
  const batch = { ...quick, action: select.submit.id, block: select.id, values: { ids: ['owner', 'rule'] } }
  await plugin.emit('view.action', batch)
  assert.equal(drafts[1].project, 'p1')
  assert.match(drafts[1].text, /> 小明\n> 小林[\s\S]*周五/)
  assert.doesNotMatch(drafts[1].text, /不可混入|全局正文|机器人正文/)
  await plugin.emit('view.action', { ...globals.blocks[1].rows[0].actions[0].open, action: 'compose-memory' })
  assert.equal(Object.hasOwn(drafts[2], 'project'), false)
  assert.match(drafts[2].text, /全局正文/)
  await plugin.emit('view.action', {
    view: 'memory-detail', action: 'compose-memory', params: { layer: 'bot', key: 'ops', id: 'rule' },
  })
  assert.equal(drafts[3].project, null)
  assert.match(drafts[3].text, /机器人正文/)
  assert.ok((await plugin.emit('view.action', { ...batch, params: global.params })).error)
  for (const ids of [[], ['rule', 'rule'], ['a', 'b', 'c', 'd', 'e', 'f']]) {
    assert.ok((await plugin.emit('view.action', { ...batch, values: { ids } })).error)
  }
  srv.service.delete({ scope, id: 'owner' })
  assert.ok((await plugin.emit('view.action', batch)).error)
  assert.equal(drafts.length, 4)
  const older = loadKettuPluginSandbox({ serverUrl: srv.baseUrl, apiToken: srv.token })
  const failed = await older.emit('view.action', { ...detail, action: 'compose-memory', locale: 'zh-CN' })
  assert.match(failed.error, /0\.1\.111.*手动复制/)
})

test('composer ignores unsent content during lookup and saves a draft only after confirmation', async (t) => {
  const srv = await startTestServer()
  t.after(srv.close)
  const calls = []
  const plugin = loadKettuPluginSandbox({
    serverUrl: srv.baseUrl, apiToken: srv.token,
    mockFetch: async (url, init) => {
      calls.push([url, init.body])
      const res = await fetch(url, init)
      return { status: res.status, body: await res.text() }
    },
  })
  const text = '尚未发送\n' + '长'.repeat(2100)
  const project = { projectKey: 'new', projectName: '新项目' }
  const menu = { slot: 'menu.item', id: 'save-memory-draft', in: 'composer', text, project, locale: 'zh-CN' }
  const lookup = await plugin.emit('slot.run', { ...menu, id: 'find-memory-menu' })
  await plugin.emit('view.data', lookup.open)
  assert.equal(JSON.parse(calls[0][1]).query, '')
  for (const bad of [{ text: '  ' }, { cut: true }, { text: 'a'.repeat(8001) }]) {
    assert.ok((await plugin.emit('slot.run', { ...menu, ...bad })).error)
  }
  const save = (await plugin.emit('slot.run', menu)).open
  const form = await plugin.emit('view.data', save)
  const values = Object.fromEntries(form.fields.map((f) => [f.key, f.value]))
  assert.equal(values.scope, 'project:new')
  assert.equal(values.keepFull, true)
  assert.equal(values.body.length, 2000)
  assert.doesNotMatch(JSON.stringify([calls, save, [...plugin.storage]]), /尚未发送/)
  const action = { ...save, action: 'save', values }
  assert.ok((await plugin.emit('view.action', { ...action, values: { ...values, scope: '' } })).error)
  const created = await plugin.emit('view.action', action)
  const id = created.open.params.id
  assert.equal(srv.service.get({ scope: { layer: 'project', ...project }, id }).body, text)
  assert.ok((await plugin.emit('view.action', action)).error)
  assert.equal(calls.filter(([url]) => url.endsWith('/create')).length, 1)
  const pending = (await plugin.emit('slot.run', menu)).open
  await plugin.emit('settings.changed', {})
  const stale = await plugin.emit('view.action', { ...action, params: pending.params })
  assert.match(stale.error, /expired/)
  assert.equal(calls.filter(([url]) => url.endsWith('/create')).length, 1)
})

test('usage card and on-demand review use real HTTP stats and isolated memory pairs', async (t) => {
  const srv = await startTestServer()
  t.after(srv.close)
  const scope = { layer: 'project', projectKey: 'docs', projectName: 'Docs' }
  for (const id of ['one', 'two']) {
    await srv.service.create({ scope, id, draft: { title: '发版', body: '周五' } })
  }
  const plugin = loadKettuPluginSandbox({ serverUrl: srv.baseUrl, apiToken: srv.token })
  const card = await plugin.emit('view.data', {
    view: 'overview-card', subject: { slot: 'usage.card', id: 'memory-usage' }, locale: 'zh-CN',
  })
  const calls = card.blocks[0].items.find((item) => item.label.includes('云端调用'))
  assert.equal(calls.value, 0)
  const review = card.blocks[1].actions.find((a) => a.id === 'review-pairs').open
  assert.equal((await plugin.emit('view.data', review)).blocks[1].rows.length, 0)
  const selected = await plugin.emit('view.action', {
    ...review, action: 'review', values: { scope: 'project:docs' },
  })
  const page = await plugin.emit('view.data', { ...selected.open, locale: 'zh-CN' })
  const pairs = page.blocks[1].rows
  assert.equal(pairs.length, 1)
  assert.equal(pairs[0].badges[0].text, '完全重复')
  assert.deepEqual(pairs[0].actions.map((a) => a.open.params.id).sort(), ['one', 'two'])
  assert.ok(pairs[0].actions.every((a) => a.open.params.key === 'docs'))
})

test('status bar coalesces requests and isolates optional usage errors and private data', async () => {
  let statusCalls = 0
  let status = 200
  let usage = [{ calls: 3, failed: 1, input: 50, output: 10 }, { calls: 2, failed: 0, input: 12, output: 3 }]
  const plugin = loadKettuPluginSandbox({
    serverUrl: 'https://test.invalid', apiToken: 'private-token',
    mockFetch: async (url) => {
      if (url.endsWith('/v1/ai/status')) {
        return usage ? { status: 200, body: JSON.stringify({ usage }) } : { status: 404, body: 'private' }
      }
      assert.ok(url.endsWith('/v1/memory/status'))
      statusCalls++
      return { status, body: JSON.stringify({
        healthy: true, version: '0.2.5', apiVersion: 1, summary: 'private body',
        counts: { global: 2, project: 1, bot: 0 },
        embeddingEnabled: true, embeddingState: 'timeout', embeddingMode: 'remote',
        localSemantic: { state: 'ready', indexed: 2, total: 3, failed: 0, pending: 1 },
      }) }
    },
  })
  const bar = { slot: 'statusbar.item', id: 'memory-status', locale: 'zh-CN' }
  const [zh, en] = await Promise.all([plugin.emit('slot.item', bar), plugin.emit('slot.item', { ...bar, locale: 'en' })])
  assert.equal(statusCalls, 1)
  assert.match(zh.text, /云端超时.*本地语义/)
  assert.match(en.text, /Cloud timeout/)
  assert.equal(zh.refreshSeconds, 60)
  const args = { view: 'overview-card', subject: { slot: 'usage.card' }, locale: 'zh-CN' }
  const card = await plugin.emit('view.data', args)
  assert.equal(card.blocks[0].items.at(-2).value, '2 / 3')
  assert.equal(card.blocks[0].items.at(-1).value, 5)
  assert.match(card.blocks[0].items.at(-1).note, /失败 1.*75 tokens/)
  usage = null
  const older = await plugin.emit('view.data', args)
  assert.equal(older.blocks[0].items[0].value, 3)
  assert.equal(older.blocks[0].items.at(-1).value, '—')
  status = 401
  await plugin.emit('settings.changed', {})
  const error = await plugin.emit('slot.item', bar)
  assert.equal(error.tone, 'danger')
  assert.match(error.detail, /核对 API 令牌/)
  assert.doesNotMatch(JSON.stringify([zh, en, error, older]), /private/)
})
