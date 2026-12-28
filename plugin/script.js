// Hybrid Memory 0.2.6 · Kettu >=0.1.98. ui.compose is optional (0.1.111+).

const SESSION_CONTEXT_TIMEOUT_MS = 1200
const STATUS_TIMEOUT_MS = 4000
const CALL_TIMEOUT_MS = 12000
const SEARCH_TIMEOUT_MS = 4000
const STATUS_SYNC_COOLDOWN_MS = 5000
const VIEW_STATUS_GRACE_MS = 250
const FORM_BODY_MAX = 2000
const SERVER_BODY_MAX = 8000
const HOME_PAGE_SIZE = 20
const MAX_FORM_CHOICES = 50
const QUICK_LIMIT = 10
const COMPOSE_LIMIT = 5
const DRAFT_LIMIT = 5

// An unsent composer draft must never enter persistent plugin storage.
const composerDrafts = new Map()

let lastStatusSyncAt = 0
let statusSeq = 0
let inflightViewSync = null
let statusItemRequest = null

// In-memory fallback store for test sandboxes that do not implement kettu storage.*.
const memoryStore = new Map()
let fallbackCounter = 0

async function storageGet(key) {
  try {
    const val = await kettu.call('storage.get', key)
    if (val !== undefined) return val
  } catch {
    // Fallback when running inside minimal test sandboxes.
  }
  return memoryStore.has(key) ? memoryStore.get(key) : null
}

async function storageSet(key, value) {
  memoryStore.set(key, value)
  try {
    await kettu.call('storage.set', key, value)
  } catch {
    // Ignore in sandboxes without storage.set.
  }
}

async function storageDelete(key) {
  memoryStore.delete(key)
  try {
    await kettu.call('storage.delete', key)
  } catch {
    // Ignore in sandboxes without storage.delete.
  }
}

async function randomHex(bytes = 8) {
  try {
    const raw = await kettu.call('random.bytes', bytes)
    if (typeof raw === 'string' && raw.length > 0) {
      return raw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32) || String(++fallbackCounter)
    }
  } catch {
    // Fallback below.
  }
  return `${Date.now().toString(36)}-${(++fallbackCounter).toString(36)}-${Math.floor(Math.random() * 1e9).toString(36)}`
}

async function refreshViews(viewNames) {
  statusItemRequest = null
  const list = Array.isArray(viewNames) ? viewNames : ['home', 'overview-card']
  for (const view of list) {
    try {
      await kettu.call('views.refresh', { view })
    } catch {
      // Older hosts or test sandboxes may not expose views.refresh.
    }
  }
}

function clipChars(str, max) {
  const s = String(str ?? '')
  if (s.length <= max) return s
  const arr = Array.from(s)
  return arr.length <= max ? s : arr.slice(0, max).join('')
}

function oneLine(str) {
  return String(str ?? '')
    .replace(/\s+/g, ' ')
    .trim()
}

function hashRef(text) {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  const str = String(text ?? '')
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i)
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0
  }
  return `r_${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`
}

function isZhLocale(locale) {
  return typeof locale === 'string' && locale.trim().toLowerCase().startsWith('zh')
}

async function readConnectionConfig() {
  const rawUrl = await kettu.call('settings.get', 'serverUrl')
  const token = await kettu.call('settings.secret', 'apiToken')
  const baseUrl = typeof rawUrl === 'string' ? rawUrl.trim().replace(/\/+$/, '') : ''
  const apiToken = typeof token === 'string' ? token.trim() : ''
  if (!baseUrl || !apiToken) {
    return {
      ok: false,
      code: 'needs_setup',
      message: '请在「混合记忆」填写服务地址和 API 令牌 / Set the URL and API token in Hybrid Memory.',
    }
  }
  if (
    !/^(?:https:\/\/[^\s/?#@\\]+|http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?)(?:\/[^\s?#\\]*)?$/i.test(
      baseUrl,
    )
  ) {
    return {
      ok: false,
      code: 'needs_setup',
      message: '远程服务请用 HTTPS，本机可用回环地址 / Use HTTPS or a local loopback URL.',
    }
  }
  return { ok: true, baseUrl, apiToken }
}

function mapHttpErrorCode(status, bodyCode) {
  if (bodyCode === 'conflict') return 'failed'
  const valid = {
    needs_setup: true,
    auth_failed: true,
    rate_limited: true,
    quota_exceeded: true,
    duplicate: true,
    not_found: true,
    read_only: true,
    timeout: true,
    invalid_response: true,
    invalid_params: true,
    failed: true,
  }
  if (typeof bodyCode === 'string' && valid[bodyCode]) return bodyCode
  if (status === 401 || status === 403) return 'auth_failed'
  if (status === 404) return 'not_found'
  if (status === 409) return 'duplicate'
  if (status === 429) return 'rate_limited'
  if (status >= 400 && status < 500) return 'invalid_params'
  return 'failed'
}

async function apiRequest(method, path, payload, timeoutMs) {
  const cfg = await readConnectionConfig()
  if (!cfg.ok) return cfg

  const init = {
    method,
    headers: {
      authorization: `Bearer ${cfg.apiToken}`,
      accept: 'application/json',
    },
    timeoutMs: timeoutMs || CALL_TIMEOUT_MS,
  }
  if (payload !== undefined && method !== 'GET' && method !== 'HEAD') {
    init.headers['content-type'] = 'application/json'
    init.body = JSON.stringify(payload)
  }

  let res
  try {
    res = await kettu.call('network.fetch', `${cfg.baseUrl}${path}`, init)
  } catch (err) {
    const msg = String((err && err.message) || err || 'Network request failed')
    const isTimeout = /timeout|timed out|abort/i.test(msg)
    return {
      ok: false,
      code: isTimeout ? 'timeout' : 'failed',
      message: isTimeout ? '连接超时 / Timeout' : '检查服务地址和网络权限 / Check URL and network permission',
    }
  }

  if (!res || !Number.isInteger(res.status)) {
    return { ok: false, code: 'invalid_response', message: 'Missing HTTP response status' }
  }
  if (res.status === 401 || res.status === 403)
    return { ok: false, code: 'auth_failed', message: '请核对令牌 / Check API token' }
  let parsed = null
  if (res.body && res.body.length > 0) {
    try {
      parsed = JSON.parse(res.body)
    } catch {
      return {
        ok: false,
        code: 'invalid_response',
        message: `Server returned non-JSON response (HTTP ${res.status})`,
      }
    }
  }

  if (res.status < 200 || res.status >= 300) {
    return {
      ok: false,
      code: mapHttpErrorCode(res.status, parsed && parsed.code),
      message:
        (parsed && typeof parsed.message === 'string' && parsed.message.trim()) ||
        `Memory server returned HTTP ${res.status}`,
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, code: 'invalid_response', message: 'Expected a JSON object' }
  }
  if (
    path === '/v1/memory/status' &&
    (typeof parsed.healthy !== 'boolean' ||
      typeof parsed.summary !== 'string' ||
      !parsed.summary.trim() ||
      !['global', 'project', 'bot'].every(
        (key) =>
          parsed.counts && Number.isSafeInteger(parsed.counts[key]) && parsed.counts[key] >= 0,
      ))
  ) {
    return { ok: false, code: 'invalid_response', message: 'Invalid memory server status' }
  }
  return { ok: true, data: parsed, baseUrl: cfg.baseUrl }
}

async function setStatusSafe(text) {
  try {
    await kettu.call('status.set', text ? String(text).slice(0, 120) : null)
  } catch {
    if (typeof console !== 'undefined' && console && typeof console.warn === 'function') {
      console.warn('status.set failed')
    }
  }
}

function waitAtMost(promise, ms) {
  let id
  return Promise.race([
    promise,
    new Promise((resolve) => {
      id = setTimeout(resolve, ms)
    }),
  ]).finally(() => {
    if (id !== undefined) clearTimeout(id)
  })
}

async function resolveIsZh(payload) {
  const hint = payload && typeof payload.locale === 'string' ? payload.locale.trim() : ''
  if (hint) return hint.toLowerCase().startsWith('zh')
  try {
    const appLocale = await kettu.call('app.locale')
    if (typeof appLocale === 'string' && appLocale.trim()) {
      return appLocale.trim().toLowerCase().startsWith('zh')
    }
  } catch {
    // Older hosts or test sandboxes may not expose app.locale.
  }
  return true
}

const CONFIG_STATES = {
  unconfigured: true,
  missing_key: true,
  invalid_config: true,
  invalid_budget: true,
}

function formatErrorMessage(code, isZh) {
  const messages = isZh
    ? {
        needs_setup: '请填写服务地址和 API 令牌',
        auth_failed: '认证失败，请核对 API 令牌',
        timeout: '连接超时，请检查服务是否在线',
        invalid_response: '服务响应异常，请核对地址和版本',
        not_found: '未找到接口，请核对地址或升级服务端',
      }
    : {
        needs_setup: 'Set server URL and API token',
        auth_failed: 'Auth failed, check API token',
        timeout: 'Server timed out',
        invalid_response: 'Invalid response, check URL and version',
        not_found: 'Endpoint not found, check URL or upgrade server',
      }
  return (
    messages[code] ||
    (isZh ? '连接失败，请检查服务地址和网络权限' : 'Connection failed, check service and network permission')
  )
}

function describeStatusMode(data, isZh) {
  const state = data.embeddingEnabled ? data.embeddingState : 'off'
  const hasLocalFallback = Boolean(
    data.localSemantic && data.localSemantic.state === 'ready' && data.localSemantic.indexed > 0,
  )
  const fallback = hasLocalFallback
    ? isZh
      ? '已回退本地语义'
      : 'using local semantics'
    : isZh
      ? '已回退关键词'
      : 'using keyword'
  const fbShort = hasLocalFallback
    ? isZh
      ? '用本地语义'
      : 'local semantic'
    : isZh
      ? '用关键词'
      : 'keyword'
  const isLocalBuiltin = data.embeddingMode === 'builtin'
  const isCloud = Boolean(data.cloudMode) || data.embeddingMode === 'remote'
  if (!data.embeddingEnabled || state === 'off') {
    return {
      banner: isZh ? '关键词搜索' : 'Keyword search',
      badge: isZh ? '仅关键词搜索' : 'Keyword only',
      note: isZh ? '未开启语义模型，按中英文关键词检索' : 'Semantic off; searching by keyword',
      tone: 'neutral',
      showIndexed: false,
    }
  }
  if (state === 'ready') {
    return {
      banner: isZh ? '语义搜索可用' : 'Semantic ready',
      badge: isCloud
        ? isZh
          ? '云端语义已就绪'
          : 'Cloud semantic ready'
        : isLocalBuiltin
          ? isZh
            ? '本地语义已就绪'
            : 'Local semantic ready'
          : isZh
            ? '语义搜索已就绪'
            : 'Semantic ready',
      note: isCloud
        ? isZh
          ? '云端向量检索正常'
          : 'Cloud vector search active'
        : isLocalBuiltin
          ? isZh
            ? '本机模型检索，数据不外发'
            : 'On-server model, data stays local'
          : isZh
            ? '向量检索正常'
            : 'Vector search active',
      tone: 'success',
      showIndexed: true,
    }
  }
  if (state === 'untested') {
    const downloading = data.localSemantic && data.localSemantic.state === 'downloading'
    return {
      banner: isZh ? '语义搜索待验证' : 'Semantic untested',
      badge: isLocalBuiltin
        ? downloading
          ? isZh
            ? '本地模型下载中'
            : 'Downloading model'
          : isZh
            ? '本地模型加载中'
            : 'Loading local model'
        : isCloud
          ? isZh
            ? '云端已配置 · 待首次查询'
            : 'Cloud ready · untested'
          : isZh
            ? '语义已配置 · 待首次查询'
            : 'Semantic · untested',
      note: isLocalBuiltin
        ? downloading
          ? isZh
            ? '正在下载内置语义模型，期间暂用关键词搜索'
            : 'Downloading built-in model; keyword active'
          : isZh
            ? '内置语义模型加载中，期间暂用关键词搜索'
            : 'Loading built-in model; keyword active'
        : isCloud
          ? hasLocalFallback
            ? isZh
              ? '重启后尚未调用云端，首次搜索自动生效（本地语义就绪）'
              : 'No cloud query since restart; activates on first search (local ready)'
            : isZh
              ? '重启后尚未调用云端，首次搜索后自动生效'
              : 'No cloud query since restart; activates on first search'
          : isZh
            ? '重启后尚未发起查询，首次搜索后自动验证'
            : 'Verifies automatically on first search',
      tone: 'info',
      showIndexed: true,
    }
  }
  if (state === 'needs_consent') {
    return {
      banner: isZh ? '语义搜索待确认，' + fallback : 'Semantic needs approval, ' + fallback,
      badge: clipChars(
        isZh ? '云端待授权 · ' + fbShort : 'Cloud needs OK · ' + fbShort,
        40,
      ),
      note: isZh
        ? '请在 Web 管理页重新确认云端授权，当前改' + fbShort
        : 'Re-approve cloud mode in web dashboard; using ' + fbShort,
      tone: 'warning',
      showIndexed: false,
    }
  }
  if (CONFIG_STATES[state]) {
    return {
      banner: isZh ? '语义搜索配置异常，' + fallback : 'Semantic misconfigured, ' + fallback,
      badge: clipChars(
        isZh ? '云端配置有误 · ' + fbShort : 'Cloud config error · ' + fbShort,
        40,
      ),
      note: isZh
        ? '请在 Web 管理页检查模型地址、密钥或限额，当前改' + fbShort
        : 'Check model URL, key or limit in dashboard; using ' + fbShort,
      tone: 'warning',
      showIndexed: false,
    }
  }
  if (isLocalBuiltin && state === 'unavailable') {
    return {
      banner: isZh ? '语义搜索异常，' + fallback : 'Semantic failed, ' + fallback,
      badge: isZh ? '本地模型不可用 · 用关键词' : 'Local model off · keyword',
      note: isZh
        ? '内置语义模型未能加载，当前改用关键词搜索'
        : 'Built-in model failed to load; using keyword search',
      tone: 'warning',
      showIndexed: false,
    }
  }
  if (state === 'timeout') {
    return {
      banner: isZh ? '语义搜索异常，' + fallback : 'Semantic failed, ' + fallback,
      badge: clipChars(isZh ? '云端超时 · ' + fbShort : 'Cloud timeout · ' + fbShort, 40),
      note: isZh
        ? '上次云端向量查询超时，已自动改' + fbShort
        : 'Last cloud embedding timed out; using ' + fbShort,
      tone: 'warning',
      showIndexed: false,
    }
  }
  if (state === 'auth') {
    return {
      banner: isZh ? '语义搜索异常，' + fallback : 'Semantic failed, ' + fallback,
      badge: clipChars(isZh ? '云端密钥无效 · ' + fbShort : 'Cloud bad key · ' + fbShort, 40),
      note: isZh
        ? '云端返回认证失败，请核对模型密钥，当前改' + fbShort
        : 'Cloud auth failed; check API key; using ' + fbShort,
      tone: 'warning',
      showIndexed: false,
    }
  }
  if (state === 'limited' || state === 'cooldown') {
    return {
      banner: isZh ? '语义搜索异常，' + fallback : 'Semantic failed, ' + fallback,
      badge: clipChars(isZh ? '云端限流 · ' + fbShort : 'Cloud limited · ' + fbShort, 40),
      note: isZh
        ? '触发云端限流或冷却保护，已自动改' + fbShort
        : 'Cloud rate limit or cooldown active; using ' + fbShort,
      tone: 'warning',
      showIndexed: false,
    }
  }
  return {
    banner: isZh ? '语义搜索异常，' + fallback : 'Semantic failed, ' + fallback,
    badge: clipChars(isZh ? '云端暂不可达 · ' + fbShort : 'Cloud offline · ' + fbShort, 40),
    note: isZh
      ? '云端向量服务暂不可达，已自动改' + fbShort
      : 'Cloud embedding unreachable; using ' + fbShort,
    tone: 'warning',
    showIndexed: false,
  }
}

async function diagnose(payload) {
  const seq = ++statusSeq
  const isZh = await resolveIsZh(payload)
  const res = await apiRequest('POST', '/v1/memory/status', {}, STATUS_TIMEOUT_MS)
  if (!res.ok) {
    const summary = formatErrorMessage(res.code, isZh)
    if (seq === statusSeq) await setStatusSafe(summary)
    return { healthy: false, summary }
  }
  const data = res.data || {}
  if (!isCompatibleStatus(data)) {
    const summary = isZh
      ? '请使用 0.2.x 服务端（自动整理需 0.2.2）'
      : 'Use server 0.2.x (0.2.2+ for cloud automation)'
    if (seq === statusSeq) await setStatusSafe(summary)
    return { healthy: false, summary }
  }
  const total = data.counts.global + data.counts.project + data.counts.bot
  const embedded =
    Number.isSafeInteger(data.embeddedCount) && data.embeddedCount >= 0 ? data.embeddedCount : 0
  const mode = describeStatusMode(data, isZh)
  const countLabel =
    total === 0
      ? isZh
        ? '暂无记忆'
        : 'No memories'
      : isZh
        ? total + ' 条记忆' + (mode.showIndexed ? '（已索引 ' + embedded + ' 条）' : '')
        : total + (total === 1 ? ' memory' : ' memories') + (mode.showIndexed ? ' (' + embedded + ' indexed)' : '')
  const unhealthy = data.healthy ? '' : isZh ? ' · 服务异常' : ' · Unhealthy'
  const upgrade = /^0\.2\.[01]$/.test(data.version)
    ? isZh
      ? ' · 升级服务端至 0.2.2 可用自动整理'
      : ' · Upgrade server to 0.2.2 for automation'
    : ''
  const summary = ('v' + data.version + ' · ' + mode.banner + ' · ' + countLabel + unhealthy + upgrade).slice(0, 120)
  if (seq === statusSeq) await setStatusSafe(summary)
  const out = {
    healthy: data.healthy,
    summary,
  }
  if (data.counts && typeof data.counts === 'object') {
    out.counts = data.counts
  }
  return out
}

function syncStatusForView(locale) {
  if (inflightViewSync) return inflightViewSync
  const now = Date.now()
  if (now - lastStatusSyncAt < STATUS_SYNC_COOLDOWN_MS) return null
  lastStatusSyncAt = now
  inflightViewSync = diagnose({ locale })
    .catch(() => null)
    .finally(() => {
      inflightViewSync = null
    })
  return inflightViewSync
}

// ---------------------------------------------------------------------------
// Scope & formatting helpers
// ---------------------------------------------------------------------------

function scopeKeyFromScope(scope) {
  if (!scope || scope.layer === 'global') return 'global'
  if (scope.layer === 'project' && scope.projectKey) return `project:${scope.projectKey}`
  if (scope.layer === 'bot' && scope.botId) return `bot:${scope.botId}`
  return 'global'
}

function scopeFromScopeKey(scopeKey, detailMap) {
  if (!scopeKey || scopeKey === 'global') return { layer: 'global' }
  const info = detailMap && detailMap.get(scopeKey)
  if (scopeKey.startsWith('project:')) {
    const projectKey = scopeKey.slice('project:'.length)
    return {
      layer: 'project',
      projectKey,
      projectName: (info && info.projectName) || projectKey,
    }
  }
  if (scopeKey.startsWith('bot:')) {
    const botId = scopeKey.slice('bot:'.length)
    return {
      layer: 'bot',
      botId,
      botName: (info && info.botName) || botId,
    }
  }
  return { layer: 'global' }
}

function scopeFromParams(params, detailMap) {
  const layer = params && params.layer
  const key = params && typeof params.key === 'string' ? params.key : ''
  if (layer === 'project' && key) {
    const scopeKey = `project:${key}`
    const info = detailMap && detailMap.get(scopeKey)
    return {
      layer: 'project',
      projectKey: key,
      projectName: (info && info.projectName) || key,
    }
  }
  if (layer === 'bot' && key) {
    const scopeKey = `bot:${key}`
    const info = detailMap && detailMap.get(scopeKey)
    return {
      layer: 'bot',
      botId: key,
      botName: (info && info.botName) || key,
    }
  }
  return { layer: 'global' }
}

function paramsForEntry(scope, id) {
  const out = { layer: scope.layer || 'global', id: String(id || '') }
  if (scope.layer === 'project' && scope.projectKey) out.key = scope.projectKey
  else if (scope.layer === 'bot' && scope.botId) out.key = scope.botId
  return out
}

function scopeDisplayLabel(item, isZh) {
  if (!item || item.layer === 'global' || item.scopeKey === 'global') {
    return isZh ? '全局' : 'Global'
  }
  if (item.layer === 'project') {
    const name = item.projectName || item.projectKey || ''
    return clipChars((isZh ? '项目 · ' : 'Project · ') + name, 40)
  }
  if (item.layer === 'bot') {
    const name = item.botName || item.botId || ''
    return clipChars((isZh ? '机器人 · ' : 'Bot · ') + name, 40)
  }
  return clipChars(String(item.scopeKey || ''), 40)
}

function scopeTone(layer) {
  if (layer === 'global') return 'info'
  if (layer === 'project') return 'neutral'
  if (layer === 'bot') return 'warning'
  return 'neutral'
}

function layerIcon(layer) {
  if (layer === 'global') return 'globe'
  if (layer === 'project') return 'folder'
  if (layer === 'bot') return 'sparkles'
  return 'database'
}

function formatShortDate(ms) {
  if (!ms || typeof ms !== 'number') return ''
  try {
    const d = new Date(ms)
    const pad = (n) => (n < 10 ? `0${n}` : `${n}`)
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
  } catch {
    return ''
  }
}

async function fetchScopes(timeoutMs = CALL_TIMEOUT_MS) {
  const res = await apiRequest('GET', '/v1/scopes', undefined, timeoutMs)
  if (!res.ok) return { ok: false, error: res, details: [], map: new Map() }
  const rawDetails = Array.isArray(res.data.details) ? res.data.details : null
  const details = rawDetails
    ? rawDetails
    : (Array.isArray(res.data.scopes) ? res.data.scopes : []).map((scopeKey) => {
        if (scopeKey === 'global') {
          return { scopeKey, layer: 'global', projectKey: null, projectName: null, botId: null, botName: null, activeCount: null, lastUpdatedAt: null }
        }
        if (scopeKey.startsWith('project:')) {
          const projectKey = scopeKey.slice('project:'.length)
          return { scopeKey, layer: 'project', projectKey, projectName: projectKey, botId: null, botName: null, activeCount: null, lastUpdatedAt: null }
        }
        if (scopeKey.startsWith('bot:')) {
          const botId = scopeKey.slice('bot:'.length)
          return { scopeKey, layer: 'bot', projectKey: null, projectName: null, botId, botName: botId, activeCount: null, lastUpdatedAt: null }
        }
        return null
      }).filter(Boolean)
  const map = new Map()
  for (const item of details) map.set(item.scopeKey, item)
  return { ok: true, details, map }
}

/**
 * Cross-scope search using 0.2.5 POST /v1/memory/search-all, with graceful fallback to
 * per-scope POST /v1/memory/list when connected to an older 0.2.4 server.
 */
async function searchAcrossScopes({ query = '', scopeFilter = 'all', offset = 0, limit = 20, timeoutMs = CALL_TIMEOUT_MS }) {
  const body = { query, offset, limit }
  if (scopeFilter === 'layer:global' || scopeFilter === 'layer:project' || scopeFilter === 'layer:bot') {
    body.layer = scopeFilter.slice('layer:'.length)
  } else if (scopeFilter && scopeFilter !== 'all') {
    body.scopeKey = scopeFilter
  }

  const res = await apiRequest('POST', '/v1/memory/search-all', body, timeoutMs)
  if (res.ok) {
    return {
      ok: true,
      items: Array.isArray(res.data.items) ? res.data.items : [],
      total: Number.isSafeInteger(res.data.total) ? res.data.total : 0,
      hasMore: Boolean(res.data.hasMore),
      mode: res.data.mode || 'keyword',
    }
  }
  if (res.code !== 'not_found') return res

  // Fallback for 0.2.4 servers that do not expose /v1/memory/search-all yet.
  const scopesRes = await fetchScopes(timeoutMs)
  if (!scopesRes.ok) return scopesRes.error
  let targets = scopesRes.details
  if (body.scopeKey) {
    targets = targets.filter((d) => d.scopeKey === body.scopeKey)
    if (!targets.length) {
      const s = scopeFromScopeKey(body.scopeKey, scopesRes.map)
      targets = [{ scopeKey: body.scopeKey, ...s }]
    }
  } else if (body.layer) {
    targets = targets.filter((d) => d.layer === body.layer)
  }
  targets = targets.slice(0, 20)
  if (!targets.length) return { ok: true, items: [], total: 0, hasMore: false, mode: 'keyword' }

  const perScope = await Promise.all(
    targets.map(async (target) => {
      const scope = scopeFromScopeKey(target.scopeKey, scopesRes.map)
      const listRes = await apiRequest(
        'POST',
        '/v1/memory/list',
        { scope, query, offset: 0, limit: Math.min(50, offset + limit) },
        timeoutMs,
      )
      if (!listRes.ok) return []
      return (Array.isArray(listRes.data.items) ? listRes.data.items : []).map((entry) => ({
        scopeKey: target.scopeKey,
        layer: scope.layer,
        projectKey: scope.projectKey ?? null,
        projectName: scope.projectName ?? null,
        botId: scope.botId ?? null,
        botName: scope.botName ?? null,
        ...entry,
      }))
    }),
  )
  const merged = perScope.flat().sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  const sliced = merged.slice(offset, offset + limit)
  return {
    ok: true,
    items: sliced,
    total: merged.length,
    hasMore: offset + sliced.length < merged.length,
    mode: 'keyword',
  }
}

function buildDraftFromText(rawText, session, isZh) {
  const cleaned = String(rawText ?? '')
    .replace(/\r\n?/g, '\n')
    .trim()
  const lines = cleaned
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const firstLine = (lines[0] || '')
    .replace(/^[#>*\-\d.)\s`]+/, '')
    .replace(/[*_`]+/g, '')
    .trim()
  const title = clipChars(
    oneLine(firstLine) ||
      oneLine(session && session.title) ||
      (isZh ? '新建记忆' : 'New memory'),
    80,
  )
  const secondLine = lines.length > 1 ? lines.slice(1).join(' ') : cleaned
  const description = clipChars(oneLine(secondLine), 200)
  const body = clipChars(cleaned, SERVER_BODY_MAX)
  const projectKey = session && typeof session.projectKey === 'string' && session.projectKey.trim()
    ? session.projectKey
    : null
  const projectName = projectKey
    ? oneLine(session.projectName || projectKey)
    : null
  const scopeKey = projectKey ? `project:${projectKey}` : 'global'
  return {
    title,
    description,
    body,
    scopeKey,
    projectKey,
    projectName,
    source: {
      agentId: (session && (session.agentId || session.agent)) || null,
      sessionId: session && typeof session.id === 'string' ? session.id : null,
    },
    createdAt: Date.now(),
  }
}

async function saveDraft(draft) {
  const draftId = await randomHex(8)
  await storageSet(`draft:${draftId}`, draft)
  const prev = await storageGet('draft_index')
  const index = Array.isArray(prev) ? prev : []
  index.push(draftId)
  while (index.length > 20) {
    const oldId = index.shift()
    if (oldId) await storageDelete(`draft:${oldId}`)
  }
  await storageSet('draft_index', index)
  return draftId
}

// ---------------------------------------------------------------------------
// Core 7 Kettu Memory Backend Hooks
// ---------------------------------------------------------------------------

kettu.on('memory.getStatus', diagnose)

kettu.on('memory.getSessionContext', async (payload) => {
  const res = await apiRequest(
    'POST',
    '/v1/memory/session-context',
    payload || {},
    SESSION_CONTEXT_TIMEOUT_MS,
  )
  if (!res.ok) {
    throw new Error(res.message)
  }
  const data = res.data || {}
  return {
    kind: 'entries',
    entries: Array.isArray(data.entries) ? data.entries : [],
    ...(typeof data.total === 'number' ? { total: data.total } : {}),
  }
})

kettu.on('memory.list', async (payload) => {
  const res = await apiRequest('POST', '/v1/memory/list', payload || {}, CALL_TIMEOUT_MS)
  if (!res.ok) {
    throw new Error(res.message)
  }
  const data = res.data || {}
  return {
    items: Array.isArray(data.items) ? data.items : [],
    hasMore: Boolean(data.hasMore),
    ...(typeof data.total === 'number' ? { total: data.total } : {}),
    ...(data.mode === 'semantic' || data.mode === 'keyword' ? { mode: data.mode } : {}),
  }
})

kettu.on('memory.get', async (payload) => {
  const res = await apiRequest('POST', '/v1/memory/get', payload || {}, CALL_TIMEOUT_MS)
  if (!res.ok) {
    if (res.code === 'not_found') return null
    throw new Error(res.message)
  }
  return res.data && res.data.entry ? res.data.entry : null
})

kettu.on('memory.create', async (payload) => {
  const res = await apiRequest('POST', '/v1/memory/create', payload || {}, CALL_TIMEOUT_MS)
  if (!res.ok) {
    return { ok: false, code: res.code, message: res.message }
  }
  await refreshViews(['home', 'overview-card'])
  return res.data
})

kettu.on('memory.update', async (payload) => {
  const res = await apiRequest('POST', '/v1/memory/update', payload || {}, CALL_TIMEOUT_MS)
  if (!res.ok) {
    return { ok: false, code: res.code, message: res.message }
  }
  await refreshViews(['home', 'overview-card'])
  return res.data
})

kettu.on('memory.delete', async (payload) => {
  const res = await apiRequest('POST', '/v1/memory/delete', payload || {}, CALL_TIMEOUT_MS)
  if (!res.ok) {
    return { ok: false, code: res.code, message: res.message }
  }
  await refreshViews(['home', 'overview-card'])
  return res.data
})

kettu.on('settings.changed', async (payload) => {
  composerDrafts.clear()
  statusItemRequest = null
  await diagnose(payload)
  await refreshViews(['home', 'overview-card'])
})

kettu.on('app.locale', async (payload) => {
  await diagnose(payload)
})

// ---------------------------------------------------------------------------
// Search, message and composer slots
// ---------------------------------------------------------------------------

function isCompatibleStatus(data) {
  return data.apiVersion === 1 && /^0\.2\.\d+$/.test(data.version)
}

// Kettu polls only while visible. Share one request across simultaneous session bars.
kettu.on('slot.item', async (req) => {
  if (!req || req.slot !== 'statusbar.item' || req.id !== 'memory-status') return
  const isZh = isZhLocale(req.locale)
  const now = Date.now()
  if (!statusItemRequest || now - statusItemRequest.at >= STATUS_SYNC_COOLDOWN_MS) {
    statusItemRequest = { at: now, result: apiRequest('POST', '/v1/memory/status', {}, 2000) }
  }
  const res = await statusItemRequest.result
  const prefix = isZh ? '记忆 · ' : 'Memory · '
  if (!res.ok || !isCompatibleStatus(res.data) || !res.data.healthy) {
    const setup = res.code === 'needs_setup'
    const text = setup ? (isZh ? '待配置' : 'Setup needed') : (isZh ? '服务异常' : 'Unavailable')
    const detail = !res.ok ? formatErrorMessage(res.code, isZh)
      : !isCompatibleStatus(res.data) ? (isZh ? '请使用 0.2.x 服务端' : 'Use server 0.2.x')
      : (isZh ? '请检查记忆服务状态' : 'Check the memory service')
    return { text: prefix + text, detail, tone: setup ? 'warning' : 'danger', refreshSeconds: 30 }
  }
  const mode = describeStatusMode(res.data, isZh)
  const { global, project, bot } = res.data.counts
  const total = global + project + bot
  const count = isZh ? total + ' 条记忆' : total + (total === 1 ? ' memory' : ' memories')
  return {
    text: prefix + mode.badge, detail: count + ' · ' + mode.note,
    tone: mode.tone === 'success' ? 'neutral' : mode.tone,
    refreshSeconds: 60,
  }
})

kettu.on('slot.search', async (req) => {
  if (!req || req.id !== 'memory-search') return undefined
  const query = typeof req.query === 'string' ? req.query.trim() : ''
  if (!query) return []
  const isZh = isZhLocale(req.locale)
  const res = await searchAcrossScopes({
    query,
    scopeFilter: 'all',
    offset: 0,
    limit: 20,
    timeoutMs: SEARCH_TIMEOUT_MS,
  })
  if (!res.ok || !Array.isArray(res.items) || !res.items.length) return []

  const refs = {}
  const rows = res.items.slice(0, 20).map((item) => {
    const scope = {
      layer: item.layer || 'global',
      ...(item.projectKey ? { projectKey: item.projectKey, projectName: item.projectName || item.projectKey } : {}),
      ...(item.botId ? { botId: item.botId, botName: item.botName || item.botId } : {}),
    }
    const params = paramsForEntry(scope, item.id)
    const refId = hashRef(`${item.scopeKey || scopeKeyFromScope(scope)}\0${item.id}`)
    refs[refId] = params
    const scopeText = scopeDisplayLabel(item, isZh)
    const snippet = oneLine(item.description || item.body || '')
    return {
      id: refId,
      title: clipChars(item.title || item.id || 'Untitled', 200),
      subtitle: clipChars(`[${scopeText}] ${snippet}`, 300),
      icon: layerIcon(item.layer),
      open: { view: 'memory-detail', params },
    }
  })
  await storageSet('search_refs', refs)
  return rows
})

kettu.on('slot.run', async (req) => {
  if (!req) return undefined
  const isZh = isZhLocale(req.locale)

  const composerMenu = req.slot === 'menu.item' && req.in === 'composer'
  if ((composerMenu && req.id === 'find-memory-menu') ||
      (req.slot === 'composer.action' && req.id === 'find-memory')) {
    // Deliberately ignore req.text. A new session has project, an existing one has session.
    const project = req.session || req.project
    const key = project && project.projectKey
    const params = { layer: 'global' }
    if (typeof key === 'string' && key.trim()) {
      if (key.length > 200) return { error: isZh ? '项目标识过长，请从侧边栏查找' : 'Project key too long. Use the sidebar.' }
      params.key = key
      params.name = clipChars(oneLine(project.projectName || key), 60)
      params.layer = 'project'
    }
    return { open: { view: 'quick-memory', params } }
  }

  if (composerMenu && req.id === 'save-memory-draft') {
    const text = typeof req.text === 'string' ? req.text.trim() : ''
    if (!text) return { error: isZh ? '请先输入草稿' : 'Write a draft first' }
    if (req.cut || Array.from(text).length > SERVER_BODY_MAX) {
      return { error: isZh ? '草稿超过 8,000 字，请精简后再保存' : 'Shorten the draft to 8,000 characters before saving.' }
    }
    const id = await randomHex()
    if (composerDrafts.size >= DRAFT_LIMIT) composerDrafts.delete(composerDrafts.keys().next().value)
    composerDrafts.set(id, buildDraftFromText(text, req.session || req.project, isZh))
    return { open: { view: 'save-memory', params: { composer: id } } }
  }

  if (req.id === 'save-to-memory') {
    const text = typeof req.text === 'string' ? req.text.trim() : ''
    if (!text) {
      return { error: isZh ? '没有可保存的文字内容' : 'No text selected or available to save' }
    }
    const draft = buildDraftFromText(text, req.session || null, isZh)
    const draftId = await saveDraft(draft)
    return { open: { view: 'save-memory', params: { draft: draftId } } }
  }

  if (req.slot === 'search.source' && req.item) {
    const refs = (await storageGet('search_refs')) || {}
    const params = refs[req.item]
    if (params) return { open: { view: 'memory-detail', params } }
    return { open: { view: 'home' } }
  }

  return undefined
})

// ---------------------------------------------------------------------------
// Quick lookup is scoped to this view. It never reads or changes the sidebar filter.
// ---------------------------------------------------------------------------

function quickScope(params) {
  if (params.layer === 'global') return { layer: 'global' }
  if (params.layer === 'project' && params.key) {
    return { layer: 'project', projectKey: params.key, projectName: params.name || params.key }
  }
  return null
}

function selectionBlockId(scope, query) {
  return 'select-' + hashRef(scopeKeyFromScope(scope) + '\0' + query)
}

async function renderQuickMemory(req) {
  const isZh = isZhLocale(req.locale)
  const params = req.params || {}
  const scope = quickScope(params)
  if (!scope) {
    return { blocks: [{ type: 'empty', title: isZh ? '请从输入框重新打开查找' : 'Reopen Find memories from the composer' }] }
  }
  const query = params.q || ''
  const res = await apiRequest('POST', '/v1/memory/list', { scope, query, limit: QUICK_LIMIT }, SEARCH_TIMEOUT_MS)
  if (!res.ok) return buildDisconnectedBlocks(res, isZh)
  if (!Array.isArray(res.data.items)) return buildDisconnectedBlocks({ code: 'invalid_response' }, isZh)
  const items = res.data.items.slice(0, QUICK_LIMIT)
  const fields = []
  if (params.key) {
    fields.push({
      type: 'choice', key: 'layer', label: isZh ? '查找范围' : 'Scope', value: scope.layer,
      options: [
        { value: 'project', label: scopeDisplayLabel(quickScope({ ...params, layer: 'project' }), isZh) },
        { value: 'global', label: isZh ? '全局' : 'Global' },
      ],
    })
  }
  fields.push({
    type: 'text', key: 'q', label: isZh ? '搜索记忆' : 'Search memories', value: query, maxLength: 200,
    placeholder: isZh ? '输入关键词，留空查看最近更新' : 'Search or leave blank for recent updates',
  })
  const blocks = [
    {
      type: 'form', id: 'quick-search', fields,
      submit: { id: 'search', label: isZh ? '查找' : 'Search', icon: 'search', primary: true },
      ...(query ? { actions: [{ id: 'recent', label: isZh ? '最近更新' : 'Recent', icon: 'clock' }] } : {}),
    },
    {
      type: 'list', id: 'quick-results',
      title: scopeDisplayLabel(scope, isZh) + ' · ' +
        (query ? (isZh ? '搜索结果' : 'Results') : (isZh ? '最近更新' : 'Recent updates')),
      rows: items.map((entry) => ({
        id: entry.id,
        title: clipChars(entry.title || entry.id, 160),
        subtitle: clipChars(oneLine(entry.description || entry.body), 160),
        end: formatShortDate(entry.updatedAt),
        actions: [{
          id: 'read', label: isZh ? '查看详情' : 'Details',
          open: { view: 'memory-detail', params: paramsForEntry(scope, entry.id) },
        }],
      })),
      empty: {
        title: isZh ? '本范围没有匹配的记忆' : 'No matches in this scope',
        description: isZh ? '试试其他关键词，或到侧边栏查找其他范围。' : 'Try another query or browse other scopes in the sidebar.',
      },
    },
  ]
  if (items.length > 1) {
    blocks.push({
      type: 'disclosure', id: 'select-memories', title: isZh ? '选多条记忆开始新会话' : 'Start with multiple memories',
      blocks: [{
        type: 'form', id: selectionBlockId(scope, query),
        fields: [{
          type: 'choices', key: 'ids', label: isZh ? '最多选 5 条，只填草稿' : 'Select up to 5 · draft only',
          options: items.map((item) => ({
            value: item.id, label: clipChars(item.title || item.id, 80),
          })),
        }],
        submit: { id: 'compose-selected', label: isZh ? '预填新会话' : 'Prepare new session', icon: 'comment' },
      }],
    })
  }
  blocks.push({
    type: 'buttons',
    actions: [{ id: 'library', label: isZh ? '打开全部记忆' : 'All memories', icon: 'database', open: { view: 'home' } }],
  })
  return { blocks }
}

function handleQuickAction(req) {
  const isZh = isZhLocale(req.locale)
  const params = req.params || {}
  const values = req.values || {}
  if (req.action === 'refresh') return
  if (req.action === 'search' || req.action === 'recent') {
    const layer = params.key && (values.layer || params.layer) === 'project' ? 'project' : 'global'
    const next = { ...params, layer }
    const query = req.action === 'search' && typeof values.q === 'string' ? values.q.trim() : ''
    if (query) next.q = clipChars(query, 200)
    else delete next.q
    return { open: { view: 'quick-memory', params: next } }
  }
  if (req.action === 'compose-selected') {
    const scope = quickScope(params)
    if (scope && req.block && req.block !== selectionBlockId(scope, params.q || '')) {
      return { error: isZh ? '查找范围已变化，请重新选择' : 'Scope changed. Select again.' }
    }
    return composeMemories(scope, values.ids, isZh)
  }
}

// Only the user's explicit click can reach ui.compose. Re-read active entries in
// one scope and stop the entire action if any selected memory has disappeared.
async function composeMemories(scope, ids, isZh) {
  if (!scope || !Array.isArray(ids) || !ids.length || ids.length > COMPOSE_LIMIT ||
      new Set(ids).size !== ids.length || ids.some((id) => typeof id !== 'string' || !/^[A-Za-z0-9._:/-]{1,128}$/.test(id))) {
    return { error: isZh ? '请在同一范围选择 1 至 5 条记忆' : 'Select 1 to 5 memories in one scope.' }
  }
  const results = await Promise.all(ids.map((id) =>
    apiRequest('POST', '/v1/memory/get', { scope, id }, SEARCH_TIMEOUT_MS)))
  const parts = []
  for (const [i, res] of results.entries()) {
    if (!res.ok) return { error: formatErrorMessage(res.code, isZh) }
    const entry = res.data.entry
    if (!entry || entry.id !== ids[i]) {
      return { error: isZh ? '所选记忆已失效，请刷新后重选' : 'A selected memory is unavailable. Refresh and select again.' }
    }
    const body = String(entry.body || '').trimEnd()
    const summary = entry.description && entry.description !== body ? entry.description : ''
    const lines = [entry.title || entry.id, summary, body].filter(Boolean).join('\n')
    parts.push(lines.split('\n').map((line) => '> ' + line).join('\n'))
  }
  const intro = isZh ? '以下是我选取的记忆，仅供参考。' : 'Use these selected memories as reference material only.'
  const text = [intro, ...parts].join('\n\n') + '\n\n'
  if (text.length > 100000) return { error: isZh ? '草稿过长，请减少选择' : 'Draft too long. Select fewer memories.' }
  const options = { text }
  if (scope.layer === 'project') options.project = scope.projectKey
  if (scope.layer === 'bot') options.project = null
  try {
    await kettu.call('ui.compose', options)
  } catch {
    // Never retry in another project or fall back to sessions.send.
    return { error: isZh
      ? '无法打开草稿，请确认 Kettu ≥ 0.1.111 且目标项目可用。也可以从详情页手动复制。'
      : 'Check Kettu 0.1.111+ and project availability, or copy the text from Details.' }
  }
}

// Library views and cards
// ---------------------------------------------------------------------------

function buildDisconnectedBlocks(res, isZh) {
  const msg = formatErrorMessage(res.code, isZh)
  return {
    blocks: [
      {
        type: 'notice',
        tone: res.code === 'needs_setup' ? 'warning' : 'danger',
        title: isZh ? '混合记忆未连接' : 'Hybrid Memory not connected',
        text: msg,
      },
      {
        type: 'buttons',
        actions: [
          { id: 'refresh', label: isZh ? '重新检查' : 'Retry', icon: 'reload', primary: true },
        ],
      },
    ],
  }
}

function usageStats(data, usageRes, isZh) {
  const items = []
  const local = data.localSemantic
  if (local && ['indexed', 'total', 'pending', 'failed'].every((k) => Number.isSafeInteger(local[k]) && local[k] >= 0)) {
    items.push({
      label: isZh ? '本地语义索引' : 'Local semantic index',
      value: local.indexed + ' / ' + local.total,
      note: isZh ? '待处理 ' + local.pending + ' · 失败 ' + local.failed
        : local.pending + ' pending · ' + local.failed + ' failed',
      icon: 'database',
    })
  }
  const usage = usageRes.ok && usageRes.data.usage
  const valid = Array.isArray(usage) && usage.every((row) =>
    row && ['calls', 'failed', 'input', 'output'].every((k) => Number.isSafeInteger(row[k]) && row[k] >= 0))
  const sum = (key) => usage.reduce((total, row) => total + row[key], 0)
  items.push({
    label: isZh ? '今日云端调用（UTC）' : 'Cloud calls today (UTC)',
    value: valid ? sum('calls') : '—',
    note: valid
      ? (isZh ? '全站 · 失败 ' : 'Site-wide · failed ') + sum('failed') + ' · ' + (sum('input') + sum('output')) + ' tokens'
      : (isZh ? '用量暂不可用' : 'Usage unavailable'),
    icon: 'chart',
  })
  return items
}

async function renderOverviewCard(req) {
  const isZh = isZhLocale(req.locale)
  const usageCard = req.subject && req.subject.slot === 'usage.card'
  const [statusRes, usageRes] = await Promise.all([
    apiRequest('POST', '/v1/memory/status', {}, STATUS_TIMEOUT_MS),
    usageCard ? apiRequest('POST', '/v1/ai/status', { scope: { layer: 'global' }, light: true }, 2500) : null,
  ])
  if (!statusRes.ok) {
    return {
      refreshSeconds: 60,
      blocks: [
        {
          type: 'notice',
          tone: statusRes.code === 'needs_setup' ? 'warning' : 'danger',
          title: isZh ? '记忆服务未就绪' : 'Memory server unavailable',
          text: formatErrorMessage(statusRes.code, isZh),
        },
        {
          type: 'buttons',
          actions: [
            { id: 'open-home', label: isZh ? '打开混合记忆' : 'Open Hybrid Memory', open: { view: 'home' }, primary: true },
          ],
        },
      ],
    }
  }
  const data = statusRes.data
  if (!isCompatibleStatus(data) || !data.healthy) {
    return {
      refreshSeconds: 60,
      blocks: [{
        type: 'notice', tone: 'danger',
        title: isZh ? '记忆服务异常' : 'Memory service unavailable',
        text: isZh ? '请检查服务状态和 0.2.x 版本兼容性。' : 'Check service health and server 0.2.x compatibility.',
      }],
    }
  }
  const counts = data.counts
  const total = counts.global + counts.project + counts.bot
  const trashCount = Number.isSafeInteger(data.trashCount) ? data.trashCount : 0
  const embedded = Number.isSafeInteger(data.embeddedCount) ? data.embeddedCount : 0
  const mode = describeStatusMode(data, isZh)
  const breakdown = isZh
    ? `全局 ${counts.global} · 项目 ${counts.project} · 机器人 ${counts.bot}`
    : `Global ${counts.global} · Project ${counts.project} · Bot ${counts.bot}`

  return {
    refreshSeconds: 60,
    blocks: [
      {
        type: 'stats',
        items: [
          {
            label: isZh ? '活跃记忆' : 'Active memories',
            value: total,
            icon: 'database',
            note: breakdown,
          },
          {
            label: isZh ? '检索模式' : 'Search mode',
            value: mode.badge,
            icon: 'sparkles',
            note: mode.showIndexed
              ? isZh
                ? `已索引 ${embedded} / ${total} · ${mode.note}`
                : `${embedded} / ${total} indexed · ${mode.note}`
              : mode.note,
            ...(mode.showIndexed && total > 0
              ? { progress: { done: Math.min(embedded, total), total, tone: mode.tone } }
              : {}),
          },
          {
            label: isZh ? '回收站' : 'Trash',
            value: trashCount,
            icon: 'trash',
          },
          ...(usageCard ? usageStats(data, usageRes, isZh) : []),
        ],
      },
      {
        type: 'buttons',
        actions: [
          {
            id: 'open-home',
            label: isZh ? '打开记忆库' : 'Open Memories',
            icon: 'database',
            open: { view: 'home' },
            primary: true,
          },
          {
            id: 'review-pairs',
            label: isZh ? '核对重复与冲突' : 'Review memory pairs',
            icon: 'list',
            open: { view: 'memory-review' },
          },
          {
            id: 'quick-new',
            label: isZh ? '新建记忆' : 'New Memory',
            icon: 'plus',
            open: { view: 'save-memory' },
          },
        ],
      },
    ],
  }
}

// Pair matching can scan a whole scope. Run only on request, never on a card or status poll.
async function renderReview(req) {
  const isZh = isZhLocale(req.locale)
  const scopesRes = await fetchScopes()
  if (!scopesRes.ok) return buildDisconnectedBlocks(scopesRes.error, isZh)
  const contextProject = req.context && req.context.project
  const { options, seen } = await buildScopeChoiceOptions({ contextProject, scopesRes, isZh })
  const current = contextProject && contextProject.projectKey ? 'project:' + contextProject.projectKey : 'global'
  const key = req.params && req.params.layer ? scopeKeyFromScope(scopeFromParams(req.params)) : current
  const blocks = [{
    type: 'form', id: 'review-scope',
    fields: [{
      key: 'scope', type: 'choice', label: isZh ? '核对范围' : 'Scope',
      value: seen.has(key) ? key : 'global', options,
    }],
    submit: { id: 'review', label: isZh ? '核对此范围' : 'Review this scope', icon: 'list' },
  }]
  if (!seen.has(key)) {
    blocks.push({ type: 'empty', title: isZh ? '范围已变化，请重新选择' : 'Scope unavailable. Select again.' })
    return { blocks }
  }
  const scope = scopeFromScopeKey(key, scopesRes.map)
  const res = await apiRequest('POST', '/v1/manage/review', { scope, offset: 0, limit: 10 })
  if (!res.ok) return { blocks: blocks.concat(buildDisconnectedBlocks(res, isZh).blocks) }
  const labels = isZh
    ? { exact: '完全重复', similar: '相似', conflict: '可能冲突' }
    : { exact: 'Duplicate', similar: 'Similar', conflict: 'Possible conflict' }
  if (!Array.isArray(res.data.items) || !Number.isSafeInteger(res.data.total)) {
    return buildDisconnectedBlocks({ code: 'invalid_response' }, isZh)
  }
  const pairs = res.data.items
  blocks.push({
    type: 'list',
    title: isZh ? '待核对 ' + res.data.total + ' 对' : res.data.total + ' pairs to review',
    empty: { title: isZh ? '此范围暂无待核对的记忆' : 'No pairs to review in this scope' },
    rows: pairs.map(({ left, right, kind }, i) => ({
      id: 'pair-' + i, title: left.title, subtitle: right.title,
      badges: [{ text: labels[kind], tone: kind === 'conflict' ? 'warning' : 'info' }],
      actions: [left, right].map((item, j) => ({
        id: 'read-' + j,
        label: isZh ? (j ? '查看第二条' : '查看第一条') : (j ? 'View second' : 'View first'),
        open: { view: 'memory-detail', params: paramsForEntry(scope, item.id) },
      })),
    })),
  })
  if (pairs.length) blocks.push({
    type: 'text', muted: true,
    text: isZh ? '最多预览 10 对。请到服务管理页核对、合并或忽略。' : 'Preview of up to 10 pairs. Review, merge or dismiss on the server dashboard.',
  })
  return { blocks }
}

async function renderHomePage(req) {
  const isZh = isZhLocale(req.locale)
  const savedFilter = (await storageGet('home_filter')) || {}
  const query = typeof savedFilter.query === 'string' ? savedFilter.query : ''
  const scopeFilter = typeof savedFilter.scope === 'string' && savedFilter.scope ? savedFilter.scope : 'all'

  let memPage = Math.max(1, Number(req.tables && req.tables['memories-table'] && req.tables['memories-table'].page) || 1)
  let trashPage = Math.max(1, Number(req.tables && req.tables['trash-table'] && req.tables['trash-table'].page) || 1)

  let [statusRes, scopesRes, searchRes, trashRes] = await Promise.all([
    apiRequest('POST', '/v1/memory/status', {}, STATUS_TIMEOUT_MS),
    fetchScopes(CALL_TIMEOUT_MS),
    searchAcrossScopes({
      query,
      scopeFilter,
      offset: (memPage - 1) * HOME_PAGE_SIZE,
      limit: HOME_PAGE_SIZE,
      timeoutMs: CALL_TIMEOUT_MS,
    }),
    apiRequest(
      'GET',
      `/v1/trash?limit=${HOME_PAGE_SIZE}&offset=${(trashPage - 1) * HOME_PAGE_SIZE}&compact=true`,
      undefined,
      CALL_TIMEOUT_MS,
    ),
  ])

  if (!statusRes.ok) {
    return buildDisconnectedBlocks(statusRes, isZh)
  }

  // Clamp table pages when filters narrow results or items are deleted on later pages.
  const refetches = []
  if (searchRes.ok && memPage > 1 && searchRes.items.length === 0 && searchRes.total > 0) {
    memPage = Math.max(1, Math.ceil(searchRes.total / HOME_PAGE_SIZE))
    refetches.push(
      searchAcrossScopes({
        query,
        scopeFilter,
        offset: (memPage - 1) * HOME_PAGE_SIZE,
        limit: HOME_PAGE_SIZE,
        timeoutMs: CALL_TIMEOUT_MS,
      }).then((r) => {
        searchRes = r
      }),
    )
  }
  if (
    trashRes.ok &&
    trashPage > 1 &&
    Array.isArray(trashRes.data.items) &&
    trashRes.data.items.length === 0 &&
    Number.isSafeInteger(trashRes.data.total) &&
    trashRes.data.total > 0
  ) {
    trashPage = Math.max(1, Math.ceil(trashRes.data.total / HOME_PAGE_SIZE))
    refetches.push(
      apiRequest(
        'GET',
        `/v1/trash?limit=${HOME_PAGE_SIZE}&offset=${(trashPage - 1) * HOME_PAGE_SIZE}&compact=true`,
        undefined,
        CALL_TIMEOUT_MS,
      ).then((r) => {
        trashRes = r
      }),
    )
  }
  if (refetches.length) await Promise.all(refetches)

  const data = statusRes.data
  const counts = data.counts || { global: 0, project: 0, bot: 0 }
  const total = counts.global + counts.project + counts.bot
  const trashTotal = Number.isSafeInteger(data.trashCount) ? data.trashCount : 0
  const embedded = Number.isSafeInteger(data.embeddedCount) ? data.embeddedCount : 0
  const mode = describeStatusMode(data, isZh)
  const scopeDetails = scopesRes.ok ? scopesRes.details : []

  // Build scope filter choices (capped at MAX_FORM_CHOICES = 50).
  const scopeOptions = [
    { value: 'all', label: isZh ? `全部作用域 (${total})` : `All scopes (${total})` },
    { value: 'layer:global', label: isZh ? `全局 (${counts.global})` : `Global (${counts.global})` },
    { value: 'layer:project', label: isZh ? `所有项目 (${counts.project})` : `All projects (${counts.project})` },
    { value: 'layer:bot', label: isZh ? `所有机器人 (${counts.bot})` : `All bots (${counts.bot})` },
  ]
  const seenValues = new Set(scopeOptions.map((o) => o.value))
  for (const s of scopeDetails) {
    if (scopeOptions.length >= MAX_FORM_CHOICES) break
    if (s.scopeKey === 'global' || seenValues.has(s.scopeKey)) continue
    seenValues.add(s.scopeKey)
    scopeOptions.push({
      value: s.scopeKey,
      label:
        typeof s.activeCount === 'number'
          ? `${scopeDisplayLabel(s, isZh)} (${s.activeCount})`
          : scopeDisplayLabel(s, isZh),
    })
  }
  const activeScopeValue = seenValues.has(scopeFilter) ? scopeFilter : 'all'

  // Build memories table rows and save short ref map for safe deletion.
  const memItems = searchRes.ok ? searchRes.items : []
  const memTotal = searchRes.ok ? searchRes.total : 0
  const memPages = Math.max(1, Math.ceil(memTotal / HOME_PAGE_SIZE))
  const rowRefs = {}
  const memoryRows = memItems.map((item) => {
    const scope = {
      layer: item.layer || 'global',
      ...(item.projectKey ? { projectKey: item.projectKey, projectName: item.projectName || item.projectKey } : {}),
      ...(item.botId ? { botId: item.botId, botName: item.botName || item.botId } : {}),
    }
    const params = paramsForEntry(scope, item.id)
    const rowId = hashRef(`${item.scopeKey || scopeKeyFromScope(scope)}\0${item.id}`)
    rowRefs[rowId] = { scope, id: item.id, title: item.title || item.id }
    const titleStr = clipChars(item.title || item.id || 'Untitled', 160)
    const noteStr = clipChars(oneLine(item.description || item.body || ''), 180)
    return {
      id: rowId,
      cells: {
        title: noteStr
          ? { value: titleStr, note: noteStr, icon: layerIcon(item.layer) }
          : { value: titleStr, icon: layerIcon(item.layer) },
        scope: { value: scopeDisplayLabel(item, isZh), tone: scopeTone(item.layer) },
        updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : null,
      },
      actions: [
        {
          id: 'open-detail',
          label: isZh ? '查看详情' : 'View',
          icon: 'file',
          open: { view: 'memory-detail', params },
        },
        {
          id: 'edit-entry',
          label: isZh ? '编辑' : 'Edit',
          open: { view: 'edit-memory', params },
        },
        {
          id: 'delete-memory',
          label: isZh ? '移入回收站' : 'Move to Trash',
          icon: 'trash',
          destructive: true,
          confirm: isZh
            ? `确定将「${clipChars(titleStr, 60)}」移入回收站？可在回收站恢复。`
            : `Move "${clipChars(titleStr, 60)}" to Trash? You can restore it later.`,
        },
      ],
    }
  })
  await storageSet('home_row_refs', rowRefs)

  // Build trash table rows.
  const trashItems = trashRes.ok && Array.isArray(trashRes.data.items) ? trashRes.data.items : []
  const trashCountTotal =
    trashRes.ok && Number.isSafeInteger(trashRes.data.total) ? trashRes.data.total : trashTotal
  const trashPages = Math.max(1, Math.ceil(trashCountTotal / HOME_PAGE_SIZE))
  const trashRows = trashItems
    .filter((item) => typeof item.trashId === 'string' && /^[0-9a-f]{32}$/.test(item.trashId))
    .map((item) => {
      const entry = item.entry || {}
      const titleStr = clipChars(entry.title || entry.id || 'Untitled', 160)
      const noteStr = clipChars(
        (item.cleaned ? (isZh ? '过期清理 · ' : 'Expired · ') : '') +
          oneLine(entry.description || entry.body || ''),
        180,
      )
      return {
        id: item.trashId,
        cells: {
          title: noteStr ? { value: titleStr, note: noteStr } : titleStr,
          scope: { value: scopeDisplayLabel(item, isZh), tone: scopeTone(item.layer) },
          deletedAt: typeof item.deletedAt === 'number' ? item.deletedAt : null,
        },
        actions: [
          {
            id: 'restore-trash',
            label: isZh ? '恢复' : 'Restore',
            primary: true,
          },
          {
            id: 'purge-trash',
            label: isZh ? '永久删除' : 'Purge',
            icon: 'trash',
            destructive: true,
            confirm: isZh
              ? `确定永久删除「${clipChars(titleStr, 60)}」？此操作不可撤销。`
              : `Permanently delete "${clipChars(titleStr, 60)}"? This cannot be undone.`,
          },
        ],
      }
    })

  // Build scopes overview table.
  const scopeRefs = {}
  const scopeRows = scopeDetails.slice(0, 200).map((s) => {
    const rowId = hashRef(`scope\0${s.scopeKey}`)
    scopeRefs[rowId] = s.scopeKey
    const displayName =
      s.layer === 'global'
        ? isZh
          ? '全局记忆'
          : 'Global'
        : s.layer === 'project'
          ? s.projectName || s.projectKey || s.scopeKey
          : s.botName || s.botId || s.scopeKey
    return {
      id: rowId,
      cells: {
        name: { value: clipChars(displayName, 120), note: clipChars(s.scopeKey, 120), icon: layerIcon(s.layer) },
        layer: {
          value:
            s.layer === 'global'
              ? isZh
                ? '全局'
                : 'Global'
              : s.layer === 'project'
                ? isZh
                  ? '项目'
                  : 'Project'
                : isZh
                  ? '机器人'
                  : 'Bot',
          tone: scopeTone(s.layer),
        },
        count: s.activeCount,
        updatedAt: s.lastUpdatedAt,
      },
      actions: [
        {
          id: 'filter-scope',
          label: isZh ? '筛选此范围' : 'Filter scope',
          icon: 'search',
        },
      ],
    }
  })
  await storageSet('scope_row_refs', scopeRefs)

  const browseBlocks = [
    {
      type: 'form',
      id: 'browse-filter',
      fields: [
        {
          type: 'text',
          key: 'q',
          label: isZh ? '搜索记忆（支持中英文语义与关键词）' : 'Search memories (semantic & keyword)',
          placeholder: isZh ? '例如：什么时候上线、发版规则… 留空按最近更新列出' : 'e.g. release cadence… leave blank for latest',
          value: query,
          maxLength: 200,
        },
        {
          type: 'choice',
          key: 'scope',
          label: isZh ? '作用域' : 'Scope',
          options: scopeOptions,
          value: activeScopeValue,
        },
      ],
      submit: { id: 'apply-filter', label: isZh ? '搜索 / 筛选' : 'Search / Filter', icon: 'search', primary: true },
      ...(query || activeScopeValue !== 'all'
        ? { actions: [{ id: 'reset-filter', label: isZh ? '重置条件' : 'Reset' }] }
        : {}),
    },
    {
      type: 'table',
      id: 'memories-table',
      title: query
        ? isZh
          ? `搜索结果（${searchRes.mode === 'semantic' ? '语义 + 关键词' : '关键词'}）`
          : `Search results (${searchRes.mode === 'semantic' ? 'semantic + keyword' : 'keyword'})`
        : isZh
          ? '活跃记忆'
          : 'Active memories',
      columns: [
        { key: 'title', label: isZh ? '标题与摘要' : 'Memory' },
        { key: 'scope', label: isZh ? '作用域' : 'Scope' },
        { key: 'updatedAt', label: isZh ? '更新于' : 'Updated', format: 'ago' },
      ],
      rows: memoryRows,
      paging: { page: memPage, pages: memPages, total: memTotal },
      empty: {
        title: query
          ? isZh
            ? '没有找到匹配的记忆'
            : 'No matching memories'
          : isZh
            ? '当前范围内暂无记忆'
            : 'No memories in this scope yet',
        description: query
          ? isZh
            ? '换个关键词、清空搜索条件或切换作用域试试。'
            : 'Try another query, reset filters, or switch scopes.'
          : isZh
            ? '点击上方「新建记忆」或直接在对话消息中点击「存入混合记忆」。'
            : 'Click "New Memory" above or use "Save to Memory" on any message.',
      },
    },
  ]

  const statusFields = [
    { label: isZh ? '服务地址' : 'Server URL', value: statusRes.baseUrl, mono: true },
    { label: isZh ? '服务端版本' : 'Server version', value: `v${data.version}`, mono: true },
    { label: isZh ? '检索模式' : 'Search mode', value: mode.badge, tone: mode.tone },
    { label: isZh ? '状态说明' : 'Status details', value: mode.note },
    {
      label: isZh ? '向量模型' : 'Embedding model',
      value: data.embeddingModel || (isZh ? '未启用' : 'Disabled'),
      mono: Boolean(data.embeddingModel),
    },
    {
      label: isZh ? '语义索引' : 'Semantic index',
      value: mode.showIndexed
        ? isZh
          ? `${embedded} / ${total} 条已索引`
          : `${embedded} / ${total} indexed`
        : isZh
          ? '当前使用关键词检索'
          : 'Keyword search active',
    },
    {
      label: isZh ? '回收站自动清理' : 'Auto purge trash',
      value: data.autoPurge ? (isZh ? '已开启' : 'Enabled') : isZh ? '已关闭（需手动清除）' : 'Off (manual purge)',
    },
  ]

  const safeUrl = statusRes.baseUrl.replace(/\(/g, '%28').replace(/\)/g, '%29')
  const dashboardHint = isZh
    ? `在 [完整 Web 管理页](${safeUrl}) 可配置云端智能、核对重复冲突、恢复归档与导入导出。`
    : `Open the [full web dashboard](${safeUrl}) for cloud AI settings, duplicate/conflict review, archive restore and import/export.`

  return {
    refreshSeconds: 60,
    blocks: [
      {
        type: 'heading',
        level: 1,
        text: isZh ? '混合记忆' : 'Hybrid Memory',
        icon: 'database',
        badges: [
          { text: mode.badge, tone: mode.tone },
          { text: isZh ? `服务端 v${data.version}` : `Server v${data.version}`, tone: 'neutral' },
        ],
      },
      {
        type: 'stats',
        items: [
          {
            label: isZh ? '活跃记忆' : 'Active memories',
            value: total,
            icon: 'database',
            note: isZh
              ? `全局 ${counts.global} · 项目 ${counts.project} · 机器人 ${counts.bot}`
              : `Global ${counts.global} · Project ${counts.project} · Bot ${counts.bot}`,
          },
          {
            label: isZh ? '语义索引' : 'Indexed',
            value: mode.showIndexed ? embedded : 0,
            icon: 'sparkles',
            note: mode.note,
            ...(mode.showIndexed && total > 0
              ? { progress: { done: Math.min(embedded, total), total, tone: mode.tone } }
              : {}),
          },
          {
            label: isZh ? '回收站' : 'Trash',
            value: trashCountTotal,
            icon: 'trash',
          },
          {
            label: isZh ? '作用域' : 'Scopes',
            value: scopeDetails.length,
            icon: 'folder',
          },
        ],
      },
      {
        type: 'buttons',
        actions: [
          {
            id: 'new-memory',
            label: isZh ? '新建记忆' : 'New Memory',
            icon: 'plus',
            open: { view: 'save-memory' },
            primary: true,
          },
          {
            id: 'refresh',
            label: isZh ? '刷新' : 'Refresh',
            icon: 'reload',
          },
        ],
      },
      {
        type: 'text',
        muted: true,
        text: dashboardHint,
      },
      {
        type: 'tabs',
        id: 'home-tabs',
        tabs: [
          {
            id: 'browse',
            label: isZh ? `记忆库 (${total})` : `Memories (${total})`,
            icon: 'database',
            blocks: browseBlocks,
          },
          {
            id: 'trash',
            label: isZh ? `回收站 (${trashCountTotal})` : `Trash (${trashCountTotal})`,
            icon: 'trash',
            blocks: [
              {
                type: 'table',
                id: 'trash-table',
                columns: [
                  { key: 'title', label: isZh ? '已删除记忆' : 'Deleted memory' },
                  { key: 'scope', label: isZh ? '作用域' : 'Scope' },
                  { key: 'deletedAt', label: isZh ? '删除于' : 'Deleted', format: 'ago' },
                ],
                rows: trashRows,
                paging: { page: trashPage, pages: trashPages, total: trashCountTotal },
                empty: {
                  title: isZh ? '回收站为空' : 'Trash is empty',
                  description: isZh
                    ? '已删除的记忆会保存在这里，可随时恢复或永久清除。'
                    : 'Deleted memories appear here until restored or permanently purged.',
                },
              },
            ],
          },
          {
            id: 'status',
            label: isZh ? '状态与范围' : 'Status & Scopes',
            icon: 'info',
            blocks: [
              {
                type: 'fields',
                title: isZh ? '记忆服务状态' : 'Service status',
                items: statusFields,
              },
              {
                type: 'table',
                id: 'scopes-table',
                title: isZh ? '全部作用域' : 'All scopes',
                columns: [
                  { key: 'name', label: isZh ? '名称' : 'Scope' },
                  { key: 'layer', label: isZh ? '层级' : 'Layer' },
                  { key: 'count', label: isZh ? '记忆数' : 'Memories', format: 'number' },
                  { key: 'updatedAt', label: isZh ? '最近更新' : 'Last updated', format: 'ago' },
                ],
                rows: scopeRows,
                empty: { title: isZh ? '暂无作用域' : 'No scopes yet' },
              },
            ],
          },
        ],
      },
    ],
  }
}

async function handleHomeAction(req) {
  const isZh = isZhLocale(req.locale)
  const action = req.action

  if (action === 'refresh') {
    await diagnose({ locale: req.locale })
    return { notice: isZh ? '已刷新混合记忆状态' : 'Refreshed Hybrid Memory' }
  }

  if (action === 'apply-filter') {
    const values = req.values || {}
    const query = typeof values.q === 'string' ? values.q.trim() : ''
    const scope = typeof values.scope === 'string' && values.scope ? values.scope : 'all'
    await storageSet('home_filter', { query, scope })
    return undefined
  }

  if (action === 'reset-filter') {
    await storageSet('home_filter', { query: '', scope: 'all' })
    return { notice: isZh ? '已重置筛选条件' : 'Filters reset' }
  }

  if (action === 'delete-memory') {
    const refs = (await storageGet('home_row_refs')) || {}
    const target = req.row && refs[req.row]
    if (!target) {
      return { error: isZh ? '记忆条目已变化，请刷新后再试' : 'Entry changed, refresh and try again' }
    }
    const res = await apiRequest('POST', '/v1/memory/delete', { scope: target.scope, id: target.id }, CALL_TIMEOUT_MS)
    if (!res.ok) return { error: res.message }
    await refreshViews(['overview-card'])
    diagnose({ locale: req.locale }).catch(() => null)
    return { notice: isZh ? `已将「${clipChars(target.title, 40)}」移入回收站` : `Moved "${clipChars(target.title, 40)}" to Trash` }
  }

  if (action === 'restore-trash' || action === 'purge-trash') {
    const trashId = typeof req.row === 'string' ? req.row : ''
    if (!/^[0-9a-f]{32}$/.test(trashId)) {
      return { error: isZh ? '操作已失效，请刷新回收站' : 'Refresh trash and try again' }
    }
    const op = action === 'purge-trash' ? 'purge' : 'restore'
    const res = await apiRequest('POST', `/v1/trash/${op}`, { trashId }, CALL_TIMEOUT_MS)
    if (!res.ok) return { error: res.message }
    if (res.data.ok !== true || (op === 'purge' ? res.data.purged !== true : !res.data.entry?.id)) {
      return { error: isZh ? '操作未完成，请刷新回收站' : 'Action failed. Refresh trash.' }
    }
    await refreshViews(['overview-card'])
    diagnose({ locale: req.locale }).catch(() => null)
    return {
      notice:
        op === 'purge'
          ? isZh
            ? '已永久清除记忆'
            : 'Memory permanently purged'
          : isZh
            ? '已恢复记忆'
            : 'Memory restored',
    }
  }

  if (action === 'filter-scope') {
    const refs = (await storageGet('scope_row_refs')) || {}
    const scopeKey = req.row && refs[req.row]
    if (!scopeKey) return { error: isZh ? '作用域已失效，请刷新' : 'Scope outdated, please refresh' }
    await storageSet('home_filter', { query: '', scope: scopeKey })
    return {
      notice: isZh
        ? '已切换筛选范围，切回「记忆库」页签查看'
        : 'Scope filter applied — switch to the Memories tab to view',
    }
  }

  return { error: isZh ? `未知操作：${action}` : `Unknown action: ${action}` }
}

async function renderMemoryDetail(req) {
  const isZh = isZhLocale(req.locale)
  const params = req.params || {}
  const id = typeof params.id === 'string' ? params.id : ''
  if (!id) {
    return {
      blocks: [
        {
          type: 'empty',
          icon: 'file',
          title: isZh ? '未指定记忆' : 'No memory selected',
          actions: [{ id: 'go-home', label: isZh ? '打开记忆库' : 'Open Memories', open: { view: 'home' }, primary: true }],
        },
      ],
    }
  }

  const scopesRes = await fetchScopes(CALL_TIMEOUT_MS)
  const detailMap = scopesRes.ok ? scopesRes.map : new Map()
  const scope = scopeFromParams(params, detailMap)
  const scopeKey = scopeKeyFromScope(scope)

  const [entryRes, similarRes, revRes] = await Promise.all([
    apiRequest('POST', '/v1/memory/get', { scope, id }, CALL_TIMEOUT_MS),
    apiRequest('POST', '/v1/memory/similar', { scope, id }, CALL_TIMEOUT_MS),
    apiRequest(
      'GET',
      `/v1/revisions?scopeKey=${encodeURIComponent(scopeKey)}&id=${encodeURIComponent(id)}&limit=20`,
      undefined,
      CALL_TIMEOUT_MS,
    ),
  ])

  if (!entryRes.ok) {
    return buildDisconnectedBlocks(entryRes, isZh)
  }
  const entry = entryRes.data && entryRes.data.entry
  if (!entry) {
    return {
      blocks: [
        {
          type: 'empty',
          icon: 'file',
          title: isZh ? '该记忆不存在或已被移入回收站' : 'Memory not found or moved to Trash',
          actions: [{ id: 'go-home', label: isZh ? '返回记忆库' : 'Back to Memories', open: { view: 'home' }, primary: true }],
        },
      ],
    }
  }

  const entryParams = paramsForEntry(scope, entry.id)
  const scopeBadge = scopeDisplayLabel({ ...scope, scopeKey }, isZh)
  const similarItems = similarRes.ok && Array.isArray(similarRes.data.items) ? similarRes.data.items : []
  const revisions = revRes.ok && Array.isArray(revRes.data.revisions) ? revRes.data.revisions : []

  const blocks = [
    {
      type: 'heading',
      level: 1,
      text: clipChars(entry.title || entry.id, 160),
      icon: layerIcon(scope.layer),
      badges: [{ text: scopeBadge, tone: scopeTone(scope.layer) }],
      ...(entry.description ? { description: entry.description } : {}),
    },
    {
      type: 'fields',
      items: [
        { label: isZh ? '作用域' : 'Scope', value: scopeBadge, tone: scopeTone(scope.layer) },
        { label: 'ID', value: entry.id, mono: true },
        { label: isZh ? '更新时间' : 'Updated', value: entry.updatedAt, format: 'dateTime' },
        { label: isZh ? '创建时间' : 'Created', value: entry.createdAt, format: 'dateTime' },
        {
          label: isZh ? '来源智能体' : 'Source agent',
          value: (entry.source && entry.source.agentId) || (isZh ? '手动创建' : 'Manual'),
        },
      ],
    },
    {
      type: 'buttons',
      actions: [
        {
          id: 'compose-memory',
          label: isZh ? '用此记忆新建会话' : 'Start with this memory',
          description: isZh ? '只预填草稿，由你确认发送' : 'Prepare a draft for you to review and send',
          icon: 'comment',
          primary: true,
        },
        {
          id: 'open-edit',
          label: isZh ? '编辑' : 'Edit',
          icon: 'file',
          open: { view: 'edit-memory', params: entryParams },
        },
        {
          id: 'delete-current',
          label: isZh ? '移入回收站' : 'Move to Trash',
          icon: 'trash',
          destructive: true,
          confirm: isZh
            ? `确定将「${clipChars(entry.title || entry.id, 60)}」移入回收站？可在回收站恢复。`
            : `Move "${clipChars(entry.title || entry.id, 60)}" to Trash? You can restore it later.`,
        },
        {
          id: 'open-home',
          label: isZh ? '返回记忆库' : 'All Memories',
          icon: 'database',
          open: { view: 'home' },
        },
      ],
    },
    { type: 'divider' },
    {
      type: 'text',
      text: entry.body && entry.body.trim()
        ? clipChars(entry.body, 20000)
        : isZh
          ? '_（无正文内容）_'
          : '_(No body text)_',
    },
  ]

  // A native code block preserves indentation and Markdown without clipboard access.
  if (entry.body) {
    blocks.push({
      type: 'disclosure', id: 'plain-text', title: isZh ? '复制原文' : 'Copy original text',
      blocks: [{ type: 'code', code: entry.body }],
    })
  }

  if (similarItems.length > 0) {
    blocks.push({
      type: 'disclosure',
      id: 'similar-disclosure',
      title: isZh ? '相似记忆' : 'Similar memories',
      note: String(similarItems.length),
      icon: 'sparkles',
      blocks: [
        {
          type: 'list',
          id: 'similar-list',
          rows: similarItems.slice(0, 15).map((sim) => {
            const badges = []
            if (sim.exact) {
              badges.push({ text: isZh ? '内容完全相同' : 'Exact duplicate', tone: 'warning' })
            } else if (typeof sim.cosine === 'number') {
              badges.push({
                text: `${isZh ? '语义相似 ' : 'Semantic '}${Math.round(sim.cosine * 100)}%`,
                tone: sim.cosine >= 0.85 ? 'warning' : 'info',
              })
            } else if (typeof sim.overlap === 'number' && sim.overlap > 0) {
              badges.push({
                text: `${isZh ? '字面相似 ' : 'Text match '}${Math.round(sim.overlap * 100)}%`,
                tone: 'info',
              })
            }
            return {
              id: clipChars(sim.id, 128),
              title: clipChars(sim.title || sim.id, 200),
              ...(badges.length ? { badges } : {}),
              actions: [
                {
                  id: 'open-sim',
                  label: isZh ? '查看' : 'Open',
                  open: { view: 'memory-detail', params: paramsForEntry(scope, sim.id) },
                },
              ],
            }
          }),
        },
      ],
    })
  }

  if (revisions.length > 0) {
    const typeLabel = (t) => {
      if (!isZh) {
        return (
          { create: 'Created', update: 'Updated', delete: 'Moved to Trash', restore: 'Restored' }[t] ||
          t ||
          'Updated'
        )
      }
      return (
        { create: '新建', update: '修改', delete: '移入回收站', restore: '从回收站恢复' }[t] ||
        t ||
        '修改'
      )
    }
    blocks.push({
      type: 'disclosure',
      id: 'revisions-disclosure',
      title: isZh ? '修订历史' : 'Revision history',
      note: String(revisions.length),
      icon: 'clock',
      blocks: [
        {
          type: 'list',
          id: 'revisions-list',
          rows: revisions.slice(0, 20).map((rev, idx) => ({
            id: `rev-${rev.rev_id || idx}`,
            title: clipChars(`v${rev.version} · ${rev.title || entry.id}`, 200),
            subtitle: clipChars(oneLine(rev.description || rev.body || ''), 240),
            badges: [{ text: typeLabel(rev.change_type), tone: rev.change_type === 'delete' ? 'danger' : 'neutral' }],
            end: formatShortDate(Number(rev.changed_at)),
          })),
        },
      ],
    })
  }

  return { blocks }
}

async function handleMemoryDetailAction(req) {
  const isZh = isZhLocale(req.locale)
  if (req.action === 'refresh') return undefined
  if (req.action === 'compose-memory') {
    const params = req.params || {}
    const scope = params.layer === 'bot' && params.key ? scopeFromParams(params) : quickScope(params)
    return composeMemories(scope, [params.id], isZh)
  }
  if (req.action === 'delete-current') {
    const params = req.params || {}
    const id = typeof params.id === 'string' ? params.id : ''
    if (!id) return { error: isZh ? '缺少记忆 ID' : 'Missing memory ID' }
    const scope = scopeFromParams(params)
    const res = await apiRequest('POST', '/v1/memory/delete', { scope, id }, CALL_TIMEOUT_MS)
    if (!res.ok) return { error: res.message }
    await refreshViews(['home', 'overview-card'])
    diagnose({ locale: req.locale }).catch(() => null)
    return {
      notice: isZh ? '已移入回收站' : 'Moved to Trash',
      open: { view: 'home' },
    }
  }
  return { error: isZh ? `未知操作：${req.action}` : `Unknown action: ${req.action}` }
}

async function buildScopeChoiceOptions({ draft, contextProject, scopesRes, isZh }) {
  const options = [{ value: 'global', label: isZh ? '全局（所有项目共享）' : 'Global (shared across projects)' }]
  const seen = new Set(['global'])
  const meta = {}

  const addProject = (projectKey, projectName, suffix = '') => {
    if (!projectKey) return
    const key = `project:${projectKey}`
    if (seen.has(key) || options.length >= MAX_FORM_CHOICES) return
    seen.add(key)
    const labelName = projectName || projectKey
    meta[key] = { layer: 'project', projectKey, projectName: labelName }
    options.push({
      value: key,
      label: clipChars((isZh ? '项目 · ' : 'Project · ') + labelName + suffix, 80),
    })
  }

  if (draft && draft.projectKey) {
    addProject(draft.projectKey, draft.projectName, isZh ? '（当前会话）' : ' (current session)')
  }
  if (contextProject && contextProject.projectKey) {
    addProject(contextProject.projectKey, contextProject.projectName, isZh ? '（当前项目）' : ' (current project)')
  }

  const details = scopesRes && scopesRes.ok ? scopesRes.details : []
  for (const s of details) {
    if (options.length >= MAX_FORM_CHOICES) break
    if (seen.has(s.scopeKey)) continue
    seen.add(s.scopeKey)
    if (s.layer === 'project' && s.projectKey) {
      meta[s.scopeKey] = { layer: 'project', projectKey: s.projectKey, projectName: s.projectName || s.projectKey }
      options.push({ value: s.scopeKey, label: clipChars(scopeDisplayLabel(s, isZh), 80) })
    } else if (s.layer === 'bot' && s.botId) {
      meta[s.scopeKey] = { layer: 'bot', botId: s.botId, botName: s.botName || s.botId }
      options.push({ value: s.scopeKey, label: clipChars(scopeDisplayLabel(s, isZh), 80) })
    }
  }
  return { options, seen, meta }
}

async function readSaveDraft(params) {
  if (params && params.composer) return composerDrafts.get(params.composer)
  return params && params.draft ? storageGet(`draft:${params.draft}`) : null
}

function expiredDraftMessage(isZh) {
  return isZh ? '草稿已失效，请从输入框重新打开保存表单' : 'Draft expired. Reopen the save form from the composer.'
}

async function renderSaveMemoryForm(req) {
  const isZh = isZhLocale(req.locale)
  const draft = await readSaveDraft(req.params)
  if (req.params && req.params.composer && !draft) throw new Error(expiredDraftMessage(isZh))
  const contextProject = req.context && req.context.project ? req.context.project : null
  const scopesRes = await fetchScopes(CALL_TIMEOUT_MS)

  const { options, seen } = await buildScopeChoiceOptions({ draft, contextProject, scopesRes, isZh })
  const preferredScope =
    (draft && draft.scopeKey && seen.has(draft.scopeKey) && draft.scopeKey) ||
    (contextProject && contextProject.projectKey && seen.has(`project:${contextProject.projectKey}`) && `project:${contextProject.projectKey}`) ||
    'global'

  const fullBody = draft && typeof draft.body === 'string' ? draft.body : ''
  const fullBodyChars = Array.from(fullBody).length
  const previewBody = clipChars(fullBody, FORM_BODY_MAX)

  const fields = [
    {
      type: 'choice',
      key: 'scope',
      label: isZh ? '保存范围' : 'Scope',
      description: isZh
        ? '项目记忆仅在该项目会话中召回；全局记忆跨项目共享。'
        : 'Project memories are recalled only in that project; Global is shared everywhere.',
      options,
      value: preferredScope,
    },
    {
      type: 'text',
      key: 'title',
      label: isZh ? '标题' : 'Title',
      placeholder: isZh ? '简短标题（最多 80 字）' : 'Short title (up to 80 chars)',
      value: draft ? clipChars(draft.title || '', 80) : '',
      maxLength: 80,
      required: true,
    },
    {
      type: 'text',
      key: 'description',
      label: isZh ? '一句话摘要' : 'One-line summary',
      description: isZh
        ? '会出现在智能体的记忆目录中，写清触发条件或适用场景。'
        : 'Shown in the agent memory index so it knows when to read this entry.',
      placeholder: isZh ? '可选（最多 200 字）' : 'Optional (up to 200 chars)',
      value: draft ? clipChars(draft.description || '', 200) : '',
      maxLength: 200,
    },
    {
      type: 'text',
      key: 'body',
      label: isZh ? '正文（支持 Markdown）' : 'Body (Markdown)',
      placeholder: isZh ? '写入要长期记住的约定、背景与做法…' : 'Write the fact, rule, or context to remember…',
      value: previewBody,
      lines: 10,
      maxLength: FORM_BODY_MAX,
    },
  ]

  if (fullBodyChars > FORM_BODY_MAX) {
    fields.push({
      type: 'switch',
      key: 'keepFull',
      label: isZh
        ? `保留超出 2,000 字的原文（共 ${fullBodyChars} 字）`
        : `Keep full clipped text (${fullBodyChars} chars)`,
      description: isZh
        ? '保持开启且未修改正文时，会完整保存原文（上限 8,000 字）。'
        : 'When on and the body box is unchanged, saves the full clipped text (up to 8,000 chars).',
      value: true,
    })
  }

  return {
    ...(draft && draft.projectName
      ? { scope: [clipChars((isZh ? '项目 · ' : 'Project · ') + draft.projectName, 80)] }
      : {}),
    fields,
    submit: {
      id: 'save',
      label: isZh ? '存入混合记忆' : 'Save to Hybrid Memory',
      icon: 'check',
      primary: true,
    },
  }
}

async function handleSaveMemoryAction(req) {
  const isZh = isZhLocale(req.locale)
  if (req.action !== 'save') return { error: isZh ? `未知操作：${req.action}` : `Unknown action: ${req.action}` }

  const values = req.values || {}
  const title = oneLine(values.title || '')
  if (!title) return { error: isZh ? '请填写标题' : 'Title is required' }
  const description = oneLine(values.description || '')
  let body = typeof values.body === 'string' ? values.body : ''

  const draft = await readSaveDraft(req.params)
  if (req.params && req.params.composer && !draft) return { error: expiredDraftMessage(isZh) }
  if (draft && typeof draft.body === 'string' && values.keepFull === true) {
    const preview = clipChars(draft.body, FORM_BODY_MAX)
    if (body === preview) {
      body = clipChars(draft.body, SERVER_BODY_MAX)
    }
  }

  if (req.params && req.params.composer &&
      (typeof values.scope !== 'string' || scopeKeyFromScope(scopeFromScopeKey(values.scope)) !== values.scope)) {
    return { error: isZh ? '请确认草稿保存范围' : 'Confirm the scope for this draft.' }
  }
  const chosenScopeKey = typeof values.scope === 'string' && values.scope ? values.scope : 'global'
  const scopesRes = await fetchScopes(CALL_TIMEOUT_MS)
  const detailMap = scopesRes.ok ? scopesRes.map : new Map()
  let scope = scopeFromScopeKey(chosenScopeKey, detailMap)
  if (scope.layer === 'project' && draft && draft.projectKey === scope.projectKey && draft.projectName) {
    scope = { ...scope, projectName: draft.projectName }
  } else if (
    scope.layer === 'project' &&
    req.context &&
    req.context.project &&
    req.context.project.projectKey === scope.projectKey &&
    req.context.project.projectName
  ) {
    scope = { ...scope, projectName: req.context.project.projectName }
  }

  const payload = {
    scope,
    draft: {
      title: clipChars(title, 80),
      description: clipChars(description, 200),
      body: clipChars(body, SERVER_BODY_MAX),
    },
    ...(draft && draft.source ? { source: draft.source } : {}),
  }

  const res = await apiRequest('POST', '/v1/memory/create', payload, CALL_TIMEOUT_MS)
  if (!res.ok) return { error: res.message }
  if (req.params && req.params.composer) composerDrafts.delete(req.params.composer)
  if (req.params && req.params.draft) await storageDelete(`draft:${req.params.draft}`)
  await refreshViews(['home', 'overview-card'])
  diagnose({ locale: req.locale }).catch(() => null)

  const entry = res.data && res.data.entry
  return {
    notice: isZh ? '已存入混合记忆' : 'Saved to Hybrid Memory',
    ...(entry && entry.id
      ? { open: { view: 'memory-detail', params: paramsForEntry(scope, entry.id) } }
      : { open: { view: 'home' } }),
  }
}

async function renderEditMemoryForm(req) {
  const isZh = isZhLocale(req.locale)
  const params = req.params || {}
  const id = typeof params.id === 'string' ? params.id : ''
  const scopesRes = await fetchScopes(CALL_TIMEOUT_MS)
  const scope = scopeFromParams(params, scopesRes.ok ? scopesRes.map : new Map())

  const [entryRes, infoRes] = await Promise.all([
    apiRequest('POST', '/v1/memory/get', { scope, id }, CALL_TIMEOUT_MS),
    apiRequest('POST', '/v1/manage/info', { scope, id }, CALL_TIMEOUT_MS),
  ])
  if (!entryRes.ok) throw new Error(entryRes.message)
  const entry = entryRes.data && entryRes.data.entry
  if (!entry) throw new Error(isZh ? '记忆不存在或已删除' : 'Memory not found')

  const version =
    infoRes.ok && infoRes.data && infoRes.data.item && infoRes.data.item.ref
      ? infoRes.data.item.ref.version
      : null
  const editKey = `edit:${hashRef(`${scopeKeyFromScope(scope)}\0${id}`)}`
  await storageSet(editKey, { version, body: entry.body || '' })

  const fullBodyChars = Array.from(entry.body || '').length
  const fields = [
    {
      type: 'text',
      key: 'title',
      label: isZh ? '标题' : 'Title',
      value: clipChars(entry.title || '', 80),
      maxLength: 80,
      required: true,
    },
    {
      type: 'text',
      key: 'description',
      label: isZh ? '一句话摘要' : 'One-line summary',
      value: clipChars(entry.description || '', 200),
      maxLength: 200,
    },
    {
      type: 'text',
      key: 'body',
      label: isZh ? '正文（支持 Markdown）' : 'Body (Markdown)',
      value: clipChars(entry.body || '', FORM_BODY_MAX),
      lines: 10,
      maxLength: FORM_BODY_MAX,
      ...(fullBodyChars > FORM_BODY_MAX
        ? {
            description: isZh
              ? `原文共 ${fullBodyChars} 字，超出插件表单 2,000 字上限；如需编辑全文请打开 Web 管理页。`
              : `Original body has ${fullBodyChars} chars (above the 2,000-char form cap). Use the web dashboard to edit long bodies.`,
          }
        : {}),
    },
  ]
  if (fullBodyChars > FORM_BODY_MAX) {
    fields.push({
      type: 'switch',
      key: 'keepLongBody',
      label: isZh ? '保持原始长正文不变（仅保存标题和摘要修改）' : 'Keep original long body unchanged',
      value: true,
    })
  }

  return {
    scope: [scopeDisplayLabel(scope, isZh), entry.id],
    fields,
    submit: {
      id: 'update',
      label: isZh ? '保存修改' : 'Save changes',
      icon: 'check',
      primary: true,
    },
  }
}

async function handleEditMemoryAction(req) {
  const isZh = isZhLocale(req.locale)
  if (req.action !== 'update') return { error: isZh ? `未知操作：${req.action}` : `Unknown action: ${req.action}` }
  const params = req.params || {}
  const id = typeof params.id === 'string' ? params.id : ''
  const scopesRes = await fetchScopes(CALL_TIMEOUT_MS)
  const scope = scopeFromParams(params, scopesRes.ok ? scopesRes.map : new Map())
  const values = req.values || {}

  const title = oneLine(values.title || '')
  if (!title) return { error: isZh ? '请填写标题' : 'Title is required' }
  const description = oneLine(values.description || '')
  const editKey = `edit:${hashRef(`${scopeKeyFromScope(scope)}\0${id}`)}`
  const saved = (await storageGet(editKey)) || {}
  const body =
    values.keepLongBody === true && typeof saved.body === 'string'
      ? saved.body
      : typeof values.body === 'string'
        ? values.body
        : ''

  const payload = {
    scope,
    id,
    draft: {
      title: clipChars(title, 80),
      description: clipChars(description, 200),
      body: clipChars(body, SERVER_BODY_MAX),
    },
    ...(Number.isSafeInteger(saved.version) && saved.version >= 1
      ? { expectedVersion: saved.version }
      : {}),
  }
  const res = await apiRequest('POST', '/v1/memory/update', payload, CALL_TIMEOUT_MS)
  if (!res.ok) return { error: res.message }
  await storageDelete(editKey)
  await refreshViews(['home', 'overview-card'])
  return {
    notice: isZh ? '已更新记忆' : 'Memory updated',
    open: { view: 'memory-detail', params: paramsForEntry(scope, id) },
  }
}

async function renderTrashList(req) {
  const isZh = isZhLocale(req.locale)
  const limit = 25
  const requested = Number(req.params && req.params.offset)
  const offset = Number.isSafeInteger(requested) && requested >= 0 ? requested : 0
  const statusSync = offset === 0 ? syncStatusForView(req.locale) : null
  const res = await apiRequest(
    'GET',
    `/v1/trash?limit=${limit}&offset=${offset}&compact=true`,
    undefined,
    CALL_TIMEOUT_MS,
  )
  if (statusSync) await waitAtMost(statusSync, VIEW_STATUS_GRACE_MS)
  if (!res.ok) {
    throw new Error(res.message)
  }
  const { items, total, hasMore } = res.data
  if (!Array.isArray(items) || !Number.isSafeInteger(total) || typeof hasMore !== 'boolean') {
    throw new Error('Invalid trash response. Upgrade the memory server.')
  }
  const rows = items.map((item) => {
    const entry = item.entry || {}
    const scopeLabel =
      item.layer === 'global'
        ? 'global'
        : item.layer === 'project'
          ? `project:${item.projectName || item.projectKey || ''}`
          : `bot:${item.botName || item.botId || ''}`
    if (typeof item.trashId !== 'string' || !/^[0-9a-f]{32}$/.test(item.trashId))
      throw new Error('Invalid trash ID')
    const target = String(item.scopeKey || scopeLabel)
    const detail = target.length > 76 ? target.slice(0, 32) + '…' + target.slice(-40) : target
    return {
      id: item.trashId,
      title: String(entry.title || entry.id || 'Untitled').slice(0, 200),
      subtitle: (
        (item.cleaned ? (isZh ? '过期清理 · ' : 'Expired · ') : '') +
        String(entry.description || entry.body || '')
      ).slice(0, 260),
      badges: [{ text: scopeDisplayLabel(item, isZh), tone: scopeTone(item.layer) }],
      end: formatShortDate(item.deletedAt),
      actions: [
        {
          id: `restore:${item.trashId}`,
          label: isZh ? '恢复' : 'Restore',
          primary: true,
        },
        {
          id: `purge:${item.trashId}`,
          label: isZh ? '永久删除' : 'Purge',
          destructive: true,
          confirm: isZh
            ? `确定永久删除 ${detail} 中的「${entry.title || entry.id}」？此操作不可撤销。`
            : `Permanently delete from ${detail} "${entry.title || entry.id}"? This cannot be undone.`,
        },
      ],
    }
  })

  const actions = []
  const page = (id, label, start) => ({
    id,
    label,
    open: { view: 'trash', params: { offset: String(start) } },
  })
  if (offset > 0)
    actions.push(page('prev', isZh ? '上一页' : 'Previous', Math.max(0, offset - limit)))
  if (hasMore) actions.push(page('next', isZh ? '下一页' : 'Next', offset + limit))
  return {
    actions,
    scope: [isZh ? `共 ${total} 条已删除记忆` : `${total} deleted memories`],
    rows,
    empty: {
      title: isZh ? '回收站为空' : 'Trash is empty',
      description: isZh
        ? '已删除的记忆可在保留期内恢复。'
        : 'Deleted memories can be restored during the retention period.',
    },
  }
}

async function handleTrashAction(req) {
  const isZh = isZhLocale(req.locale)
  const match = /^(restore|purge):([a-f0-9]{32})$/.exec(req.action)
  if (!match) return { error: isZh ? '操作已失效，请刷新回收站' : 'Refresh trash and try again' }
  const [, operation, trashId] = match
  const res = await apiRequest('POST', `/v1/trash/${operation}`, { trashId }, CALL_TIMEOUT_MS)
  if (!res.ok) return { error: res.message }
  const purge = operation === 'purge'
  if (res.data.ok !== true || (purge ? res.data.purged !== true : !res.data.entry?.id)) {
    return { error: isZh ? '操作未完成，请刷新回收站' : 'Action failed. Refresh trash.' }
  }
  await refreshViews(['home', 'overview-card'])
  return {
    notice: purge
      ? isZh
        ? '已永久清除记忆'
        : 'Memory permanently purged'
      : isZh
        ? '已恢复记忆'
        : 'Memory restored',
  }
}

kettu.on('view.data', async (req) => {
  if (!req || !req.view) return undefined
  if (req.view === 'trash') return renderTrashList(req)
  if (req.view === 'home') return renderHomePage(req)
  if (req.view === 'quick-memory') return renderQuickMemory(req)
  if (req.view === 'overview-card') return renderOverviewCard(req)
  if (req.view === 'memory-review') return renderReview(req)
  if (req.view === 'memory-detail') return renderMemoryDetail(req)
  if (req.view === 'save-memory') return renderSaveMemoryForm(req)
  if (req.view === 'edit-memory') return renderEditMemoryForm(req)
  return undefined
})

kettu.on('view.action', async (req) => {
  if (!req || !req.view || typeof req.action !== 'string') return undefined
  if (req.view === 'trash') return handleTrashAction(req)
  if (req.view === 'home') return handleHomeAction(req)
  if (req.view === 'quick-memory') return handleQuickAction(req)
  if (req.view === 'memory-review' && req.action === 'review') {
    const key = req.values && typeof req.values.scope === 'string' ? req.values.scope : ''
    const scope = scopeFromScopeKey(key)
    if (scopeKeyFromScope(scope) !== key) return { error: isZhLocale(req.locale) ? '请选择范围' : 'Select a scope' }
    const params = paramsForEntry(scope, '')
    delete params.id
    return { open: { view: 'memory-review', params } }
  }
  if (req.view === 'memory-detail') return handleMemoryDetailAction(req)
  if (req.view === 'save-memory') return handleSaveMemoryAction(req)
  if (req.view === 'edit-memory') return handleEditMemoryAction(req)
  return undefined
})
