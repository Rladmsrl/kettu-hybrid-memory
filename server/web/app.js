import { dashboard, explain } from './intelligence.js'
const el = (id) => document.getElementById(id)
const zh = new Map(Array.from(document.querySelectorAll('[data-en]'), (n) => [n, n.textContent]))
let english = false
const tr = (cn, en) => (english ? en : cn)
let token = ''
let offset = 0
let current
const limit = 12
const date = (ms) => new Date(ms).toLocaleString()
const scopeKey = () => el('scope').value
let view = 'active'
let aiTab = 'features'
let openConnection = ''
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
  view = 'active'
  aiTab = 'features'
  openConnection = ''
  el('confirm').close()
  el('accept').onclick = null
  el('library').hidden = el('lock').hidden = true
  el('login').hidden = false
}

async function request(route, data) {
  const signal = current.signal
  const res = await fetch('v1/' + route, {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    method: data ? 'POST' : 'GET',
    redirect: 'error',
    cache: 'no-store',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify(data),
  })
  if (!res.ok) {
    const error = new Error(String(res.status))
    if (route === 'ai/connection') error.reason = (await res.json()).code
    throw error
  }
  const result = await res.json()
  signal.throwIfAborted()
  return result
}

async function run(task) {
  current?.abort()
  const controller = (current = new AbortController())
  el('error').textContent = ''
  el('notice').textContent = ''
  try {
    await task()
  } catch (err) {
    if (controller.signal.aborted) return
    const auth = err.message === '401'
    if (auth || el('library').hidden) lock()
    el('error').textContent = auth
      ? tr('令牌无效，请重新连接。', 'Invalid token. Reconnect.')
      : err.message === '409'
        ? tr(
            '记录或策略已变化，或条目受保护。请刷新后重新核对。',
            'Record or policy changed, or protected. Refresh and review again.',
          )
        : err.reason
          ? explain(tr, err.reason)
          : tr('请求失败，请检查服务并刷新列表。', 'Request failed. Check the server and refresh.')
    el('error').scrollIntoView({ block: 'nearest' })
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
    (global ? tr('全站', 'Server-wide') : el('scope').selectedOptions[0].text) + ' · ' + message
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
async function refresh(message) {
  await list(offset)
  el('notice').textContent = message
}
function record(parent, item, prefix = '') {
  add(parent, 'h2', prefix + item.title)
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
  const { kind, left, right, evidence, dismissed, canMerge, canReverse } = await manage('compare', {
    ref,
    peer,
  })
  add(box, 'small', actionName(kind))
  if (evidence) {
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
      el('notice').textContent = tr(
        '属性已保存。到期归档需在整理策略中开启。',
        'Saved. Enable expiry in Rules to archive automatically.',
      )
    })
  }
}
async function show(entry, deleted) {
  const box = el('details')
  box.replaceChildren()
  const { id } = entry
  const active = view === 'active'
  const item = active ? (await manage('info', { id })).item : entry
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
  record(box, item)
  if (!active) {
    const label = tr('恢复并保护', 'Restore and protect')
    button(
      group(box),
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
  } else {
    properties(box, item)
    if (item.members.length) {
      add(box, 'h3', tr('已合并的来源', 'Merged sources'))
      for (const m of item.members)
        add(box, 'time', [m.id, m.agent, m.session, date(m.at)].filter(Boolean).join(' · '))
    }
    const { items } = await request('memory/similar', { scope: scope(), id })
    add(box, 'h3', tr('相似项 · 点击核对', 'Similar items · compare'))
    if (!items.length) add(box, 'time', tr('暂无相似项', 'No suggestions'))
    for (const match of items) {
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
  const { revisions } = await request(
    'revisions?' + new URLSearchParams({ scopeKey: scopeKey(), id, limit: 100 }),
  )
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
  const pane = add(el('settings'), 'article', '')
  add(pane, 'small', scopeKey())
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

async function list(start) {
  offset = start
  const review = view === 'review',
    trash = view === 'trash',
    settings = view === 'settings' || view === 'ai'
  for (const id of ['settings', 'items', 'details']) el(id).replaceChildren()
  el('records').hidden = settings
  el('settings').hidden = !settings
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
  el('count').textContent = '…'
  el('query').hidden = trash || settings
  el('query').placeholder = review
    ? tr('搜索标题、ID 或冲突点', 'Title, ID or subject')
    : tr('搜索标题、正文或 ID', 'Search title, body or ID')
  el('go').textContent = trash || settings ? tr('刷新', 'Refresh') : tr('搜索', 'Search')
  const old = scopeKey()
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
        (status.smartScopeCount
          ? tr('语义检索已启用的范围数 ', 'Scopes using vectors ') + status.smartScopeCount
          : status.embeddingMode + ' / ' + status.embeddingState)
      : ' · FTS5') +
    (status.autoPurge ? tr(' · 普通回收站已开启定期清除', ' · Ordinary trash retention on') : '')
  el('scope').replaceChildren()
  for (const key of new Set(['global', ...scopes, ...(old ? [old] : [])])) {
    const name =
      key === 'global'
        ? tr('全局', 'Global')
        : key.startsWith('project:')
          ? tr('项目 · ', 'Project · ') + key.slice(8)
          : tr('机器人 · ', 'Bot · ') + key.slice(4)
    el('scope').add(new Option(name, key, false, key === old))
  }
  el('library').hidden = el('lock').hidden = false
  el('login').hidden = true
  if (view === 'ai') {
    const target = scope()
    return dashboard({
      root: el('settings'),
      tab: aiTab,
      openConnection,
      selectTab: (next, role = '') => {
        aiTab = next
        openConnection = role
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
      ignore: (ref, peer) => request('manage/ignore', { scope: target, ref, peer }),
    })
  }
  if (settings) return rules()
  const params = { query: el('query').value, offset, limit }
  const page = trash
    ? await request('trash?' + new URLSearchParams({ scopeKey: scopeKey(), offset, limit }))
    : view === 'active'
      ? await request('memory/list', { scope: scope(), ...params })
      : await manage(view, params)
  if (offset && !page.items.length) return list(0)
  el('prev').disabled = !offset
  el('next').disabled = !page.hasMore
  el('count').textContent = page.items.length
    ? offset + 1 + '–' + (offset + page.items.length) + ' / ' + page.total
    : '0 / ' + page.total
  if (page.mode && params.query) {
    el('notice').textContent =
      page.mode === 'semantic'
        ? [
            tr('关键词与语义联合检索', 'Hybrid search'),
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
        ? item.left.id + ' / ' + item.right.id
        : [
            entry.reason ? actionName(entry.reason) : '',
            entry.id,
            date(item.deletedAt ?? entry.archivedAt ?? entry.updatedAt),
          ]
            .filter(Boolean)
            .join(' · '),
    )
  })
  if (page.items.length) await select(0)
  else
    add(
      el('details'),
      'p',
      review
        ? tr('当前没有待核对的重复项或冲突。', 'No duplicates or conflicts to review.')
        : tr('当前范围内没有匹配的记录。', 'No matching records in this scope.'),
    )
}
function switchView(next) {
  aiTab = 'features'
  openConnection = ''
  view = next
  el('query').value = ''
  run(() => list(0))
}
el('origin').textContent = location.origin
function language() {
  document.documentElement.lang = tr('zh', 'en')
  for (const [node, label] of zh) node.textContent = tr(label, node.dataset.en)
  el('lang').textContent = tr('English', '中文')
}
language()
el('lang').onclick = () => {
  english = !english
  language()
  if (token) run(() => list(offset))
}
el('lock').onclick = lock
window.addEventListener('pagehide', lock)
el('unlock').onsubmit = (e) => {
  e.preventDefault()
  token = el('token').value.trim()
  el('token').value = ''
  run(() => list(0))
}
el('filters').onsubmit = (e) => {
  e.preventDefault()
  run(() => list(0))
}
el('scope').onchange = () => switchView(view)
el('ai').onclick = () => switchView(view === 'ai' ? 'active' : 'ai')
el('organize').onclick = () => switchView(view === 'settings' ? 'active' : 'settings')
for (const b of el('views').children) b.onclick = () => switchView(b.dataset.view)
el('next').onclick = () => run(() => list(offset + limit))
el('prev').onclick = () => run(() => list(Math.max(0, offset - limit)))
