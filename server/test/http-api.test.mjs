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
  appLocale,
  failStatusSet = false,
  withConsole = true,
}) {
  const listeners = new Map()
  let lastStatus = null
  const kettu = {
    on(event, fn) {
      listeners.set(event, fn)
      return () => listeners.delete(event)
    },
    async call(name, ...args) {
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
