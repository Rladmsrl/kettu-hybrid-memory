// Kettu Tier 2 QuickJS Memory Backend Plugin for kettu-hybrid-memory.
// Implements all 7 `memory.*` hooks plus the declarative `trash` page view.

const SESSION_CONTEXT_TIMEOUT_MS = 1200
const STATUS_TIMEOUT_MS = 4000
const CALL_TIMEOUT_MS = 12000
const STATUS_SYNC_COOLDOWN_MS = 5000
const VIEW_STATUS_GRACE_MS = 250

let lastStatusSyncAt = 0
let statusSeq = 0
let inflightViewSync = null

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
    return { ok: false, code: 'needs_setup', message: '远程服务请用 HTTPS，本机可用回环地址 / Use HTTPS or a local loopback URL.' }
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
  return { ok: true, data: parsed }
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

async function diagnose(payload) {
  const seq = ++statusSeq
  const isZh = await resolveIsZh(payload)
  const res = await apiRequest('POST', '/v1/memory/status', {}, STATUS_TIMEOUT_MS)
  if (!res.ok) {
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
    const summary =
      messages[res.code] ||
      (isZh ? '连接失败，请检查服务地址和网络权限' : 'Connection failed, check service and network permission')
    if (seq === statusSeq) await setStatusSafe(summary)
    return { healthy: false, summary }
  }
  const data = res.data || {}
  if (data.apiVersion !== 1 || !/^0\.2\.\d+$/.test(data.version)) {
    const summary = isZh
      ? '请使用 0.2.x 服务端（自动整理需 0.2.2）'
      : 'Use server 0.2.x (0.2.2+ for cloud automation)'
    if (seq === statusSeq) await setStatusSafe(summary)
    return { healthy: false, summary }
  }
  const total = data.counts.global + data.counts.project + data.counts.bot
  const embedded =
    Number.isSafeInteger(data.embeddedCount) && data.embeddedCount >= 0 ? data.embeddedCount : 0
  const state = data.embeddingEnabled ? data.embeddingState : 'off'
  const fallback =
    data.localSemantic && data.localSemantic.state === 'ready' && data.localSemantic.indexed > 0
      ? (isZh ? '已回退本地语义' : 'using local semantics')
      : (isZh ? '已回退关键词' : 'using keyword')
  const modeLabel =
    !data.embeddingEnabled || state === 'off'
      ? isZh
        ? '关键词搜索'
        : 'Keyword search'
      : state === 'ready'
        ? isZh
          ? '语义搜索可用'
          : 'Semantic ready'
        : state === 'untested'
          ? isZh
            ? '语义搜索待验证'
            : 'Semantic untested'
          : state === 'needs_consent'
            ? isZh
              ? '语义搜索待确认，' + fallback
              : 'Semantic needs approval, ' + fallback
            : CONFIG_STATES[state]
              ? isZh
                ? '语义搜索配置异常，' + fallback
                : 'Semantic misconfigured, ' + fallback
              : isZh
                ? '语义搜索异常，' + fallback
                : 'Semantic failed, ' + fallback
  const showIndexed = data.embeddingEnabled && (state === 'ready' || state === 'untested')
  const countLabel =
    total === 0
      ? isZh
        ? '暂无记忆'
        : 'No memories'
      : isZh
        ? total + ' 条记忆' + (showIndexed ? '（已索引 ' + embedded + ' 条）' : '')
        : total + (total === 1 ? ' memory' : ' memories') + (showIndexed ? ' (' + embedded + ' indexed)' : '')
  const unhealthy = data.healthy ? '' : isZh ? ' · 服务异常' : ' · Unhealthy'
  const upgrade = /^0\.2\.[01]$/.test(data.version)
    ? isZh
      ? ' · 升级服务端至 0.2.2 可用自动整理'
      : ' · Upgrade server to 0.2.2 for automation'
    : ''
  const summary = ('v' + data.version + ' · ' + modeLabel + ' · ' + countLabel + unhealthy + upgrade).slice(0, 120)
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
  return res.data
})

kettu.on('memory.update', async (payload) => {
  const res = await apiRequest('POST', '/v1/memory/update', payload || {}, CALL_TIMEOUT_MS)
  if (!res.ok) {
    return { ok: false, code: res.code, message: res.message }
  }
  return res.data
})

kettu.on('memory.delete', async (payload) => {
  const res = await apiRequest('POST', '/v1/memory/delete', payload || {}, CALL_TIMEOUT_MS)
  if (!res.ok) {
    return { ok: false, code: res.code, message: res.message }
  }
  return res.data
})

kettu.on('settings.changed', async (payload) => {
  await diagnose(payload)
})

kettu.on('app.locale', async (payload) => {
  await diagnose(payload)
})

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

kettu.on('view.data', async (req) => {
  if (!req || req.view !== 'trash') return undefined
  const isZh = typeof req.locale === 'string' && req.locale.toLowerCase().startsWith('zh')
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
      subtitle: ((item.cleaned ? (isZh ? '过期清理 · ' : 'Expired · ') : '') + String(entry.description || entry.body || '')).slice(0, 260),
      badges: [{ text: scopeLabel.slice(0, 40), tone: 'info' }],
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
})

kettu.on('view.action', async (req) => {
  if (!req || req.view !== 'trash' || typeof req.action !== 'string') return undefined
  const isZh = typeof req.locale === 'string' && req.locale.toLowerCase().startsWith('zh')

  const match = /^(restore|purge):([a-f0-9]{32})$/.exec(req.action)
  if (!match) return { error: isZh ? '操作已失效，请刷新回收站' : 'Refresh trash and try again' }
  const [, operation, trashId] = match
  const res = await apiRequest('POST', `/v1/trash/${operation}`, { trashId }, CALL_TIMEOUT_MS)
  if (!res.ok) return { error: res.message }
  const purge = operation === 'purge'
  if (res.data.ok !== true || (purge ? res.data.purged !== true : !res.data.entry?.id)) {
    return { error: isZh ? '操作未完成，请刷新回收站' : 'Action failed. Refresh trash.' }
  }
  return {
    notice: purge
      ? isZh
        ? '已永久清除记忆'
        : 'Memory permanently purged'
      : isZh
        ? '已恢复记忆'
        : 'Memory restored',
  }
})
