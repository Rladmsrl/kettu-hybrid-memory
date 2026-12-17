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
function loadKettuPluginSandbox({ serverUrl, apiToken, mockFetch }) {
  const listeners = new Map()
  let lastStatus = null
  const kettu = {
    on(event, fn) {
      listeners.set(event, fn)
      return () => listeners.delete(event)
    },
    async call(name, ...args) {
      if (name === 'settings.get') {
        if (args[0] === 'serverUrl') return serverUrl
        throw new Error(`Unknown setting: ${args[0]}`)
      }
      if (name === 'settings.secret') {
        if (args[0] === 'apiToken') return apiToken
        throw new Error(`Unknown secret: ${args[0]}`)
      }
      if (name === 'status.set') {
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
    console,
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
    assert.ok(plugin.getStatusBanner().includes('0 active'))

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
  for (const [url, response, match] of [
    ['', null, /Set URL/],
    ['local', { status: 401, body: 'private' }, /Check API/],
    ['local', null, /timed out/],
    ['local', { status: 200, body: JSON.stringify(base) }, /0\.2\.x.*0\.2\.2/],
    [
      'local',
      { status: 200, body: JSON.stringify({ ...base, version: '0.2.1', apiVersion: 1 }) },
      /0\.2\.1.*云端自动整理需 0\.2\.2/,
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
      /Vector failed/,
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
    await plugin.emit('settings.changed', {})
    assert.match(plugin.getStatusBanner(), match)
    assert.doesNotMatch(plugin.getStatusBanner(), /private/)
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
