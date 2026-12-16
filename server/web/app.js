const el = id => document.getElementById(id)
const zh = new Map(Array.from(document.querySelectorAll('[data-en]'), n => [n, n.textContent]))
let english = false
const tr = (cn, en) => english ? en : cn
let token = ''
let offset = 0
let current
const limit = 12
const date = ms => new Date(ms).toLocaleString()
const scopeKey = () => el('scope').value
const trash = () => el('view').value === 'trash'
const scope = () => {
  const key = scopeKey()
  if (key === 'global') return { layer: 'global' }
  if (key.startsWith('project:')) return { layer: 'project', projectKey: key.slice(8) }
  return { layer: 'bot', botId: key.slice(4) }
}
function add(parent, tag, text) {
  const node = document.createElement(tag)
  node.textContent = text
  parent.append(node)
  return node
}

function lock() {
  current?.abort()
  token = ''
  offset = 0
  for (const key of ['status','items','details','scope','error','count']) el(key).replaceChildren()
  el('query').value = el('token').value = ''
  el('view').value = 'active'
  el('library').hidden = el('lock').hidden = true
  el('login').hidden = false
}

async function request(route, data) {
  const signal = current.signal
  const res = await fetch('v1/' + route, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    method: data ? 'POST' : 'GET', redirect: 'error', cache: 'no-store',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(data),
  })
  if (!res.ok) throw new Error(String(res.status))
  const result = await res.json()
  signal.throwIfAborted()
  return result
}

async function run(task) {
  current?.abort()
  const controller = current = new AbortController()
  el('error').textContent = ''
  try {
    await task()
  } catch (err) {
    if (controller.signal.aborted) return
    const auth = err.message === '401'
    if (auth || el('library').hidden) lock()
    el('error').textContent = auth ? tr('令牌无效，请重新连接。', 'Invalid token. Reconnect.')
      : tr('请求失败，请检查服务并刷新列表。', 'Request failed. Check the server and refresh.')
  }
}

async function show(entry, deleted) {
  const box = el('details')
  box.replaceChildren()
  add(box, 'h2', entry.title)
  add(box, 'time', entry.id + ' · ' + date(entry.updatedAt))
  add(box, 'p', entry.description)
  add(box, 'pre', entry.body)
  const id = entry.id
  if (deleted) {
    add(box, 'button', tr('恢复记忆', 'Restore memory')).onclick = () => {
      if (confirm(tr('确认恢复到 ', 'Restore to ') + scopeKey() + ' · ' + id + '?')) {
        run(async () => {
          await request('trash/restore', { scopeKey: scopeKey(), id, trashId: deleted.trashId })
          await list(0)
        })
      }
    }
  } else {
    const { items } = await request('memory/similar', { scope: scope(), id })
    add(box, 'h3', tr('相似项 · 仅供核对', 'Similar items · review only'))
    if (!items.length) add(box, 'p', tr('暂无相似项', 'No suggestions'))
    for (const item of items) {
      const score = [item.exact ? tr('内容一致', 'Identical') :
        tr('文本重叠 ', 'Text overlap ') + item.overlap.toFixed(2)]
      if (item.cosine != null) score.push(tr('余弦 ', 'Cosine ') + item.cosine.toFixed(2))
      const button = add(box, 'button', item.title + ' · ' + item.id)
      add(button, 'time', score.join(' · '))
      button.onclick = () => run(async () => {
        const result = await request('memory/get', { scope: scope(), id: item.id })
        if (!result.entry) throw new Error('stale')
        highlight(item.id)
        await show(result.entry)
      })
    }
  }
  const { revisions } = await request('revisions?' + new URLSearchParams({ scopeKey: scopeKey(), id, limit: 100 }))
  add(box, 'h3', tr('修订历史', 'Revisions'))
  for (const rev of revisions) {
    const row = add(box, 'details', '')
    add(row, 'summary', 'v' + rev.version + ' · ' + rev.change_type + ' · ' + date(rev.changed_at))
    add(row, 'pre', [rev.title, rev.description, rev.body].join('\n'))
  }
}
function highlight(id) {
  for (const button of el('items').children)
    button.setAttribute('aria-current', String(button.dataset.id === id))
}
async function list(start) {
  offset = start
  el('items').replaceChildren()
  el('details').replaceChildren()
  el('prev').disabled = el('next').disabled = true
  el('count').textContent = '…'
  el('query').hidden = trash()
  el('go').textContent = trash() ? tr('刷新', 'Refresh') : tr('搜索', 'Search')
  const status = await request('status')
  el('status').textContent = 'v' + status.version + ' · ' + status.summary +
    ' · ' + status.embeddingMode + ' / ' + status.embeddingState +
    (status.autoPurge ? tr(' · 已开启过期清理', ' · Retention enabled') : '')
  const old = scopeKey()
  const { scopes } = await request('scopes')
  el('scope').replaceChildren()
  for (const key of new Set(['global', ...scopes, ...(old ? [old] : [])]))
    el('scope').add(new Option(key, key, false, key === old))
  const page = trash() ? await request('trash?' + new URLSearchParams({ scopeKey: scopeKey(), offset, limit }))
    : await request('memory/list', { scope: scope(), query: el('query').value, offset, limit })
  el('library').hidden = el('lock').hidden = false
  el('login').hidden = true
  el('prev').disabled = !offset
  el('next').disabled = !page.hasMore
  el('count').textContent = page.items.length ? (offset + 1) + '–' + (offset + page.items.length) + ' / ' + page.total : '0 / ' + page.total
  for (const item of page.items) {
    const entry = item.entry ?? item
    const button = add(el('items'), 'button', entry.title)
    button.dataset.id = entry.id
    add(button, 'time', date(item.deletedAt ?? entry.updatedAt))
    button.onclick = () => run(() => {
      highlight(entry.id)
      return show(entry, item.entry ? item : null)
    })
  }
  if (!page.items.length) add(el('details'), 'p', tr('当前范围内没有记录。', 'No records in this scope.'))
  else {
    const first = page.items[0]
    highlight((first.entry ?? first).id)
    await show(first.entry ?? first, first.entry ? first : null)
  }
}

el('origin').textContent = location.origin
function language() {
  document.documentElement.lang = tr('zh', 'en')
  for (const [node, label] of zh) node.textContent = tr(label, node.dataset.en)
  el('lang').textContent = tr('English', '中文')
  el('query').placeholder = tr('搜索标题、正文或 ID', 'Search title, body or ID')
}
language()
el('lang').onclick = () => {
  english = !english
  language()
  if (token) run(() => list(offset))
}
el('lock').onclick = lock
window.addEventListener('pagehide', lock)
el('unlock').onsubmit = e => {
  e.preventDefault()
  token = el('token').value.trim()
  el('token').value = ''
  run(() => list(0))
}
el('filters').onsubmit = e => { e.preventDefault(); run(() => list(0)) }
el('scope').onchange = el('view').onchange = () => {
  el('query').value = ''
  run(() => list(0))
}
el('next').onclick = () => run(() => list(offset + limit))
el('prev').onclick = () => run(() => list(Math.max(0, offset - limit)))
