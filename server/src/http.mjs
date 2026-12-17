import { readFileSync } from 'node:fs'
import crypto from 'node:crypto'
import http from 'node:http'
import { MemoryServiceError } from './service.mjs'

const files = new Map(
  [
    ['/', ['index.html', 'text/html']],
    ['/intelligence.js', ['intelligence.js', 'text/javascript']],
    ['/controls.js', ['controls.js', 'text/javascript']],
    ['/usage.js', ['usage.js', 'text/javascript']],
    ['/app.js', ['app.js', 'text/javascript']],
    ['/app.css', ['app.css', 'text/css']],
  ].map(([route, [file, type]]) => [
    route,
    {
      type,
      content: readFileSync(new URL('../web/' + file, import.meta.url)),
    },
  ]),
)

const MAX_BODY_BYTES = 512 * 1024

function safeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length || a.length === 0) return false
  return crypto.timingSafeEqual(a, b)
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload, 'utf8'),
    'cache-control': 'no-store',
  })
  res.end(payload)
}

async function readJsonBody(req) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > MAX_BODY_BYTES) {
      throw new MemoryServiceError('invalid_params', 'Request body exceeds 512 KB limit', 413)
    }
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  try {
    return JSON.parse(raw)
  } catch {
    throw new MemoryServiceError('invalid_params', 'Request body must be valid JSON', 400)
  }
}

function checkAuth(req, config) {
  if (!config.apiToken) {
    if (config.allowUnauthenticated) return true
    return false
  }
  const auth = req.headers.authorization || ''
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim())
  if (!match) return false
  return safeTokenEqual(match[1].trim(), config.apiToken)
}

export function createMemoryHttpServer({ service, config, log = () => {} }) {
  return http.createServer(async (req, res) => {
    let url
    try {
      url = new URL(req.url || '/', 'http://localhost')
    } catch {
      return sendJson(res, 400, { ok: false, code: 'invalid_params' })
    }
    const method = (req.method || 'GET').toUpperCase()

    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'",
    )
    if (method === 'GET' && files.has(url.pathname)) {
      const { type, content } = files.get(url.pathname)
      res.writeHead(200, { 'content-type': type + '; charset=utf-8', 'cache-control': 'no-store' })
      return res.end(content)
    }

    // Unauthenticated minimal liveness probe
    if (method === 'GET' && url.pathname === '/healthz') {
      return sendJson(res, 200, { ok: true })
    }

    if (!checkAuth(req, config)) {
      return sendJson(res, 401, {
        ok: false,
        code: 'auth_failed',
        message: 'Missing or invalid Bearer API token',
      })
    }

    try {
      if (method === 'POST' && url.pathname.startsWith('/v1/ai/')) {
        if (!config.apiToken) return sendJson(res, 403, { ok: false, code: 'auth_required' })
        const action = url.pathname.slice('/v1/ai/'.length)
        return sendJson(res, 200, await service.intelligent(action, await readJsonBody(req)))
      }
      if (method === 'POST' && url.pathname.startsWith('/v1/manage/')) {
        const action = url.pathname.slice('/v1/manage/'.length)
        return sendJson(res, 200, service.manage(action, await readJsonBody(req)))
      }
      if (method === 'GET' && url.pathname === '/v1/scopes') {
        return sendJson(res, 200, { scopes: service.db.scopeKeys() })
      }
      if (method === 'GET' && url.pathname === '/v1/status') {
        return sendJson(res, 200, service.getStatus())
      }
      if (method === 'POST' && url.pathname === '/v1/memory/status') {
        return sendJson(res, 200, service.getStatus())
      }
      if (method === 'POST' && url.pathname === '/v1/memory/session-context') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, service.getSessionContext(body))
      }
      if (method === 'POST' && url.pathname === '/v1/memory/list') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, await service.list(body))
      }
      if (method === 'POST' && url.pathname === '/v1/memory/get') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, { entry: service.get(body) })
      }
      if (method === 'POST' && url.pathname === '/v1/memory/similar') {
        return sendJson(res, 200, service.similar(await readJsonBody(req)))
      }
      if (method === 'POST' && url.pathname === '/v1/memory/create') {
        const body = await readJsonBody(req)
        const result = await service.create(body)
        return sendJson(res, result.ok ? 200 : result.code === 'duplicate' ? 409 : 400, result)
      }
      if (method === 'POST' && url.pathname === '/v1/memory/update') {
        const body = await readJsonBody(req)
        const result = await service.update(body)
        return sendJson(res, result.ok ? 200 : result.code === 'not_found' ? 404 : 400, result)
      }
      if (method === 'POST' && url.pathname === '/v1/memory/delete') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, service.delete(body))
      }

      // Trash & revision endpoints (powers both Kettu plugin Trash view and CLI/Web tools)
      if (method === 'GET' && url.pathname === '/v1/trash') {
        const limit = Math.min(
          200,
          Math.max(1, Number.parseInt(url.searchParams.get('limit'), 10) || 100),
        )
        const scopeKey = url.searchParams.get('scopeKey') || null
        const offset = Number(url.searchParams.get('offset') ?? 0)
        if (!Number.isSafeInteger(offset) || offset < 0)
          throw new MemoryServiceError('invalid_params', 'Invalid offset')
        const items = service.listTrash({ scopeKey, offset, limit })
        if (url.searchParams.get('compact') === 'true') {
          for (const { entry } of items) entry.body = Array.from(entry.body).slice(0, 260).join('')
        }
        const total = service.db.countTrash(scopeKey)
        return sendJson(res, 200, { items, total, hasMore: offset + items.length < total })
      }
      if (method === 'POST' && url.pathname === '/v1/trash/restore') {
        const body = await readJsonBody(req)
        const result = service.restoreTrash(body)
        return sendJson(res, result.ok ? 200 : 404, result)
      }
      if (method === 'POST' && url.pathname === '/v1/trash/purge') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, service.purgeTrash(body))
      }
      if (method === 'GET' && url.pathname === '/v1/revisions') {
        const scopeKey = url.searchParams.get('scopeKey') || ''
        const id = url.searchParams.get('id') || ''
        const limit = Number.parseInt(url.searchParams.get('limit') || '30', 10)
        return sendJson(res, 200, {
          revisions: service.listRevisions({
            scopeKey,
            id,
            limit: Number.isFinite(limit) ? limit : 30,
          }),
        })
      }
      if (method === 'POST' && url.pathname === '/v1/import') {
        const body = await readJsonBody(req)
        const result = await service.importEntries(body.entries, {
          overwrite: body.overwrite === true,
        })
        return sendJson(res, 200, result)
      }
      if (method === 'GET' && url.pathname === '/v1/export') {
        const includeDeleted = url.searchParams.get('includeDeleted') === 'true'
        return sendJson(res, 200, {
          entries: service.exportEntries({
            includeDeleted,
            includeArchived: url.searchParams.get('includeArchived') === 'true',
          }),
        })
      }

      return sendJson(res, 404, {
        ok: false,
        code: 'not_found',
        message: `Unknown route: ${method} ${url.pathname}`,
      })
    } catch (err) {
      if (err instanceof MemoryServiceError) {
        return sendJson(res, err.status, {
          ok: false,
          code: err.code,
          message: err.message,
        })
      }
      log('error', `Unhandled error on ${method} ${url.pathname}: ${err?.stack || err}`)
      return sendJson(res, 500, {
        ok: false,
        code: 'failed',
        message: 'Internal server error',
      })
    }
  })
}
