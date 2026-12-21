import { dashboard, explain } from './intelligence.js'
const el = (id) => document.getElementById(id)
const zh = new Map(Array.from(document.querySelectorAll('[data-en]'), (n) => [n, n.textContent]))
let english = false
try {
  english = localStorage.getItem('khm_lang') === 'en'
} catch {}
const tr = (cn, en) => (english ? en : cn)
// Built-in semantic index shown in basic mode. Nothing is sent out of the server.
const localLabel = (info) =>
  info.state === 'ready'
    ? tr('本地语义（已索引 ', 'Local semantic (') +
      info.indexed +
      ' / ' +
      info.total +
      tr('）', ' indexed)')
    : info.state === 'unavailable'
      ? tr('本地语义不可用，使用关键词检索', 'Local semantic unavailable, keyword search')
      : info.state === 'downloading'
        ? tr('本地语义模型下载中', 'Downloading local semantic model')
        : tr('本地语义加载中', 'Loading local semantic model')
let authenticated = false
let requiresAuth = true
let offset = 0
let current = null
let poller = null
const limit = 12
const date = (ms) => new Date(ms).toLocaleString()
let currentScope = 'global'
const scopeKey = () => currentScope || 'global'
let view = 'active'
let aiTab = 'features'
let openConnection = ''
let lastIdentity = ''
let lastQuery = ''
const validViews = new Set(['active', 'review', 'archives', 'trash', 'settings', 'ai'])
const validAiTabs = new Set(['features', 'connections', 'usage'])
const scopeLabel = (key) =>
  key === 'global'
    ? tr('全局', 'Global')
    : key.startsWith('project:')
      ? tr('项目 · ', 'Project · ') + key.slice(8)
      : tr('机器人 · ', 'Bot · ') + key.slice(4)
const scope = () => {
  const key = scopeKey()
  if (key === 'global') return { layer: 'global' }
  if (key.startsWith('project:')) return { layer: 'project', projectKey: key.slice(8) }
  return { layer: 'bot', botId: key.slice(4) }
}
function readHash() {
  view = 'active'
  aiTab = 'features'
  currentScope = 'global'
  const raw = location.hash.replace(/^#/, '')
  if (!raw) return
  const params = new URLSearchParams(raw)
  const v = params.get('view')
  const t = params.get('tab')
  const s = params.get('scope')
  if (v && validViews.has(v)) view = v
  if (t && validAiTabs.has(t)) aiTab = t
  if (s && (s === 'global' || s.startsWith('project:') || s.startsWith('bot:'))) currentScope = s
}
function writeHash() {
  if (!authenticated) return
  const params = new URLSearchParams()
  if (view !== 'active') params.set('view', view)
  if (view === 'ai' && aiTab !== 'features') params.set('tab', aiTab)
  if (currentScope !== 'global') params.set('scope', currentScope)
  const next = params.toString() ? '#' + params.toString() : location.pathname + location.search
  if ((params.toString() ? '#' + params.toString() : '') !== location.hash) {
    history.replaceState(null, '', next)
  }
}
function add(parent, tag, text) {
  const node = document.createElement(tag)
  node.textContent = text
  parent.append(node)
  return node
}
function clearError() {
  el('error').replaceChildren()
}
function showError(message, actions = []) {
  const box = el('error')
  box.replaceChildren()
  if (!message) return
  add(box, 'span', message)
  for (const act of actions) button(box, act.label, act.fn)
  box.scrollIntoView({ block: 'nearest' })
}
function setBusy(busy) {
  if (busy) el('library').setAttribute('aria-busy', 'true')
  else el('library').removeAttribute('aria-busy')
  el('records').inert = el('settings').inert = busy
  el('go').disabled = busy
}
function enterAuthenticatedUi() {
  authenticated = true
  el('boot').hidden = el('login').hidden = true
  el('library').hidden = false
  el('lock').hidden = !requiresAuth
  el('lock').disabled = false
  el('lock').textContent = tr('退出登录', 'Sign out')
}

function resetView(showLogin = true) {
  current?.abort()
  current = null
  poller?.abort()
  poller = null
  authenticated = false
  offset = 0
  lastIdentity = ''
  for (const key of [
    'status',
    'items',
    'details',
    'scope',
    'error',
    'count',
    'settings',
    'notice',
    'confirm-title',
    'confirm-message',
  ])
    el(key).replaceChildren()
  el('query').value = el('token').value = ''
  lastQuery = ''
  el('token').type = 'password'
  el('toggle-token').textContent = tr('显示', 'Show')
  el('confirm').close()
  el('accept').onclick = null
  setBusy(false)
  el('lock').disabled = false
  el('lock').textContent = tr('退出登录', 'Sign out')
  el('library').hidden = el('lock').hidden = el('boot').hidden = true
  el('login').hidden = !showLogin
}

async function authRequest(route, data) {
  const headers = { 'x-khm-session': '1' }
  if (data !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch('v1/' + route, {
    signal: AbortSignal.timeout(10000),
    method: data !== undefined ? 'POST' : 'GET',
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    headers,
    body: data !== undefined ? JSON.stringify(data) : undefined,
  })
  const body = await res.json().catch(() => null)
  if (res.status !== 200) {
    const error = new Error(String(res.status))
    error.status = res.status
    if (body?.code) error.reason = body.code
    throw error
  }
  if (!body || typeof body !== 'object') {
    const error = new Error('invalid_response')
    error.reason = 'invalid_response'
    throw error
  }
  return body
}

async function logout() {
  current?.abort()
  current = null
  poller?.abort()
  poller = null
  authenticated = false
  lastIdentity = ''
  for (const key of ['status', 'items', 'details', 'settings', 'notice']) el(key).replaceChildren()
  el('confirm').close()
  el('accept').onclick = null
  setBusy(false)
  el('library').hidden = el('login').hidden = el('boot').hidden = true
  el('lock').hidden = false
  el('lock').disabled = true
  el('lock').textContent = tr('退出中…', 'Signing out…')
  clearError()
  try {
    const res = await authRequest('session/logout', {})
    if (res.ok !== true) throw new Error('logout_unconfirmed')
  } catch {
    el('lock').disabled = false
    el('lock').textContent = tr('退出登录', 'Sign out')
    showError(
      tr(
        '未能确认服务端已注销会话，当前浏览器的登录状态可能仍有效，请重试退出登录。',
        'Could not confirm server sign-out. Your session may still be active—please retry.',
      ),
      [{ label: tr('重试退出登录', 'Retry sign out'), fn: logout }],
    )
    return
  }
  view = 'active'
  aiTab = 'features'
  currentScope = 'global'
  openConnection = ''
  history.replaceState(null, '', location.pathname + location.search)
  resetView(true)
  el('token').focus()
}

async function request(route, data, customSignal) {
  const signal = customSignal === null ? undefined : customSignal || current?.signal
  const headers = { 'x-khm-session': '1' }
  if (data !== undefined) headers['content-type'] = 'application/json'
  const res = await fetch('v1/' + route, {
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
    method: data !== undefined ? 'POST' : 'GET',
    credentials: 'same-origin',
    redirect: 'error',
    cache: 'no-store',
    headers,
    body: data !== undefined ? JSON.stringify(data) : undefined,
  })
  if (!res.ok) {
    const body = await res.json().catch(() => null)
    const error = new Error(String(res.status))
    error.status = res.status
    if (body?.code) error.reason = body.code
    throw error
  }
  const result = await res.json()
  signal?.throwIfAborted()
  return result
}

async function run(task) {
  current?.abort()
  const controller = (current = new AbortController())
  clearError()
  el('notice').textContent = ''
  try {
    await task()
  } catch (err) {
    if (controller.signal.aborted) return
    const status = err.status || Number(err.message)
    if (status === 401) {
      resetView(true)
      showError(
        tr(
          '登录状态已失效或令牌无效，请重新连接。',
          'Session expired or invalid token. Please sign in again.',
        ),
      )
    } else if (status === 403 && err.reason === 'auth_required') {
      showError(
        tr(
          '服务端未配置 API_TOKEN，无法启用云端智能。',
          'Configure API_TOKEN on the server before enabling Cloud mode.',
        ),
      )
    } else if (status === 409) {
      showError(
        tr(
          '记录或策略已变化，或条目受保护。请刷新后重新核对。',
          'Record or policy changed, or protected. Refresh and review again.',
        ),
        [{ label: tr('刷新', 'Refresh'), fn: () => run(() => list(offset)) }],
      )
    } else if (status === 429) {
      showError(
        tr('请求过于频繁，请稍后再试。', 'Too many requests. Please try again shortly.'),
        [{ label: tr('刷新', 'Refresh'), fn: () => run(() => list(offset)) }],
      )
    } else {
      showError(
        err.reason
          ? explain(tr, err.reason)
          : tr('请求失败，请检查服务并刷新列表。', 'Request failed. Check the server and refresh.'),
        [{ label: tr('刷新', 'Refresh'), fn: () => run(() => list(offset)) }],
      )
    }
  } finally {
    if (current === controller) {
      setBusy(false)
    }
  }
}

const manage = (action, data = {}) => request('manage/' + action, { scope: scope(), ...data })
const group = (parent, css = 'actions') => {
  const row = add(parent, 'div', '')
  row.className = css
  return row
}
function button(parent, label, fn, primary = false) {
  const b = add(parent, 'button', label)
  b.type = 'button'
  b.onclick = fn
  if (primary) b.className = 'primary'
  return b
}
function input(parent, label, type, value, attrs = {}) {
  const wrap = add(parent, 'label', label)
  const field = add(wrap, 'input', '')
  field.type = type
  if (type === 'checkbox') {
    field.checked = value
    wrap.prepend(field)
    wrap.className = 'check'
  } else field.value = value ?? ''
  Object.assign(field, attrs)
  return field
}
function ask(title, message, task, global = false) {
  el('confirm-title').textContent = title
  el('confirm-message').textContent =
    (global ? tr('全站', 'Server-wide') : scopeLabel(scopeKey())) + ' · ' + message
  el('accept').onclick = () => {
    el('confirm').close()
    run(task)
  }
  el('confirm').classList.toggle('long-message', message.length > 260)
  el('confirm').showModal()
  el('confirm-message').scrollTop = 0
}
el('cancel').onclick = () => el('confirm').close()
el('confirm').onclose = () => {
  el('accept').onclick = null
}
const actionName = (key) =>
  ({
    schedule: tr('设置生效时间', 'Scheduled change'),
    undoChange: tr('撤销生效时间', 'Reverted change'),
    merge: tr('合并', 'Merge'),
    expired: tr('到期归档', 'Expired'),
    cleanup: tr('移入回收站', 'Move to trash'),
    manual: tr('手动归档', 'Manual archive'),
    resolved: tr('冲突归档', 'Conflict archive'),
    keep: tr('保留', 'Keep'),
    ignore: tr('忽略', 'Ignore'),
    restore: tr('恢复', 'Restore'),
    trashRestore: tr('回收站恢复', 'Restore trash'),
    policy: tr('保存策略', 'Save rules'),
    edit: tr('调整属性', 'Edit properties'),
    exact: tr('完全重复', 'Identical'),
    conflict: tr('可能冲突', 'Possible conflict'),
    similar: tr('相似内容', 'Similar'),
    create: tr('新增', 'Create'),
    update: tr('更新', 'Update'),
    delete: tr('删除', 'Delete'),
  })[key] ?? key
function showNotice(message) {
  el('notice').textContent = message
  if (message) el('notice').scrollIntoView({ block: 'nearest', behavior: 'smooth' })
}
async function refresh(message) {
  await list(offset)
  showNotice(message)
}
function record(parent, item, prefix = '', onEdit = null) {
  if (onEdit) {
    const head = group(parent, 'detail-head')
    add(head, 'h2', prefix + item.title)
    button(head, tr('编辑内容', 'Edit content'), onEdit)
  } else {
    add(parent, 'h2', prefix + item.title)
  }
  add(
    parent,
    'time',
    [
      item.id,
      date(item.updatedAt),
      item.agent ?? item.source?.agentId,
      item.session ?? item.source?.sessionId,
    ]
      .filter(Boolean)
      .join(' · '),
  )
  if (item.description) add(parent, 'p', item.description)
  add(parent, 'pre', item.body)
  if (item.protected) add(parent, 'small', tr('已保护', 'Protected'))
  if (item.cloudSkipped === 'sensitive')
    add(
      parent,
      'p',
      tr(
        '当前命中敏感过滤，已跳过云端索引与自动优化。',
        'Currently matches the sensitive filter; excluded from cloud indexing and automation.',
      ),
    ).className = 'signal'
  if (prefix) {
    add(
      parent,
      'time',
      tr('重要性 ', 'Importance ') +
        item.score +
        (item.automatic
          ? tr('（智能评分）', ' (automatic)')
          : item.accepted
            ? tr('（已采纳）', ' (accepted)')
            : item.manualScore == null
              ? ''
              : tr('（手动）', ' (manual)')) +
        (item.expiresAt == null ? '' : tr(' · 到期 ', ' · Expires ') + date(item.expiresAt)),
    )
  }
}
async function compare(ref, peer) {
  const box = el('details')
  box.replaceChildren()
  add(box, 'p', tr('正在加载对比…', 'Loading comparison…'))
  box.setAttribute('aria-busy', 'true')
  let result
  try {
    result = await manage('compare', { ref, peer })
  } catch (err) {
    box.replaceChildren()
    throw err
  } finally {
    box.removeAttribute('aria-busy')
  }
  box.replaceChildren()
  const { kind, left, right, evidence, dismissed, canMerge, canReverse, cosine } = result
  add(box, 'small', actionName(kind) + (cosine == null ? '' : tr(' · 语义相似 ', ' · Semantic ') + cosine.toFixed(2)))
  if (evidence?.key) {
    const words = {
      positive: tr('肯定', 'Positive'),
      negative: tr('否定', 'Negative'),
      on: tr('开启', 'On'),
      off: tr('关闭', 'Off'),
    }
    const value = (x) => (['toggle', 'polarity'].includes(evidence.kind) ? words[x] : x)
    add(
      box,
      'p',
      evidence.key + ' · ' + value(evidence.left) + ' / ' + value(evidence.right),
    ).className = 'signal'
  }
  record(box, left, 'A · ')
  record(box, right, 'B · ')
  if (dismissed) {
    add(
      box,
      'p',
      tr(
        '这对记录已忽略。修改任一条后会重新核对。',
        'Pair dismissed. Changes to either record trigger a new review.',
      ),
    )
    button(group(box), tr('返回列表', 'Back to list'), () => run(() => list(offset)))
    return
  }
  const conflict = kind === 'conflict'
  const allowA = conflict ? !right.protected : canMerge
  const allowB = conflict ? !left.protected : canReverse
  add(
    box,
    'p',
    allowA || allowB
      ? tr(
          '保留所选原文，另一条移入归档，可随时恢复。',
          'Keep the selected text and archive the other. You can restore it later.',
        )
      : tr(
          '仅供核对。受保护、已关联、已忽略或差异较大的记录不能合并。',
          'Review only. Protected, linked, dismissed or dissimilar records cannot be merged.',
        ),
  )
  const actions = group(box)
  function keep(a, b, label) {
    const title = conflict ? tr('保留 ', 'Keep ') + label : tr('合并到 ', 'Merge into ') + label
    button(
      actions,
      title,
      () =>
        ask(
          title,
          tr('保留 ', 'Keep ') + a.id + tr('，归档 ', ' and archive ') + b.id,
          async () => {
            await manage(conflict ? 'resolve' : 'merge', { ref: a.ref, peer: b.ref })
            await refresh(b.id + tr(' 已归档', ' archived'))
          },
        ),
      true,
    )
  }
  if (allowA) keep(left, right, 'A')
  if (allowB) keep(right, left, 'B')
  if (view === 'review')
    button(actions, tr('忽略这对', 'Dismiss pair'), () =>
      ask(
        tr('忽略这对', 'Dismiss pair'),
        tr(
          '保留两条记录。修改任一条后会重新核对。',
          'Keep both. Changes to either record trigger a new review.',
        ),
        async () => {
          await manage('ignore', { ref, peer })
          await refresh(tr('已忽略这对记录', 'Pair dismissed'))
        },
      ),
    )
  else button(actions, tr('返回详情', 'Back'), () => run(() => show(left)))
}
function properties(box, item) {
  add(box, 'h3', tr('重要性 ', 'Importance ') + item.score + ' / 100')
  const hint = {
    temporary: tr('临时表述', 'Temporary'),
    durable: tr('长期偏好或约束', 'Preference or rule'),
    normal: tr('普通内容', 'Neutral'),
  }[item.hint]
  add(
    box,
    'time',
    item.manualScore !== null
      ? tr('手动评分，清空后恢复自动评分。', 'Manual score. Clear to use automatic scoring.')
      : item.automatic
        ? tr(
            '智能评分已自动应用。可在「优化记录与用量」中撤销。',
            'Automatic score applied. Undo under Activity & usage.',
          )
        : item.accepted
          ? tr('已采纳智能建议分。可在智能设置中撤销。', 'Accepted score. Undo in Intelligence.')
          : tr('基础 45 · 时效 +', 'Base 45 · Recency +') +
            item.fresh +
            ' · ' +
            hint +
            ' ' +
            (item.signal > 0 ? '+' : '') +
            item.signal,
  )
  const form = add(box, 'form', '')
  form.className = 'editor'
  const fields = group(form, 'fields')
  const score = input(fields, tr('手动评分', 'Manual score'), 'number', item.manualScore, {
    min: 0,
    max: 100,
    placeholder: tr('自动', 'Auto'),
  })
  const expires = new Date(item.expiresAt)
  const local =
    item.expiresAt === null
      ? ''
      : new Date(expires - expires.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
  const when = input(fields, tr('到期时间（本地）', 'Expiry (local)'), 'datetime-local', local)
  const guard = input(
    form,
    tr('保护此条，跳过自动整理', 'Protect from automation'),
    'checkbox',
    item.protected,
  )
  const actions = group(form)
  add(actions, 'button', tr('保存属性', 'Save')).className = 'primary'
  button(actions, tr('归档', 'Archive'), () =>
    ask(
      tr('归档记忆', 'Archive memory'),
      item.id +
        tr(' 将从搜索和会话上下文中隐藏。', ' will be hidden from search and session context.'),
      async () => {
        await manage('archive', { ref: item.ref })
        await refresh(tr('已归档，可在归档页恢复。', 'Archived. Restore it from Archive.'))
      },
    ),
  ).disabled = item.protected
  const del = button(actions, tr('移入回收站', 'Move to trash'), () =>
    ask(
      tr('移入回收站', 'Move to trash'),
      item.protected
        ? item.id +
            tr(
              ' 已开启保护。确认仍要将其移入回收站吗？移入后将从搜索和会话上下文中移除，可随时在回收站恢复。',
              ' is protected. Move it to Trash anyway? It will leave search and session context and can be restored from Trash.',
            )
        : item.id +
            tr(
              ' 将移入回收站并从搜索和会话上下文中移除，可随时在回收站恢复。',
              ' will move to Trash and leave search and session context. You can restore it anytime.',
            ),
      async () => {
        await request('memory/delete', {
          scope: scope(),
          id: item.id,
          expectedVersion: item.ref.version,
        })
        lastIdentity = ''
        await refresh(item.id + tr(' 已移入回收站，可在回收站恢复。', ' moved to Trash.'))
      },
    ),
  )
  del.className = 'danger'
  form.onsubmit = (e) => {
    e.preventDefault()
    const changes = {
      score: score.value === '' ? null : score.valueAsNumber,
      protected: guard.checked,
      expiresAt:
        when.value === local ? item.expiresAt : when.value ? new Date(when.value).getTime() : null,
    }
    run(async () => {
      await manage('edit', { ref: item.ref, changes })
      await show(item)
      showNotice(
        tr(
          '属性已保存。到期归档需在整理策略中开启。',
          'Saved. Enable expiry in Rules to archive automatically.',
        ),
      )
    })
  }
}
function countedField(parent, labelText, tag, value, limit, attrs = {}) {
  const wrap = add(parent, 'label', '')
  const head = group(wrap, 'field-head')
  add(head, 'span', labelText)
  const counter = add(head, 'time', '')
  const field = add(wrap, tag, '')
  field.value = value ?? ''
  Object.assign(field, attrs)
  const sync = () => {
    const n = Array.from(field.value).length
    counter.textContent = n + ' / ' + limit
    counter.className = n > limit ? 'warn' : ''
  }
  field.addEventListener('input', sync)
  sync()
  return field
}

function openMemoryEditor({ mode, item = null }) {
  const isEdit = mode === 'edit' && item
  const box = el('details')
  box.replaceChildren()
  if (!isEdit) {
    for (const b of el('items').children) b.setAttribute('aria-current', 'false')
  }
  add(
    box,
    'small',
    isEdit
      ? scopeLabel(scopeKey()) + ' · ' + item.id
      : scopeLabel(scopeKey()),
  )
  add(box, 'h2', isEdit ? tr('编辑记忆内容', 'Edit memory') : tr('新建记忆', 'New memory'))
  const form = add(box, 'form', '')
  form.className = 'editor'
  const errBox = add(form, 'div', '')
  errBox.className = 'form-error'
  errBox.setAttribute('role', 'alert')

  const title = countedField(form, tr('标题', 'Title'), 'input', isEdit ? item.title : '', 80, {
    type: 'text',
    required: true,
    maxLength: 80,
    placeholder: tr('简短明确的记忆标题', 'Short clear title'),
  })
  const desc = countedField(
    form,
    tr('摘要描述（可选）', 'Description (optional)'),
    'input',
    isEdit ? item.description || '' : '',
    200,
    {
      type: 'text',
      maxLength: 200,
      placeholder: tr(
        '一句话概括，便于会话启动时快速识别',
        'One-line summary for session context',
      ),
    },
  )
  const body = countedField(form, tr('正文', 'Body'), 'textarea', isEdit ? item.body || '' : '', 8000, {
    rows: 9,
    maxLength: 8000,
    placeholder: tr('记录详细规则、背景或适用条件…', 'Detailed rule, context or conditions…'),
  })

  let customId = null
  if (!isEdit) {
    const extra = add(form, 'details', '')
    extra.className = 'optional-id'
    add(extra, 'summary', tr('自定义 ID（可选）', 'Custom ID (optional)'))
    customId = input(extra, tr('记忆 ID', 'Memory ID'), 'text', '', {
      maxLength: 128,
      placeholder: tr(
        '留空自动生成，仅支持字母、数字及 . _ : / -',
        'Auto-generated if blank; letters, digits and . _ : / -',
      ),
    })
  } else {
    add(
      form,
      'time',
      tr(
        '保存后自动记录新的修订版本，语义索引会在后台自动更新。',
        'Saves a new revision; the semantic index updates in the background.',
      ),
    )
  }

  const actions = group(form)
  const submitBtn = add(
    actions,
    'button',
    isEdit ? tr('保存修改', 'Save changes') : tr('创建记忆', 'Create memory'),
  )
  submitBtn.className = 'primary'
  const cancelBtn = button(actions, tr('取消', 'Cancel'), () => {
    if (isEdit) run(() => show(item))
    else run(() => list(offset))
  })

  const showFormError = (msg, retryFn = null) => {
    errBox.replaceChildren()
    if (!msg) return
    add(errBox, 'span', msg)
    if (retryFn) {
      const wrap = group(errBox)
      button(wrap, tr('刷新最新内容', 'Reload latest'), retryFn)
    }
    errBox.scrollIntoView({ block: 'nearest' })
  }

  form.onsubmit = async (e) => {
    e.preventDefault()
    showFormError('')
    const titleVal = title.value.trim()
    const descVal = desc.value
    const bodyVal = body.value
    const idVal = customId ? customId.value.trim() : ''
    if (!titleVal) {
      showFormError(tr('请填写标题。', 'Title is required.'))
      title.focus()
      return
    }
    if (Array.from(titleVal).length > 80) {
      showFormError(tr('标题最多 80 个字符。', 'Title must be at most 80 characters.'))
      title.focus()
      return
    }
    if (Array.from(descVal).length > 200) {
      showFormError(tr('摘要描述最多 200 个字符。', 'Description must be at most 200 characters.'))
      desc.focus()
      return
    }
    if (Array.from(bodyVal).length > 8000) {
      showFormError(tr('正文最多 8000 个字符。', 'Body must be at most 8000 characters.'))
      body.focus()
      return
    }
    if (idVal && !/^[A-Za-z0-9._:/-]{1,128}$/.test(idVal)) {
      showFormError(
        tr(
          '自定义 ID 仅支持 1–128 位英文字母、数字及 . _ : / -。',
          'Custom ID must be 1–128 characters using letters, digits and . _ : / -.',
        ),
      )
      customId.focus()
      return
    }

    current?.abort()
    const controller = (current = new AbortController())
    submitBtn.disabled = cancelBtn.disabled = true
    submitBtn.textContent = tr('保存中…', 'Saving…')
    clearError()
    try {
      const draft = { title: titleVal, description: descVal, body: bodyVal }
      const res = isEdit
        ? await request(
            'memory/update',
            { scope: scope(), id: item.id, expectedVersion: item.ref.version, draft },
            controller.signal,
          )
        : await request(
            'memory/create',
            { scope: scope(), ...(idVal ? { id: idVal } : {}), draft },
            controller.signal,
          )
      if (!res.ok || !res.entry) throw new Error('save_failed')
      if (!isEdit) {
        el('query').value = ''
        lastQuery = ''
      }
      lastIdentity = ''
      await run(async () => {
        await list(isEdit && el('query').value ? offset : 0, { selectId: res.entry.id })
        showNotice(
          isEdit
            ? tr('已保存修改：', 'Saved changes: ') + res.entry.id
            : tr('已创建记忆：', 'Created memory: ') + res.entry.id,
        )
      })
    } catch (err) {
      if (controller.signal.aborted) return
      const status = err.status || Number(err.message)
      if (status === 401) {
        resetView(true)
        showError(
          tr(
            '登录状态已失效或令牌无效，请重新连接。',
            'Session expired or invalid token. Please sign in again.',
          ),
        )
        return
      }
      if (status === 409 && err.reason === 'duplicate') {
        showFormError(
          tr(
            '该 ID 已存在于活跃记忆、归档或回收站中，请换一个 ID 或留空自动生成。',
            'This ID already exists in active memory, archive or trash. Choose another or leave blank.',
          ),
        )
        customId?.focus()
      } else if (status === 409) {
        showFormError(
          tr(
            '这条记忆在编辑期间已被其他操作修改，请先刷新核对最新内容再保存。',
            'This memory changed elsewhere. Reload the latest version before saving.',
          ),
          () => run(() => show(item)),
        )
      } else if (status === 404) {
        showFormError(
          tr(
            '该记忆已不存在或已被归档/删除，请刷新列表。',
            'This memory is no longer active. Refresh the list.',
          ),
          () => run(() => list(offset)),
        )
      } else if (status === 400) {
        showFormError(
          tr(
            '内容格式或长度不符合要求，请核对后重试。',
            'Invalid content format or length. Check your inputs and try again.',
          ),
        )
      } else if (status === 429) {
        showFormError(tr('请求过于频繁，请稍后再试。', 'Too many requests. Please try again shortly.'))
      } else {
        showFormError(
          tr('保存失败，请检查服务连接后重试。', 'Save failed. Check the server and try again.'),
        )
      }
    } finally {
      if (current === controller) {
        submitBtn.disabled = cancelBtn.disabled = false
        submitBtn.textContent = isEdit ? tr('保存修改', 'Save changes') : tr('创建记忆', 'Create memory')
      }
    }
  }
  title.focus()
}

async function show(entry, deleted) {
  const box = el('details')
  box.replaceChildren()
  add(box, 'p', tr('正在加载详情…', 'Loading details…'))
  box.setAttribute('aria-busy', 'true')
  const { id } = entry
  const active = view === 'active'
  let item, similarItems, revisions
  try {
    const revReq = request(
      'revisions?' + new URLSearchParams({ scopeKey: scopeKey(), id, limit: 100 }),
    )
    if (active) {
      const [infoRes, simRes, revRes] = await Promise.all([
        manage('info', { id }),
        request('memory/similar', { scope: scope(), id }),
        revReq,
      ])
      item = infoRes.item
      similarItems = simRes.items
      revisions = revRes.revisions
    } else {
      item = entry
      similarItems = []
      revisions = (await revReq).revisions
    }
  } catch (err) {
    box.replaceChildren()
    throw err
  } finally {
    box.removeAttribute('aria-busy')
  }
  box.replaceChildren()
  if (!active)
    add(
      box,
      'small',
      deleted
        ? deleted.cleaned
          ? tr('过期清理', 'Expired cleanup')
          : tr('回收站', 'Trash')
        : actionName(item.reason) + (item.mergedInto ? ' → ' + item.mergedInto : ''),
    )
  record(box, item, '', active ? () => openMemoryEditor({ mode: 'edit', item }) : null)
  if (!active) {
    const label = tr('恢复并保护', 'Restore and protect')
    const actions = group(box)
    button(
      actions,
      label,
      () =>
        ask(
          label,
          id +
            tr(
              ' 将恢复为活跃记忆，清除到期时间并开启保护。',
              ' will return to active memory with protection and no expiry.',
            ),
          async () => {
            if (deleted)
              await request('trash/restore', { scopeKey: scopeKey(), id, trashId: deleted.trashId })
            else await manage('restore', { ref: item.ref })
            await refresh(id + tr(' 已恢复并保护。', ' restored and protected.'))
          },
        ),
      true,
    )
    if (deleted) {
      const purgeBtn = button(actions, tr('永久删除', 'Purge permanently'), () =>
        ask(
          tr('永久删除记忆', 'Permanently delete memory'),
          id +
            tr(
              '「' + item.title + '」及其全部修订历史将被永久清除，此操作不可撤销。',
              ' "' + item.title + '" and all its revision history will be permanently deleted. This cannot be undone.',
            ),
          async () => {
            const res = await request('trash/purge', {
              scopeKey: scopeKey(),
              id,
              trashId: deleted.trashId,
            })
            if (!res.ok || !res.purged) throw new Error('purge_failed')
            lastIdentity = ''
            await refresh(id + tr(' 已永久删除。', ' permanently deleted.'))
          },
        ),
      )
      purgeBtn.className = 'danger'
    }
  } else {
    properties(box, item)
    if (item.members.length) {
      add(box, 'h3', tr('已合并的来源', 'Merged sources'))
      for (const m of item.members)
        add(box, 'time', [m.id, m.agent, m.session, date(m.at)].filter(Boolean).join(' · '))
    }
    add(box, 'h3', tr('相似项 · 点击核对', 'Similar items · compare'))
    if (!similarItems.length) add(box, 'time', tr('暂无相似项', 'No suggestions'))
    for (const match of similarItems) {
      const b = button(box, match.title + ' · ' + match.id, () =>
        run(() => compare(item.ref, match.ref)),
      )
      b.className = 'match'
      add(
        b,
        'time',
        [
          match.exact
            ? actionName('exact')
            : tr('文本重叠 ', 'Text overlap ') + match.overlap.toFixed(2),
          match.cosine == null ? '' : tr('余弦 ', 'Cosine ') + match.cosine.toFixed(2),
        ]
          .filter(Boolean)
          .join(' · '),
      )
    }
  }
  add(box, 'h3', tr('修订历史', 'Revisions'))
  for (const rev of revisions) {
    const row = add(box, 'details', '')
    add(
      row,
      'summary',
      'v' + rev.version + ' · ' + actionName(rev.change_type) + ' · ' + date(rev.changed_at),
    )
    add(row, 'pre', [rev.title, rev.description, rev.body].join('\n'))
  }
}

async function rules() {
  const { policy, events } = await manage('settings')
  el('settings').replaceChildren()
  const pane = add(el('settings'), 'article', '')
  add(pane, 'small', scopeLabel(scopeKey()))
  add(pane, 'h2', tr('整理策略', 'Organization rules'))
  add(
    pane,
    'p',
    tr(
      '只对当前范围生效。服务每 10 分钟检查一次，每轮最多处理 100 条，跳过受保护的记忆。',
      'Applies to this scope every 10 minutes, up to 100 actions per pass. Protected records are skipped.',
    ),
  )
  const form = add(pane, 'form', '')
  form.className = 'editor'
  const rank = input(
    form,
    tr('按重要性排列会话记忆，保护项优先', 'Rank session entries by importance, protected first'),
    'checkbox',
    policy.ranking,
  )
  const merge = input(
    form,
    tr('自动合并完全重复的记忆', 'Merge exact duplicates automatically'),
    'checkbox',
    policy.autoMerge,
  )
  add(
    form,
    'time',
    tr(
      '标题、描述和正文必须完全一致。保留已有合并来源的记录或最新一条，其他原文进入归档。跳过设有到期时间或手动评分的记录。',
      'Requires identical titles, descriptions and bodies. Keep a linked or the newest record and archive the others. Excludes explicit expiries and manual scores.',
    ),
  )
  const archive = input(
    form,
    tr('自动归档过期记忆', 'Archive expired records automatically'),
    'checkbox',
    policy.autoArchive,
  )
  const ttl = input(
    form,
    tr(
      '未指定到期时间时，距上次更新多少天归档（0 表示不限）',
      'Days since update if no explicit expiry (0 for no limit)',
    ),
    'number',
    policy.ttlDays,
    { min: 0, max: 3650, required: true },
  )
  const clean = input(
    form,
    tr('自动将过期归档移入回收站', 'Move expired archives to trash automatically'),
    'checkbox',
    policy.autoCleanup,
  )
  const days = input(
    form,
    tr('过期归档保留天数', 'Days to keep expired archives'),
    'number',
    policy.cleanupDays,
    { min: 1, max: 3650, required: true },
  )
  add(
    form,
    'time',
    tr(
      '只处理因过期归档的记录。移入回收站后仍可恢复，不会自动永久删除。',
      'Only archives marked expired qualify. They remain recoverable in trash and are never purged automatically.',
    ),
  )
  const actions = group(form)
  add(actions, 'button', tr('预览影响', 'Preview changes')).className = 'primary'
  const preview = group(pane, 'preview')
  let generation = 0
  const reset = () => {
    generation++
    ttl.disabled = !archive.checked
    days.disabled = !clean.checked
    preview.replaceChildren()
  }
  reset()
  form.oninput = reset
  form.onsubmit = (e) => {
    e.preventDefault()
    const draft = {
      ...policy,
      ranking: rank.checked,
      autoMerge: merge.checked,
      autoArchive: archive.checked,
      ttlDays: archive.checked ? ttl.valueAsNumber : policy.ttlDays,
      autoCleanup: clean.checked,
      cleanupDays: clean.checked ? days.valueAsNumber : policy.cleanupDays,
    }
    reset()
    const revision = generation
    run(async () => {
      const result = await manage('preview', { policy: draft })
      if (revision !== generation) return
      const summary = Object.entries(result.counts)
        .map(([k, n]) => actionName(k) + ' ' + n)
        .join(' · ')
      add(preview, 'h3', summary)
      add(
        preview,
        'p',
        tr(
          '仅展示下一轮。保存后策略持续生效，包括未来新增的记忆。',
          'Next batch only. Saved rules remain active and apply to future records.',
        ),
      )
      if (result.actions.length) {
        const rows = group(preview, 'scroll')
        for (const a of result.actions)
          add(
            rows,
            'div',
            actionName(a.action) +
              ' · ' +
              a.title +
              ' · ' +
              a.ref.id +
              (a.keep ? ' → ' + a.keep.id : ''),
          )
      }
      const actions = group(preview)
      const save = (applyNow) => {
        const title = applyNow
          ? tr('保存并立即执行', 'Save and run now')
          : tr('仅保存策略', 'Save rules')
        button(
          actions,
          title,
          () =>
            ask(
              title,
              summary +
                tr('。自动整理将在此范围持续生效。', ' · Rules will remain active in this scope.'),
              async () => {
                await manage('save', { policy: draft, proof: result.proof, applyNow })
                await refresh(
                  applyNow
                    ? tr('已执行 · ', 'Applied · ') + summary
                    : tr('策略已保存', 'Rules saved'),
                )
              },
            ),
          !applyNow,
        )
      }
      save(false)
      if (result.actions.length) save(true)
      preview.scrollIntoView({ block: 'nearest' })
    })
  }
  const history = add(el('settings'), 'section', '')
  add(history, 'h2', tr('近期整理记录', 'Recent activity'))
  if (!events.length) add(history, 'p', tr('还没有整理记录。', 'No activity yet.'))
  for (const e of events) {
    const row = group(history, 'event')
    add(row, 'time', date(e.at))
    add(row, 'div', [actionName(e.action), e.id, e.related].filter(Boolean).join(' · '))
  }
}

async function list(start, opts = {}) {
  offset = start
  const { selectId = null, compose = false } = opts
  const review = view === 'review',
    trash = view === 'trash',
    settings = view === 'settings' || view === 'ai'
  const queryText = el('query').value
  lastQuery = queryText
  const identity = [view, view === 'ai' ? aiTab : '', scopeKey(), start, queryText].join('|')
  const sameIdentity = lastIdentity === identity
  setBusy(true)
  if (!sameIdentity) {
    lastIdentity = ''
    for (const id of ['settings', 'items', 'details']) el(id).replaceChildren()
    el('count').textContent = '…'
  }
  el('records').hidden = settings
  el('settings').hidden = !settings
  el('create-memory').hidden = view === 'ai'
  el('organize').setAttribute('aria-pressed', String(view === 'settings'))
  el('ai').setAttribute('aria-pressed', String(view === 'ai'))
  el('library').classList.toggle('intelligence', view === 'ai')
  el('ai').textContent =
    view === 'ai' ? tr('返回记忆库', 'Back to library') : tr('智能设置', 'Intelligence')
  document.querySelector('.heading h1').textContent =
    view === 'ai' ? tr('智能设置', 'Intelligence') : tr('记忆库', 'Memory library')
  for (const node of el('views').children)
    node.setAttribute('aria-current', String(node.dataset.view === view))
  el('prev').disabled = el('next').disabled = true
  el('query').hidden = trash || settings
  el('query').placeholder = review
    ? tr('搜索标题、ID 或冲突点', 'Title, ID or subject')
    : tr('搜索标题、正文或 ID', 'Search title, body or ID')
  el('go').textContent = trash || settings ? tr('刷新', 'Refresh') : tr('搜索', 'Search')
  el('scope').hidden = view === 'ai'
  const [status, { scopes }] = await Promise.all([request('status'), request('scopes')])
  const count = Object.values(status.counts).reduce((sum, n) => sum + n, 0)
  el('status').textContent =
    'v' +
    status.version +
    ' · ' +
    tr('全库活跃 ', 'Active ') +
    count +
    tr(' · 回收站 ', ' · Trash ') +
    status.trashCount +
    (status.embeddingEnabled
      ? ' · ' +
        (status.cloudMode
          ? tr('云端智能（已索引 ', 'Cloud (') +
            status.embeddedCount +
            ' / ' +
            count +
            tr('）', ' indexed)')
          : status.cloudPending
            ? status.embeddingState === 'needs_consent'
              ? tr('云端待重新确认', 'Cloud needs approval')
              : tr('云端配置异常', 'Cloud unavailable')
            : status.localSemantic && status.embeddingMode === 'builtin'
              ? tr('基础模式 · ', 'Basic · ') + localLabel(status.localSemantic)
              : status.embeddingMode + ' / ' + status.embeddingState)
      : tr(' · 基础模式', ' · Basic')) +
    (status.autoPurge ? tr(' · 普通回收站已开启定期清除', ' · Ordinary trash retention on') : '')
  const allScopes = Array.from(new Set(['global', ...scopes]))
  if (!allScopes.includes(currentScope)) currentScope = 'global'
  el('scope').replaceChildren()
  for (const key of allScopes) {
    el('scope').add(new Option(scopeLabel(key), key, false, key === currentScope))
  }
  enterAuthenticatedUi()
  writeHash()
  const finalIdentity = [view, view === 'ai' ? aiTab : '', scopeKey(), start, queryText].join('|')
  if (view === 'ai') {
    poller?.abort()
    poller = new AbortController()
    const pollSignal = poller.signal
    const target = scope()
    await dashboard({
      root: el('settings'),
      tab: aiTab,
      openConnection,
      scopes: allScopes,
      scopeLabel,
      selectScope: (next) => {
        currentScope = next
        el('scope').value = next
        writeHash()
        run(() => list(0))
      },
      selectTab: (next, role = '') => {
        aiTab = next
        openConnection = role
        writeHash()
        run(() => list(0))
      },
      key: scopeKey(),
      tr,
      add,
      group,
      button,
      input,
      run,
      refresh,
      ask,
      date,
      call: (action, data = {}) => request('ai/' + action, { scope: target, ...data }),
      poll: (action, data = {}) => request('ai/' + action, { scope: target, ...data }, pollSignal),
      pollSignal,
      ignore: (ref, peer) => request('manage/ignore', { scope: target, ref, peer }),
    })
    lastIdentity = finalIdentity
    return
  }
  poller?.abort()
  poller = null
  if (settings) {
    await rules()
    lastIdentity = finalIdentity
    return
  }
  const params = { query: queryText, offset, limit }
  const page = trash
    ? await request('trash?' + new URLSearchParams({ scopeKey: scopeKey(), offset, limit }))
    : view === 'active'
      ? await request('memory/list', { scope: scope(), ...params })
      : await manage(view, params)
  if (offset && !page.items.length) return list(0)
  el('items').replaceChildren()
  el('details').replaceChildren()
  el('prev').disabled = !offset
  el('next').disabled = !page.hasMore
  el('count').textContent = page.items.length
    ? offset + 1 + '–' + (offset + page.items.length) + ' / ' + page.total
    : '0 / ' + page.total
  if (page.mode && params.query) {
    el('notice').textContent =
      page.mode === 'semantic'
        ? [
            page.local
              ? tr('关键词与本地语义联合检索', 'Hybrid search · local semantic')
              : tr('关键词与语义联合检索', 'Hybrid search'),
            page.local && page.fallback && explain(tr, page.fallback),
            page.reranked && tr('已重排', 'Reranked'),
            page.rerankIssue &&
              tr('已跳过重排 · ', 'Rerank skipped · ') + explain(tr, page.rerankIssue),
          ]
            .filter(Boolean)
            .join(' · ')
        : [tr('关键词检索', 'Keyword search'), page.fallback && explain(tr, page.fallback)]
            .filter(Boolean)
            .join(' · ')
  }
  const select = (idx) => {
    Array.from(el('items').children).forEach((b, i) =>
      b.setAttribute('aria-current', String(idx === i)),
    )
    const item = page.items[idx]
    return review
      ? compare(item.left.ref, item.right.ref)
      : show(item.entry ?? item, trash ? item : null)
  }
  page.items.forEach((item, i) => {
    const entry = item.entry ?? item
    const b = button(
      el('items'),
      review ? actionName(item.kind) + ' · ' + item.left.title : entry.title,
      () => run(() => select(i)),
    )
    add(
      b,
      'time',
      review
        ? item.left.id +
            ' / ' +
            item.right.id +
            (item.evidence?.cosine == null
              ? ''
              : tr(' · 语义 ', ' · Semantic ') + item.evidence.cosine.toFixed(2))
        : [
            entry.reason ? actionName(entry.reason) : '',
            entry.id,
            date(item.deletedAt ?? entry.archivedAt ?? entry.updatedAt),
          ]
            .filter(Boolean)
            .join(' · '),
    )
  })
  lastIdentity = finalIdentity
  if (compose && view === 'active') {
    openMemoryEditor({ mode: 'create' })
  } else if (page.items.length) {
    const targetIdx =
      selectId && !review
        ? page.items.findIndex((it) => (it.entry ?? it).id === selectId)
        : -1
    await select(targetIdx >= 0 ? targetIdx : 0)
  } else {
    add(
      el('details'),
      'p',
      review
        ? tr('当前没有待核对的重复项或冲突。', 'No duplicates or conflicts to review.')
        : tr('当前范围内没有匹配的记录。', 'No matching records in this scope.'),
    )
    if (view === 'active' && !queryText) {
      button(
        group(el('details')),
        tr('在此范围新建记忆', 'Create memory here'),
        () => openMemoryEditor({ mode: 'create' }),
        true,
      )
    }
  }
}
function switchView(next) {
  aiTab = 'features'
  openConnection = ''
  view = next
  el('query').value = ''
  writeHash()
  run(() => list(0))
}
el('origin').textContent = location.origin
function language() {
  document.documentElement.lang = tr('zh', 'en')
  for (const [node, label] of zh) node.textContent = tr(label, node.dataset.en)
  el('lang').textContent = tr('English', '中文')
  const shown = el('token').type === 'text'
  el('toggle-token').textContent = shown ? tr('隐藏', 'Hide') : tr('显示', 'Show')
}
language()
el('lang').onclick = () => {
  english = !english
  try {
    localStorage.setItem('khm_lang', english ? 'en' : 'zh')
  } catch {}
  language()
  if (authenticated) run(() => list(offset))
}
el('toggle-token').onclick = () => {
  const show = el('token').type === 'password'
  el('token').type = show ? 'text' : 'password'
  el('toggle-token').textContent = show ? tr('隐藏', 'Hide') : tr('显示', 'Show')
}
el('lock').onclick = logout
el('unlock').onsubmit = async (e) => {
  e.preventDefault()
  const rawToken = el('token').value.trim()
  if (!rawToken) return
  const btn = el('connect')
  btn.disabled = true
  btn.textContent = tr('连接中…', 'Connecting…')
  clearError()
  try {
    const res = await authRequest('session/login', {
      token: rawToken,
      remember: el('remember').checked,
    })
    el('token').value = ''
    el('token').type = 'password'
    el('toggle-token').textContent = tr('显示', 'Show')
    requiresAuth = res.requiresAuth !== false
    readHash()
    enterAuthenticatedUi()
    await run(() => list(0))
  } catch (err) {
    const status = err.status || Number(err.message)
    showError(
      status === 401
        ? tr('令牌无效，请核对后重试。', 'Invalid token. Check and try again.')
        : status === 429
          ? tr('登录尝试过多，请稍后再试。', 'Too many failed attempts. Try again later.')
          : tr('连接失败，请检查服务是否正常。', 'Connection failed. Check the server.'),
    )
    el('token').focus()
  } finally {
    btn.disabled = false
    btn.textContent = tr('连接服务', 'Connect')
  }
}
el('filters').onsubmit = (e) => {
  e.preventDefault()
  run(() => list(0))
}
const handleSearchClear = () => {
  if (!el('query').value && lastQuery) {
    lastQuery = ''
    run(() => list(0))
  }
}
el('query').onsearch = handleSearchClear
el('query').oninput = handleSearchClear
el('scope').onchange = () => {
  currentScope = el('scope').value
  el('query').value = ''
  lastQuery = ''
  writeHash()
  run(() => list(0))
}
el('create-memory').onclick = () => {
  if (view === 'active') {
    openMemoryEditor({ mode: 'create' })
    return
  }
  aiTab = 'features'
  openConnection = ''
  view = 'active'
  el('query').value = ''
  lastQuery = ''
  writeHash()
  run(() => list(0, { compose: true }))
}
el('ai').onclick = () => switchView(view === 'ai' ? 'active' : 'ai')
el('organize').onclick = () => switchView(view === 'settings' ? 'active' : 'settings')
for (const b of el('views').children) b.onclick = () => switchView(b.dataset.view)
el('next').onclick = () => run(() => list(offset + limit))
el('prev').onclick = () => run(() => list(Math.max(0, offset - limit)))
window.addEventListener('hashchange', () => {
  if (!authenticated) return
  readHash()
  run(() => list(0))
})

async function boot() {
  readHash()
  clearError()
  const slow = setTimeout(() => {
    if (!authenticated && el('login').hidden) el('boot').hidden = false
  }, 150)
  try {
    const session = await authRequest('session')
    clearTimeout(slow)
    el('boot').hidden = true
    requiresAuth = Boolean(session.requiresAuth)
    if (session.authenticated) {
      enterAuthenticatedUi()
      await run(() => list(0))
    } else {
      resetView(true)
    }
  } catch {
    clearTimeout(slow)
    resetView(true)
    showError(
      tr(
        '无法连接服务，请确认服务状态后重试。',
        'Cannot reach server. Check service status and retry.',
      ),
      [{ label: tr('重试', 'Retry'), fn: boot }],
    )
  }
}
boot()
