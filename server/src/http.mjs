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
const SESSION_COOKIE = 'khm_session'
const REMEMBER_TTL_MS = 30 * 24 * 60 * 60 * 1000
const TRANSIENT_TTL_MS = 24 * 60 * 60 * 1000
const LOGIN_WINDOW_MS = 5 * 60 * 1000
const LOGIN_MAX_FAILURES = 20
const LOGIN_MAX_INFLIGHT = 5
const BEARER_MAX_FAILURES = 60
const KEEP_ALIVE_TIMEOUT_MS = 65_000
const HEADERS_TIMEOUT_MS = 66_000

function safeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length || a.length === 0) return false
  return crypto.timingSafeEqual(a, b)
}

function hashSessionToken(raw) {
  return crypto.createHash('sha256').update('khm-web-session:' + raw).digest('hex')
}

function tokenFingerprint(apiToken) {
  return crypto.createHash('sha256').update('khm-token-fp:' + apiToken).digest('hex')
}

function parseCookie(header, name) {
  if (!header || typeof header !== 'string') return ''
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim()
  }
  return ''
}

function isLoopbackHost(host) {
  const h = String(host || '').trim().toLowerCase()
  return (
    h === 'localhost' ||
    h.startsWith('localhost:') ||
    h === '127.0.0.1' ||
    h.startsWith('127.0.0.1:') ||
    h === '[::1]' ||
    h.startsWith('[::1]:')
  )
}

function isTrustedProxyPeer(remoteAddress) {
  const addr = String(remoteAddress || '')
    .trim()
    .toLowerCase()
    .replace(/^::ffff:/, '')
  if (!addr) return false
  if (addr === '::1' || addr.startsWith('127.')) return true
  if (addr.startsWith('10.') || addr.startsWith('192.168.')) return true
  const m172 = /^172\.(\d+)\./.exec(addr)
  if (m172) {
    const second = Number(m172[1])
    if (second >= 16 && second <= 31) return true
  }
  if (addr.startsWith('fc') || addr.startsWith('fd')) return true
  return false
}

function trustProxy(req, config) {
  return (
    Boolean(config.allowProxyHttp ?? process.env.ALLOW_PROXY_HTTP === 'true') &&
    isTrustedProxyPeer(req.socket?.remoteAddress)
  )
}

function isSecureRequest(req, config) {
  if (req.socket?.encrypted) return true
  if (trustProxy(req, config)) {
    const proto = String(req.headers['x-forwarded-proto'] || '')
      .split(',')[0]
      .trim()
      .toLowerCase()
    if (proto === 'https') return true
  }
  return /^https:/i.test(config.publicBaseUrl || '') && !isLoopbackHost(req.headers.host)
}

function formatSessionCookie(value, { secure, maxAge }) {
  const parts = [`${SESSION_COOKIE}=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Strict']
  if (secure) parts.push('Secure')
  if (maxAge !== undefined) parts.push(`Max-Age=${maxAge}`)
  return parts.join('; ')
}

function hasValidWebContext(req, config) {
  if (req.headers['x-khm-session'] !== '1') return false
  const fetchSite = req.headers['sec-fetch-site']
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') return false
  const host = String(req.headers.host || '').trim().toLowerCase()
  const origin = req.headers.origin
  let parsed = null
  if (origin) {
    try {
      parsed = new URL(origin)
    } catch {
      return false
    }
  }
  if (config.publicBaseUrl && !isLoopbackHost(host)) {
    let canonical
    try {
      canonical = new URL(config.publicBaseUrl)
    } catch {
      return false
    }
    if (!host || host !== canonical.host.toLowerCase()) return false
    return !parsed || parsed.origin === canonical.origin
  }
  if (!parsed) return true
  if (!host) return false
  const expectedProtocol = isSecureRequest(req, config) ? 'https:' : 'http:'
  return parsed.protocol === expectedProtocol && parsed.host.toLowerCase() === host
}

function clientKey(req, config) {
  if (trustProxy(req, config)) {
    const parts = String(req.headers['x-forwarded-for'] || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
    if (parts.length) return parts[parts.length - 1]
  }
  return req.socket?.remoteAddress || 'unknown'
}

function sendJson(res, status, body, extraHeaders = {}) {
  if (res.headersSent || res.writableEnded) return
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload, 'utf8'),
    'cache-control': 'no-store',
    ...extraHeaders,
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

function checkAuth(req, config, service) {
  if (!config.apiToken) {
    if (config.allowUnauthenticated) return { ok: true, kind: 'unauthenticated' }
    return { ok: false, kind: 'none' }
  }
  const auth = req.headers.authorization || ''
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim())
  if (match) {
    return { ok: safeTokenEqual(match[1].trim(), config.apiToken), kind: 'bearer' }
  }
  if (!service?.db?.hasValidWebSession || !hasValidWebContext(req, config)) {
    return { ok: false, kind: 'none' }
  }
  const raw = parseCookie(req.headers.cookie, SESSION_COOKIE)
  if (!raw || raw.length > 256) return { ok: false, kind: 'cookie' }
  return {
    ok: service.db.hasValidWebSession(
      hashSessionToken(raw),
      tokenFingerprint(config.apiToken),
      Date.now(),
    ),
    kind: 'cookie',
  }
}

function createWindowLimiter(maxFailures) {
  const map = new Map()
  return {
    isLimited(key, now) {
      const list = map.get(key)
      if (!list) return false
      const recent = list.filter((ts) => now - ts < LOGIN_WINDOW_MS)
      if (!recent.length) {
        map.delete(key)
        return false
      }
      map.set(key, recent)
      return recent.length >= maxFailures
    },
    record(key, now) {
      if (map.size >= 1000 && !map.has(key)) {
        const oldest = map.keys().next().value
        if (oldest !== undefined) map.delete(oldest)
      }
      const recent = (map.get(key) || []).filter((ts) => now - ts < LOGIN_WINDOW_MS)
      recent.push(now)
      map.set(key, recent)
    },
    clear(key) {
      map.delete(key)
    },
  }
}

export function createMemoryHttpServer({ service, config, log = () => {} }) {
  const loginFailures = createWindowLimiter(LOGIN_MAX_FAILURES)
  const bearerFailures = createWindowLimiter(BEARER_MAX_FAILURES)
  const loginInFlight = new Map()

  const server = http.createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase()
    let pathname = req.url || '/'
    try {
      let url
      try {
        url = new URL(req.url || '/', 'http://localhost')
        pathname = url.pathname
      } catch {
        return sendJson(res, 400, { ok: false, code: 'invalid_params' })
      }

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

      if (url.pathname === '/v1/session' && method === 'GET') {
        if (!hasValidWebContext(req, config)) {
          return sendJson(res, 403, {
            ok: false,
            code: 'forbidden',
            message: 'Invalid session request',
          })
        }
        const ip = clientKey(req, config)
        const hasBearer = /^Bearer\s+.+$/i.test((req.headers.authorization || '').trim())
        if (hasBearer && bearerFailures.isLimited(ip, Date.now())) {
          return sendJson(res, 429, {
            ok: false,
            code: 'limited',
            message: 'Too many failed authentication attempts. Try again later.',
          })
        }
        const authResult = checkAuth(req, config, service)
        if (authResult.kind === 'bearer') {
          if (authResult.ok) bearerFailures.clear(ip)
          else bearerFailures.record(ip, Date.now())
        }
        const authenticated = authResult.ok
        const raw = parseCookie(req.headers.cookie, SESSION_COOKIE)
        const headers =
          !authenticated && raw
            ? {
                'set-cookie': formatSessionCookie('', {
                  secure: isSecureRequest(req, config),
                  maxAge: 0,
                }),
              }
            : {}
        return sendJson(
          res,
          200,
          { ok: true, authenticated, requiresAuth: Boolean(config.apiToken) },
          headers,
        )
      }

      if (url.pathname === '/v1/session/login' && method === 'POST') {
        if (!hasValidWebContext(req, config)) {
          return sendJson(res, 403, {
            ok: false,
            code: 'forbidden',
            message: 'Invalid session request',
          })
        }
        const now = Date.now()
        const ip = clientKey(req, config)
        const active = loginInFlight.get(ip) || 0
        if (loginFailures.isLimited(ip, now) || active >= LOGIN_MAX_INFLIGHT) {
          return sendJson(res, 429, {
            ok: false,
            code: 'limited',
            message: 'Too many failed login attempts. Try again later.',
          })
        }
        loginInFlight.set(ip, active + 1)
        try {
          const body = await readJsonBody(req)
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            throw new MemoryServiceError('invalid_params', 'Request body must be a JSON object', 400)
          }
          if (body.remember !== undefined && typeof body.remember !== 'boolean') {
            throw new MemoryServiceError('invalid_params', 'remember must be a boolean', 400)
          }
          const remember = body.remember !== false
          if (!config.apiToken) {
            if (config.allowUnauthenticated) {
              return sendJson(res, 200, {
                ok: true,
                authenticated: true,
                remember: false,
                requiresAuth: false,
              })
            }
            return sendJson(res, 401, {
              ok: false,
              code: 'auth_failed',
              message: 'API token not configured',
            })
          }
          const provided = typeof body.token === 'string' ? body.token.trim() : ''
          if (!safeTokenEqual(provided, config.apiToken)) {
            loginFailures.record(ip, Date.now())
            return sendJson(res, 401, {
              ok: false,
              code: 'auth_failed',
              message: 'Missing or invalid Bearer API token',
            })
          }
          loginFailures.clear(ip)
          if (!service?.db?.createWebSession) {
            return sendJson(res, 503, {
              ok: false,
              code: 'failed',
              message: 'Session store unavailable',
            })
          }
          const prev = parseCookie(req.headers.cookie, SESSION_COOKIE)
          if (prev && service?.db?.deleteWebSession) {
            service.db.deleteWebSession(hashSessionToken(prev))
          }
          const rawSession = crypto.randomBytes(32).toString('base64url')
          const ttlMs = remember ? REMEMBER_TTL_MS : TRANSIENT_TTL_MS
          service.db.createWebSession({
            tokenHash: hashSessionToken(rawSession),
            tokenFp: tokenFingerprint(config.apiToken),
            remember,
            now: Date.now(),
            ttlMs,
          })
          const cookie = formatSessionCookie(rawSession, {
            secure: isSecureRequest(req, config),
            maxAge: remember ? Math.floor(REMEMBER_TTL_MS / 1000) : undefined,
          })
          return sendJson(
            res,
            200,
            { ok: true, authenticated: true, remember, requiresAuth: true },
            { 'set-cookie': cookie },
          )
        } finally {
          const left = (loginInFlight.get(ip) || 1) - 1
          if (left <= 0) loginInFlight.delete(ip)
          else loginInFlight.set(ip, left)
        }
      }

      if (url.pathname === '/v1/session/logout' && method === 'POST') {
        if (!hasValidWebContext(req, config)) {
          return sendJson(res, 403, {
            ok: false,
            code: 'forbidden',
            message: 'Invalid session request',
          })
        }
        const raw = parseCookie(req.headers.cookie, SESSION_COOKIE)
        if (raw && service?.db?.deleteWebSession) {
          service.db.deleteWebSession(hashSessionToken(raw))
        }
        return sendJson(
          res,
          200,
          { ok: true },
          {
            'set-cookie': formatSessionCookie('', {
              secure: isSecureRequest(req, config),
              maxAge: 0,
            }),
          },
        )
      }

      const ip = clientKey(req, config)
      const hasBearer = /^Bearer\s+.+$/i.test((req.headers.authorization || '').trim())
      if (hasBearer && bearerFailures.isLimited(ip, Date.now())) {
        return sendJson(res, 429, {
          ok: false,
          code: 'limited',
          message: 'Too many failed authentication attempts. Try again later.',
        })
      }
      const authResult = checkAuth(req, config, service)
      if (!authResult.ok) {
        if (authResult.kind === 'bearer') bearerFailures.record(ip, Date.now())
        return sendJson(res, 401, {
          ok: false,
          code: 'auth_failed',
          message: 'Missing or invalid Bearer API token',
        })
      }
      if (authResult.kind === 'bearer') bearerFailures.clear(ip)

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
        return sendJson(res, 200, {
          scopes: service.db.scopeKeys(),
          details: service.db.scopeDetails(),
        })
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
      if (method === 'POST' && url.pathname === '/v1/memory/search-all') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, await service.searchAll(body))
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
      log('error', `Unhandled error on ${method} ${pathname}: ${err?.stack || err}`)
      return sendJson(res, 500, {
        ok: false,
        code: 'failed',
        message: 'Internal server error',
      })
    }
  })

  // Keep upstream sockets alive longer than typical reverse-proxy idle pools (e.g. Caddy/Nginx)
  // and keep headersTimeout strictly above keepAliveTimeout per Node.js guidance.
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS
  server.headersTimeout = HEADERS_TIMEOUT_MS

  return server
}
