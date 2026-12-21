import { usagePreview } from './usage.js'

// Keep connection settings, feature switches and the consent dialog consistent.
export function featureGuide(tr, selected) {
  const both = !selected || (selected.includes('chat') && selected.includes('decision'))
  return {
    embedding: {
      purpose: tr(
        '建立向量索引，搜索时也能找到措辞不同的记忆。',
        'Index memories and find matches beyond exact keywords.',
      ),
      data: tr(
        '索引时发送标题、描述和完整正文。搜索时单独发送搜索词，最多 200 字符。',
        'Indexing sends the title, description and full body. A search sends the query separately, up to 200 characters.',
      ),
      usage: tr(
        '每条获准的新增或修改最多 1 次，每次搜索请求最多 1 次。已缓存的同版本向量可复用。',
        'Up to one call per eligible write and one per search request. Cached vectors for the same version can be reused.',
      ),
      api: tr(
        '兼容 Embeddings 的接口，自动补全 /embeddings。',
        'Embeddings API with automatic /embeddings suffix.',
      ),
    },
    rerank: {
      purpose: tr(
        '在语义检索后调整首屏结果的顺序。',
        'Reorder the first page after semantic search.',
      ),
      data: tr(
        '搜索词（最多 200 字符）和 3–8 条候选记忆。每条从标题、描述和正文中截取前 480 字符。',
        'The query (up to 200 characters) and 3–8 candidates, each limited to the first 480 characters of its title, description and body combined.',
      ),
      usage: tr(
        '每次搜索最多 1 次。写入、补建、候选不足或剩余时间不足时跳过。',
        'Up to one call per search. No calls for writes, backfill, insufficient candidates or insufficient time.',
      ),
      api: tr(
        '使用 /reranks 接口。百炼工作空间根地址自动补全 /compatible-api/v1/reranks。',
        'Use /reranks. Bailian workspace origins expand to /compatible-api/v1/reranks.',
      ),
    },
    decision: {
      purpose: tr(
        '给记忆评分，折叠重复项，判断新旧规则并提示冲突。',
        'Score memories, fold duplicates, identify replacements and flag conflicts.',
      ),
      data:
        tr(
          '当前记忆及最多 3 条候选的更新时间和文本（标题、描述、正文合计每条前 1,800 字符）。',
          'Timestamps and text for the current memory and up to 3 peers. Each includes the first 1,800 characters of the title, description and body combined.',
        ) +
        (both
          ? tr(
              '同时启用 Chat 时，复核会另发来源、草稿和引文。',
              ' With Chat enabled, verification also sends sources, the draft and quotes.',
            )
          : ''),
      usage:
        tr('每条获准的新增或修改 1 次。', 'One call per eligible write.') +
        (both
          ? tr(
              '同时启用 Chat 时，每份获准且通过本地校验的摘要另复核 1 次。',
              ' With Chat, add one check per locally validated draft.',
            )
          : ''),
      api: tr(
        '需支持 System One 的分类、评分和是非判断。自动补全 /systemone。',
        'Requires System One choice, score and yes/no questions at /systemone.',
      ),
    },
    chat: {
      purpose: tr(
        '为后续会话自动提炼摘要，也可手动组合两条记忆。',
        'Summarize for future sessions or combine two memories manually.',
      ),
      data:
        tr(
          '1–2 条记忆的标题、描述和正文。单条合计超过 1,800 字符时跳过。',
          'Titles, descriptions and bodies of 1–2 sources. Entries over 1,800 characters each are skipped.',
        ) +
        (both
          ? tr(
              '若启用 Decision，复核时会把来源和草稿交给它。',
              ' When enabled, Decision receives the sources and draft for verification.',
            )
          : ''),
      usage: tr(
        '每份摘要 1 次，单次请求输出上限 1,600 Token。',
        'One call per summary with a 1,600-token output limit.',
      ),
      api: tr(
        '需支持 Chat Completions 的 JSON 输出，自动补全 /chat/completions。',
        'Requires Chat Completions with JSON output at /chat/completions.',
      ),
    },
  }
}

const icons = {
  embedding: 'M16 16l5 5 M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0 M7 11h2l1.5-3 1.5 5 1-2h1',
  rerank: 'M7 20V4m-4 4 4-4 4 4 M14 6h7 M14 12h5 M14 18h3',
  decision: 'M4 4h6v6H4z M14 14h6v6h-6z M14 4h3v6 M10 20H7v-6 M14 7l3 3 3-3 M4 17l3-3 3 3',
  chat: 'M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8 M8 9h3 M8 13h8 M8 17h6 M18 2v6 M15 5h6',
  basic: 'M3 6l9-4 9 4-9 4z M3 12l9 4 9-4 M3 18l9 4 9-4',
  cloud: 'M6 18a5 5 0 1 1 .5-10A7 7 0 0 1 20 10a4 4 0 0 1-1 8z M10 13l2 2 4-5',
}
function icon(parent, name) {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(ns, 'path')
  path.setAttribute('d', icons[name])
  svg.append(path)
  parent.prepend(svg)
}

export function controls(ctx, data, action, explain) {
  const { root, key, tr, add, group, button, input, run, ask, call, refresh, tab, selectTab } = ctx
  const { models, policy, legacy, counts } = data
  const { selected, enabled, paused } = policy
  const order = ['embedding', 'rerank', 'decision', 'chat']
  const model = Object.fromEntries(models.map((m) => [m.role, m]))
  const names = {
    embedding: tr('语义检索', 'Semantic search'),
    rerank: tr('结果重排', 'Reranking'),
    decision: tr('自动整理与评分', 'Auto ranking & relations'),
    chat: tr('自动摘要', 'Auto summaries'),
  }
  const labels = { embedding: 'Embedding', rerank: 'Rerank', decision: 'Decision', chat: 'Chat' }
  const guides = featureGuide(tr)
  const privacyText = tr(
    '作用于全部范围（全局、所有项目与机器人）的活跃记忆，跳过受保护、归档、已删除和识别出的敏感内容。搜索词也可能含隐私，过滤可能漏检。不会自动读取整段对话。',
    'Applies to active memories across all scopes (global, projects and bots). Protected, archived, deleted and detected sensitive content are skipped. Queries can contain private data and filtering can miss it. No automatic access to entire conversations.',
  )
  const rateNote = tr(
    '次数按首轮计算，失败重试可能增加用量。',
    'Counts are for the first attempt. Retries may add calls.',
  )
  const skippedLabel = (c) => {
    const prot = c?.protected || 0
    const sens = c?.sensitive || 0
    const total = c?.skipped ?? prot + sens
    if (!total) return ''
    const parts = []
    if (sens) parts.push(tr('敏感过滤 ', 'sensitive ') + sens)
    if (prot) parts.push(tr('受保护 ', 'protected ') + prot)
    return (
      tr('已跳过 ', 'Skipped ') +
      total +
      tr(' 条', '') +
      (parts.length ? tr('（', ' (') + parts.join(' / ') + tr('）', ')') : '')
    )
  }
  const guidance = (parent, guide) => {
    const dl = add(parent, 'dl', '')
    dl.className = 'ai-guide'
    for (const [name, value] of [
      [tr('用途', 'Purpose'), guide.purpose],
      [tr('发送数据', 'Data sent'), guide.data],
      [tr('预计调用', 'Calls'), guide.usage],
    ]) {
      add(dl, 'dt', name)
      add(dl, 'dd', value)
    }
  }
  const panel = group(root, 'ai-dashboard')
  const nav = group(panel, 'ai-nav')
  for (const [id, title] of [
    ['features', tr('功能开关', 'Features')],
    ['connections', tr('模型连接', 'Connections')],
    ['usage', tr('优化记录与用量', 'Activity & usage')],
  ]) {
    const b = button(nav, title, () => selectTab(id))
    b.setAttribute('aria-current', String(tab === id))
  }
  const badge = (parent, txt, variant = false) => {
    const node = add(parent, 'span', txt)
    node.className = variant === 'warn' ? 'ai-tag warn' : variant ? 'ai-tag active' : 'ai-tag'
    return node
  }
  if (data.configLocked)
    add(
      panel,
      'div',
      tr(
        '无法读取已保存的连接，已停止云端调用。请检查服务令牌和连接文件。',
        'Cannot read connections. Cloud calls stopped. Check the server token and connection file.',
      ),
    ).className = 'signal'
  if (legacy)
    add(
      panel,
      'div',
      tr(
        '正在使用旧版向量服务。请先在服务端关闭 EMBEDDING_MODE。',
        'Disable legacy EMBEDDING_MODE on the server first.',
      ),
    ).className = 'signal'
  if (policy.changed || selected.length > enabled.length) {
    const warn = group(panel, 'signal signal-row')
    add(
      warn,
      'span',
      tr(
        '模型连接或自动处理方式已变化。请核对功能并重新授权，确认前暂停相关调用。',
        'Connection or requirement changed. Review permissions to resume affected features.',
      ),
    )
    if (tab !== 'features' && selectTab)
      button(warn, tr('前往功能开关 →', 'Go to Features →'), () => selectTab('features'))
  }
  if (paused)
    add(
      panel,
      'div',
      tr(
        '后台任务已暂停，搜索和手动摘要仍可调用模型。',
        'Queue paused. Search and manual drafts remain available.',
      ),
    ).className = 'signal'
  const title = (parent, role) => {
    const line = group(parent, 'ai-model-title')
    icon(line, role)
    const col = group(line, 'ai-name')
    add(col, 'b', names[role])
    add(col, 'time', labels[role] + ' · ' + model[role].model)
  }
  if (tab === 'connections') {
    const intro = group(panel, 'ai-connection-head')
    add(intro, 'h2', tr('全站模型连接', 'Server connections'))
    add(
      intro,
      'time',
      tr(
        '每个功能可独立设置服务地址、API Key 和模型，全站统一使用。保存连接后在「功能开关」切为云端智能即可对全部范围生效。测试仅发送虚构示例，每次计 1 次调用。',
        'Each feature has its own URL, API key and model shared across the server. Switch to Cloud mode under Features to apply to every scope. Each connection test sends a fictional example and uses one call.',
      ),
    )
    const box = add(panel, 'article', '')
    box.className = 'ai-connections'
    for (const role of order) {
      const m = model[role]
      const card = add(box, 'details', '')
      const head = add(card, 'summary', '')
      title(head, role)
      const state = group(head, 'ai-state')
      add(
        state,
        'time',
        m.overridden ? tr('后台配置', 'Override') : m.url ? tr('环境变量', 'Environment') : '',
      )
      const healthy = m.state === 'ready' || m.state === 'untested'
      badge(state, explain(tr, m.state), healthy)
      const content = group(card, 'ai-connection-content')
      const form = group(content, 'editor ai-edit')
      const guide = guides[role]
      const help = group(content, 'ai-model-help')
      guidance(help, guide)
      add(help, 'time', rateNote)
      add(help, 'time', privacyText)
      const url = input(form, tr('服务地址 · HTTPS', 'Service URL · HTTPS'), 'url', m.url, {
        required: true,
        maxLength: 512,
        placeholder:
          role === 'chat'
            ? 'https://api.code.umans.ai/v1'
            : 'https://<workspace>.cn-beijing.maas.aliyuncs.com',
      })
      add(form, 'time', guide.api)
      const sources = {
        embedding: tr('复用向量密钥', 'Shared with Embedding'),
        panel: tr('已加密保存', 'Encrypted override'),
        environment: tr('来自环境变量', 'From environment'),
        none: tr('待填写', 'Not set'),
      }
      const secret = input(form, '', 'password', '', {
        autocomplete: 'new-password',
        maxLength: 2048,
      })
      const keyLabel = document.createTextNode('')
      secret.parentNode.prepend(keyLabel)
      const fields = group(form, 'ai-fields')
      const id = input(fields, tr('模型 ID', 'Model ID'), 'text', m.model, {
        required: true,
        maxLength: 150,
      })
      if (role === 'chat' && !m.url) {
        url.oninput = () => {
          if (id.value === m.model && /^https:\/\/api\.code\.umans\.ai(?:\/|$)/i.test(url.value))
            id.value = 'umans-deepseek-v4.1-flash'
        }
      }
      const limit = input(
        fields,
        tr('全站每日调用上限', 'Daily site limit'),
        'number',
        m.limit,
        { min: 1, max: data.limit, required: true },
      )
      const reuse =
        m.reuse &&
        input(
          form,
          tr('使用同一百炼工作空间的向量密钥', 'Use the same Bailian workspace and embedding key'),
          'checkbox',
          m.usesEmbedding,
        )
      if (reuse) {
        let manual = url.value
        reuse.onchange = () => {
          if (reuse.checked) {
            manual = url.value
            url.value = m.reuse
            secret.value = ''
          } else url.value = manual
          url.disabled = secret.disabled = reuse.checked
        }
        reuse.onchange()
      }
      const updateKeyHint = () => {
        const shared = !!reuse?.checked
        const keep = m.ready && !m.usesEmbedding && url.value.trim() === m.url
        const source = shared ? 'embedding' : keep ? m.keySource : 'none'
        keyLabel.textContent = tr('模型密钥 · API Key', 'API key') + ' · ' + sources[source]
        secret.required = !shared && !keep
        if (shared)
          secret.placeholder = tr(
            '取消复用即可单独填写地址和密钥',
            'Uncheck sharing to set a separate URL and key',
          )
        else
          secret.placeholder = keep
            ? tr('地址不变时，留空保留现有密钥', 'Leave blank to keep key for the same endpoint')
            : tr('仅输入模型密钥，不加 Bearer', 'Model key only, without Bearer')
      }
      url.addEventListener('input', updateKeyHint)
      if (reuse) reuse.addEventListener('change', updateKeyHint)
      updateKeyHint()
      add(
        form,
        'time',
        tr(
          '密钥仅用于对应接口鉴权，保存在服务端，不回显。自定义站点需先加入 AI_ALLOWED_ORIGINS。',
          'Keys stay on the server, are used for authentication and are never displayed. Allow custom origins in AI_ALLOWED_ORIGINS first.',
        ),
      )
      const tools = group(form)
      const result = add(form, 'time', '')
      result.setAttribute('role', 'status')
      const change = (reset) => {
        if (!reset && ![url, id, limit, secret].every((f) => f.reportValidity())) return
        if (!reset) {
          let endpoint
          try {
            endpoint = new URL(url.value.trim())
          } catch {
            result.textContent = tr(
              '请检查 HTTPS 地址和模型 ID。密钥只能填写在 API Key 一栏。',
              'Check the HTTPS URL and model ID. Enter credentials only in the API key field.',
            )
            return
          }
          if (
            endpoint.protocol !== 'https:' ||
            endpoint.username ||
            endpoint.password ||
            endpoint.search ||
            endpoint.hash ||
            !/^[a-zA-Z0-9_./:-]{1,150}$/.test(id.value.trim()) ||
            [url.value, id.value].some(
              (value) =>
                /(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[a-zA-Z0-9_-]{10,}/i.test(value) ||
                (secret.value.trim() && value.includes(secret.value.trim())),
            )
          ) {
            result.textContent = tr(
              '请检查 HTTPS 地址和模型 ID。密钥只能填写在 API Key 一栏。',
              'Check the HTTPS URL and model ID. Enter credentials only in the API key field.',
            )
            return
          }
        }
        const text = reset
          ? tr(
              '移除后台覆盖，恢复服务环境变量。',
              'Remove override and restore server environment values.',
            )
          : names[role] +
            ' · ' +
            id.value +
            '\n' +
            url.value +
            '\n' +
            tr('全站每日上限 ', 'Daily site limit ') +
            limit.valueAsNumber +
            tr(' 次', ' calls') +
            ' · ' +
            (reuse?.checked
              ? tr('复用向量密钥', 'Use Embedding key')
              : secret.value
                ? tr('更新独立密钥', 'Update API key')
                : tr('保留现有密钥', 'Keep current key'))
        ask(
          reset ? tr('恢复默认连接', 'Restore connection') : tr('保存模型连接', 'Save connection'),
          text +
            '\n' +
            tr(
              '修改地址或模型后，若全站已启用该模型需重新授权。此次操作不发送测试请求。',
              'Changing the endpoint or model requires renewed consent if enabled. No test calls will be made.',
            ),
          async () => {
            const params = reset
              ? { reset: true }
              : {
                  url: url.value.trim(),
                  model: id.value.trim(),
                  limit: limit.valueAsNumber,
                  apiKey: secret.value.trim(),
                  reuse: !!reuse?.checked,
                }
            secret.value = ''
            await call('connection', {
              role,
              connectionRevision: data.connectionRevision,
              ...params,
            })
            await refresh(
              tr(
                '连接已更新。请在功能开关中核对全站模式。',
                'Connection updated. Review the site mode under Features.',
              ),
            )
          },
          true,
        )
      }
      const save = button(tools, tr('保存连接', 'Save connection'), () => change(false), true)
      save.disabled = data.configLocked || !data.limit
      let probe = null
      const syncDirty = () => {
        if (!probe) return
        const dirty =
          url.value.trim() !== (m.url || '') ||
          id.value.trim() !== (m.model || '') ||
          limit.valueAsNumber !== m.limit ||
          Boolean(secret.value.trim()) ||
          Boolean(reuse?.checked) !== Boolean(m.usesEmbedding)
        probe.disabled = dirty
        probe.title = dirty
          ? tr('当前表单有未保存修改，请先点击「保存连接」后再测试', 'Save changes before testing')
          : ''
      }
      if (m.ready && !legacy) {
        probe = button(tools, tr('测试已保存连接', 'Test saved connection'), () =>
          run(async () => {
            probe.disabled = true
            result.textContent = tr('正在测试…', 'Testing…')
            try {
              const res = await call('probe', { role, connectionRevision: data.connectionRevision })
              result.textContent =
                explain(tr, res.ok ? 'ready' : res.issue) +
                (res.dimensions ? ' · ' + res.dimensions + tr(' 维', ' dimensions') : '')
              state.lastChild.textContent = result.textContent
              state.lastChild.classList.toggle('active', res.ok)
            } finally {
              syncDirty()
              if (result.textContent === tr('正在测试…', 'Testing…')) result.textContent = ''
            }
          }),
        )
        for (const field of [url, id, limit, secret]) field.addEventListener('input', syncDirty)
        if (reuse) reuse.addEventListener('change', syncDirty)
        syncDirty()
      }
      if (m.overridden) button(tools, tr('恢复环境配置', 'Restore defaults'), () => change(true))
      card.open = ctx.openConnection
        ? role === ctx.openConnection
        : !m.ready && role === 'embedding'
      if (role === ctx.openConnection)
        requestAnimationFrame(() => card.isConnected && card.scrollIntoView({ block: 'nearest' }))
    }
    return {}
  }
  if (tab === 'features') {
    let banner = null
    let drawBanner = () => {}
    if (enabled.includes('embedding') && !policy.changed && !legacy && !data.configLocked) {
      banner = group(panel, 'ai-backfill-banner')
      const copy = group(banner, 'ai-backfill-copy')
      const bannerTitle = add(copy, 'b', '')
      const bannerText = add(copy, 'time', '')
      const bannerBtn = button(
        banner,
        tr('一键索引全部旧数据', 'Index all old memories'),
        () =>
          run(async () => {
            bannerBtn.disabled = true
            try {
              const fresh = await call('status', { estimate: true })
              const est = fresh.backfillEstimate
              if (!est || !est.waiting) {
                await refresh(
                  est?.pending
                    ? tr(
                        '待补建的旧记忆已在后台队列中，请等待自动完成。',
                        'Remaining old memories are already queued in the background.',
                      )
                    : tr(
                        '全库符合条件的记忆均已建立语义索引。',
                        'All eligible memories are already indexed.',
                      ),
                )
                return
              }
              const emb = fresh.models.find((m) => m.role === 'embedding')
              const used = fresh.usage.find((u) => u.role === 'embedding')?.calls || 0
              const remaining = Math.max(0, (emb?.limit || 0) - used)
              const fmt = (n) => n.toLocaleString('en-US')
              const skipped = skippedLabel(fresh.counts)
              const transfer = featureGuide(tr, ['embedding']).embedding.data
              const lines = [
                tr('全部范围（全局、所有项目与机器人）', 'All scopes (global, projects & bots)'),
                tr('本次将补建旧记忆 ', 'Old memories to index now: ') +
                  fmt(est.waiting) +
                  tr(' 条（需调用 Embedding ', ' (Embedding calls: ') +
                  fmt(est.waitingEmbedding) +
                  tr(' 次，可复用已有向量 ', ', reusable cached vectors: ') +
                  fmt(est.reusable) +
                  tr(' 条），预估约 ', '), about ') +
                  fmt(est.waitingEmbeddingInput) +
                  tr(' 输入 Token。', ' input tokens.') +
                  (est.pending
                    ? tr('（另有 ', ' (') + fmt(est.pending) + tr(' 条已在后台队列中）', ' already queued)')
                    : '') +
                  (skipped ? tr(' ', ' ') + skipped + tr('。', '.') : ''),
                'Embedding · ' + (emb?.model || '') + '\n' + (emb?.url || '') + '\n' + transfer,
                tr('今日全站剩余额度 ', 'Remaining site quota today: ') +
                  fmt(remaining) +
                  ' / ' +
                  fmt(emb?.limit || 0) +
                  tr(' 次。', ' calls.'),
                tr(
                  '仅补齐缺失的语义向量索引，不影响已有自动优化记录，也不会额外触发 Decision / Chat。跳过受保护、归档、已删除和识别出的敏感内容。',
                  'Only fills missing semantic vector indexes. Existing optimizations stay intact and no extra Decision/Chat jobs are queued. Protected, archived, deleted and detected sensitive content are skipped.',
                ),
                fresh.policy.paused
                  ? tr(
                      '注意：当前后台任务已暂停，确认后请到「优化记录与用量」点击「继续后台任务」开始处理。',
                      'Note: background queue is paused. Resume it under Activity & usage to start indexing.',
                    )
                  : '',
              ]
                .filter(Boolean)
                .join('\n\n')
              ask(
                tr('一键索引全部旧数据', 'Index all old memories'),
                lines,
                async () => {
                  const res = await call('backfillVectors', {
                    revision: fresh.policy.revision,
                    proof: fresh.proof,
                    siteWide: true,
                  })
                  await refresh(
                    res.queued
                      ? tr('已将 ', 'Queued ') +
                          res.queued +
                          tr(' 条旧记忆加入后台语义索引队列', ' old memories for semantic indexing') +
                          (res.reused ? tr('，复用 ', ', reused ') + res.reused + tr(' 条已有向量。', ' cached vectors.') : tr('。', '.'))
                      : res.reused && !res.alreadyPending
                        ? tr('已复用 ', 'Reused ') +
                            res.reused +
                            tr(' 条已有向量，全库语义索引已就绪。', ' cached vectors; semantic index is ready.')
                        : res.alreadyPending
                          ? tr(
                              '相关旧记忆已在后台语义索引队列中，等待处理完成。',
                              'Remaining old memories are already queued for semantic indexing.',
                            )
                          : tr('全库符合条件的记忆均已建立语义索引。', 'All eligible memories are already indexed.'),
                  )
                },
                true,
              )
            } finally {
              if (bannerBtn.isConnected) bannerBtn.disabled = false
            }
          }),
        true,
      )
      drawBanner = (state) => {
        const c = state.counts
        const unindexed = c.unindexed || 0
        const pending = c.unindexedPending || 0
        const failed = c.unindexedFailed || 0
        const waiting = c.unindexedWaiting ?? Math.max(0, unindexed - pending)
        const skipped = skippedLabel(c)
        banner.hidden = !unindexed
        if (!unindexed) return
        if (waiting > 0) {
          bannerTitle.textContent = failed
            ? tr('全库有旧记忆待索引（含失败任务）', 'Old memories waiting (includes failed jobs)')
            : tr('全库有旧记忆尚未建语义索引', 'Old memories not indexed yet')
          bannerText.textContent =
            tr('全库活跃 ', 'All scopes: ') +
            c.total +
            tr(' 条，已索引 ', ' active, ') +
            c.indexed +
            tr(' 条，还有 ', ' indexed, ') +
            waiting +
            tr(
              ' 条符合条件的旧记忆待索引',
              ' eligible old memories waiting',
            ) +
            (failed ? tr('（含 ', ' (including ') + failed + tr(' 条此前失败）', ' failed)') : '') +
            (pending ? tr('，另有 ', '; ') + pending + tr(' 条后台索引中', ' indexing') : '') +
            (skipped ? tr('，', '; ') + skipped : '') +
            tr('。后续新增与修改会自动索引。', '. New or edited memories index automatically.')
          bannerBtn.hidden = false
        } else {
          bannerTitle.textContent = tr('全库语义索引进行中', 'Indexing all old memories')
          bannerText.textContent =
            tr('已索引 ', 'Indexed ') +
            c.indexed +
            ' / ' +
            c.total +
            tr(' 条，队列剩余 ', ' · ') +
            pending +
            tr(' 条', ' remaining') +
            (skipped ? tr('，', ' · ') + skipped : '') +
            tr('，关闭页面也会继续运行。', '. Continues in the background.')
          bannerBtn.hidden = true
        }
      }
      drawBanner(data)
    }
    const layout = group(panel, 'ai-layout')
    const left = add(layout, 'article', '')
    const heading = group(left, 'row')
    add(heading, 'h2', tr('记忆模式', 'Memory mode'))
    badge(
      heading,
      legacy
        ? tr('旧版向量', 'Legacy')
        : enabled.length
          ? tr('当前 · 云端智能', 'Active · Cloud')
          : policy.changed && selected.length
            ? tr('待重新确认', 'Needs approval')
            : tr('当前 · 基础模式', 'Active · Basic'),
      policy.changed && selected.length && !enabled.length ? 'warn' : true,
    )
    const modes = group(left, 'ai-modes')
    let cloud = !!selected.length
    const mode = (isCloud, label, desc) => {
      const b = button(modes, '', () => {
        cloud = isCloud
        sync()
      })
      icon(b, isCloud ? 'cloud' : 'basic')
      const copy = group(b, 'ai-name')
      add(copy, 'b', label)
      add(copy, 'time', desc)
      return b
    }
    const basic = mode(
      false,
      tr('基础模式', 'Basic'),
      data.localSemantic
        ? tr('关键词 + 本地语义检索与规则，不外发', 'Keywords, on-server semantic search and rules')
        : tr('关键词检索与本地规则', 'Keywords and local rules'),
    )
    const online = mode(
      true,
      tr('云端智能', 'Cloud'),
      tr('语义检索与按需增强', 'Semantic search and add-ons'),
    )
    online.disabled = legacy || data.configLocked
    const switches = {}
    const picks = new Set(selected)
    for (const r of order) {
      const row = group(left, 'ai-feature')
      const head = group(row, 'ai-feature-head')
      title(head, r)
      const links = group(head, 'ai-feature-controls')
      const link = button(links, model[r].ready ? tr('配置', 'Edit') : tr('去配置', 'Set up'), () =>
        selectTab('connections', r),
      )
      link.setAttribute('aria-label', tr('配置', 'Configure ') + names[r])
      link.title = model[r].url || explain(tr, model[r].state)
      if (r === 'embedding') badge(links, tr('云端必选', 'Required'), model[r].ready)
      else if (model[r].ready) {
        const field = add(links, 'input', '')
        field.type = 'checkbox'
        field.className = 'ai-switch'
        field.setAttribute('role', 'switch')
        field.setAttribute('aria-label', names[r])
        field.onchange = () => {
          if (field.checked) picks.add(r)
          else picks.delete(r)
          sync()
        }
        switches[r] = field
      }
      guidance(row, guides[r])
    }
    const right = add(layout, 'article', '')
    right.className = 'ai-summary'
    add(right, 'h2', tr('生效范围', 'Applies to'))
    add(right, 'strong', tr('全部范围（全局、所有项目与机器人）', 'All scopes (global, projects & bots)'))
    const notes = add(right, 'ul', '')
    const backfill = input(
      right,
      tr('包含符合条件的历史记忆（全部范围）', 'Include eligible history (all scopes)'),
      'checkbox',
      false,
    )
    const restore = input(
      right,
      tr('旧记忆仅恢复本机缓存，不补建', 'Restore cached results only, without backfill'),
      'checkbox',
      false,
    )
    const info = add(right, 'time', '')
    let estimateGen = 0
    let estimateSnapshot = null
    let pollSeq = 0
    const snapshotKey = (state) =>
      JSON.stringify([
        state?.counts?.total ?? 0,
        state?.counts?.indexed ?? 0,
        state?.counts?.protected ?? 0,
        state?.counts?.sensitive ?? 0,
        state?.counts?.unindexed ?? 0,
        state?.counts?.unindexedPending ?? 0,
        state?.counts?.unindexedFailed ?? 0,
        state?.pausedAutomatic ?? 0,
        ...[...(state?.usage || [])]
          .sort((a, b) => a.role.localeCompare(b.role))
          .map((u) => [u.role, u.calls]),
      ])
    let liveKey = snapshotKey(data)
    const fetchEstimate = (silent = false) => {
      if (!backfill.checked) return
      const gen = ++estimateGen
      const startPollSeq = pollSeq
      sync()
      const invoke = silent && ctx.poll ? ctx.poll : call
      const task = async () => {
        try {
          const fresh = await invoke('status', { estimate: true })
          if (!right.isConnected || !backfill.checked || gen !== estimateGen) return
          const freshKey = snapshotKey(fresh)
          if (pollSeq !== startPollSeq && freshKey !== liveKey) {
            data.backfillEstimate = null
            estimateSnapshot = null
            fetchEstimate(true)
            return
          }
          if (fresh.proof !== data.proof || !fresh.backfillEstimate) {
            data.backfillEstimate = null
            estimateSnapshot = null
            if (!silent) throw new Error('409')
            return
          }
          data.backfillEstimate = fresh.backfillEstimate
          data.counts = fresh.counts
          data.pausedAutomatic = fresh.pausedAutomatic
          data.usage = fresh.usage
          liveKey = freshKey
          estimateSnapshot = {
            counts: fresh.counts,
            key: freshKey,
          }
        } catch (err) {
          if (!silent) throw err
        } finally {
          if (gen === estimateGen) {
            if (right.isConnected) {
              if (!data.backfillEstimate) backfill.checked = false
              sync()
            }
          }
        }
      }
      if (silent) task()
      else run(task)
    }
    const preview = usagePreview(ctx, right, data, labels)
    const privacy = add(right, 'time', privacyText)
    const chosen = () =>
      cloud ? order.filter((r) => r === 'embedding' || switches[r]?.checked) : []
    const save = button(
      right,
      '',
      () => {
        const roles = chosen()
        const fill = cloud && backfill.checked
        const transfer = featureGuide(tr, roles)
        const forecast = cloud ? preview.summary() : ''
        if (cloud && !forecast) return
        const message = cloud
          ? [
              info.textContent,
              forecast,
              ...roles.map((r) =>
                [
                  names[r] + ' · ' + model[r].model,
                  model[r].url,
                  transfer[r].data,
                  preview.forRole(r) +
                    ' ' +
                    tr('全站每日上限 ', 'Daily site limit ') +
                    model[r].limit +
                    tr(' 次。', ' calls.'),
                ].join('\n'),
              ),
              roles.includes('decision') || roles.includes('chat')
                ? tr(
                    '后台会自动优化会话上下文，不改写原文。可在「优化记录与用量」逐项撤销。',
                    'Session context will be optimized automatically. Undo each change under Activity & usage.',
                  )
                : '',
              privacy.textContent,
            ]
              .filter(Boolean)
              .join('\n\n')
          : tr(
              '停止全站云端请求，清除外发授权、任务和未采纳建议。自动优化结果保存在本机，暂停用于会话。切回云端后，开启对应功能并选择仅恢复缓存，即可复用有效结果。原文、已确认的变更和向量缓存保留。已发送的数据无法撤回。',
              'Stop cloud requests across all scopes and clear grants, jobs and pending suggestions. Automatic results stay on this server but stop affecting sessions. Enable the same features and choose cache-only restoration to reuse valid results. Originals, accepted changes and cached vectors stay intact. Sent data cannot be recalled.',
            )
        ask(
          cloud ? tr('确认允许外发', 'Allow sending data') : tr('切回基础模式', 'Switch to basic'),
          message,
          action('configure', {
            roles,
            proof: data.proof,
            backfill: fill,
            siteWide: true,
            ...(cloud && restore.checked ? { restoreCached: true } : {}),
          }),
          true,
        )
      },
      true,
    )
    function sync() {
      basic.setAttribute('aria-pressed', String(!cloud))
      online.setAttribute('aria-pressed', String(cloud))
      for (const [r, s] of Object.entries(switches)) {
        s.disabled = !cloud || !model.embedding.ready
        s.checked = cloud && picks.has(r)
      }
      backfill.parentNode.hidden = !cloud || !data.counts.total
      restore.parentNode.hidden =
        !cloud || !(data.pausedAutomatic || (!enabled.length && data.vectors))
      notes.replaceChildren()
      const roles = chosen()
      preview.update(roles, cloud && backfill.checked && !!data.backfillEstimate && !!estimateSnapshot)
      const note = (msg) => add(notes, 'li', msg)
      if (!cloud) {
        note(tr('搜索和整理都在本服务内完成。', 'Search and organization stay on this server.'))
        note(
          data.localSemantic
            ? tr(
                '内置模型无需密钥，记忆、搜索词和向量留在本机。模型未就绪时使用关键词检索。',
                'The built-in model keeps memories, queries and vectors on this server. Keyword search works while the model is unavailable.',
              )
            : tr('无需模型密钥，不产生模型调用。', 'No model keys or requests needed.'),
        )
      } else if (!model.embedding.ready)
        note(
          tr('请先配置 Embedding，才能启用云端智能。', 'Connect Embedding to enable cloud mode.'),
        )
      else {
        note(
          roles.includes('rerank')
            ? tr(
                '关键词与语义联合检索，候选足够时再重排。',
                'Hybrid search with reranking when eligible.',
              )
            : tr('关键词与语义联合检索。', 'Hybrid keyword and semantic search.'),
        )
        if (roles.includes('decision'))
          note(
            tr(
              '评分随时间更新，临时例外保留新旧双方。',
              'Scores update with age. Keep both sources for one-time exceptions or partial replacements.',
            ),
          )
        if (roles.includes('chat'))
          note(
            roles.includes('decision')
              ? tr(
                  '摘要自动复核，缺少限制条件时保留原描述。',
                  'Verify authorized summaries. Preserve descriptions and skip summaries missing conditions.',
                )
              : tr(
                  '自动摘取原文完整句子。关闭 Decision 时暂停使用已复核的摘要。',
                  'Use verbatim sentences. Turning off Decision pauses previously verified summaries.',
                ),
          )
      }
      if (data.pausedAutomatic > 0)
        note(
          tr(
            '已暂停 ' + data.pausedAutomatic + ' 项自动优化。开启对应功能后，可选择只恢复缓存或授权全库补建。',
            data.pausedAutomatic + ' automatic optimizations paused. Enable matching features and choose cache only or full backfill.',
          ),
        )
      if (roles.includes('decision') || roles.includes('chat'))
        note(
          tr(
            '仅影响后续会话，保留原文，可逐项撤销。',
            'Only future sessions change. Originals stay intact. Undo individually.',
          ),
        )
      const changed =
        roles.length !== selected.length ||
        roles.some((r) => !selected.includes(r)) ||
        policy.changed
      info.textContent = !cloud
        ? tr(
            '切换模式对全部范围（全局、所有项目与机器人）统一生效，无法按范围单独设置。',
            'Mode applies uniformly to every scope (global, projects and bots). Per-scope overrides are disabled.',
          )
        : restore.checked
          ? tr(
              '仅在本机复用有效的云端向量和所选功能的优化结果。不会为旧记忆新增外发任务。搜索词及后续新增或修改的记忆仍按所选功能发送。',
              'Reuse valid vectors and selected optimizations locally. No new jobs for history. Queries and new or edited memories still use the selected cloud features.',
            )
        : backfill.checked
          ? !data.backfillEstimate || !estimateSnapshot
            ? tr('正在本地统计全库可补建的记忆…', 'Estimating eligible history across all scopes…')
            : tr('全库共 ', 'All scopes total ') +
              estimateSnapshot.counts.total +
              tr(' 条，符合条件 ', ' · eligible ') +
              data.backfillEstimate.eligible +
              tr(' 条', '') +
              (skippedLabel(estimateSnapshot.counts)
                ? tr('，', ' · ') + skippedLabel(estimateSnapshot.counts)
                : '') +
              tr('，可复用向量 ', ' · reusable vectors ') +
              (data.backfillEstimate.eligible - data.backfillEstimate.embedding) +
              tr(' 条。复用仍有效的自动优化结果，其余按需补建。', ' · reuse valid automatic results and process remaining work.')
          : policy.changed
            ? tr(
                '重新授权将重置旧任务和建议。未勾选历史时只处理之后新增或修改的记忆。',
                'Renewing resets tasks and suggestions. Without backfill only new or edited memories are covered.',
              )
            : tr(
                '全部范围（含后续新增项目与机器人）统一生效；未勾选历史时仅自动处理之后新增或修改的记忆。',
                'Applies to all scopes including future projects and bots. Without backfill only new or edited memories are covered.',
              )
      privacy.hidden = !cloud
      save.disabled =
        (cloud &&
          (!model.embedding.ready ||
            legacy ||
            data.configLocked ||
            (backfill.checked && (!data.backfillEstimate || !estimateSnapshot)))) ||
        (!changed && !(cloud && (backfill.checked || restore.checked)))
      save.textContent =
        cloud && backfill.checked
          ? tr('确认授权并补建', 'Enable and backfill')
          : cloud && restore.checked
            ? tr('启用并恢复缓存', 'Enable and restore cache')
          : cloud && policy.changed
            ? tr('重新确认授权', 'Review & re-authorize')
            : cloud && !enabled.length
              ? tr('启用云端智能', 'Enable Cloud mode')
              : !cloud && changed
                ? tr('切回基础模式', 'Switch to Basic')
                : tr('保存设置', 'Save settings')
    }
    if (enabled.length) {
      const live = group(right, 'ai-live')
      const line = add(live, 'time', '')
      line.setAttribute('role', 'status')
      const hasAuto = enabled.includes('decision') || enabled.includes('chat')
      const draw = (state) => {
        const autoCount = state.totalAutomatic ?? state.automatic ?? 0
        const skipped = skippedLabel(state.counts)
        line.textContent =
          (state.policy.paused
            ? tr('后台已暂停', 'Paused')
            : state.queue.pending
              ? tr('后台处理中', 'Processing')
              : tr('云端智能已开启', 'Cloud mode on')) +
          ' · ' +
          tr('已索引 ', 'Indexed ') +
          state.counts.indexed +
          ' / ' +
          state.counts.total +
          (skipped ? ' · ' + skipped : '') +
          (hasAuto ? ' · ' + autoCount + tr(' 项优化', ' optimizations') : '') +
          (state.queue.pending ? ' · ' + state.queue.pending + tr(' 项待处理', ' pending') : '') +
          (state.queue.failed ? ' · ' + state.queue.failed + tr(' 项失败', ' failed') : '')
      }
      draw(data)
      watchQueue(ctx, data, live, (state) => {
        const nextKey = snapshotKey(state)
        const changed = nextKey !== liveKey
        liveKey = nextKey
        if (changed) pollSeq++
        draw(state)
        drawBanner(state)
        data.counts = state.counts
        data.usage = state.usage
        if (backfill.checked && changed && estimateSnapshot) {
          data.backfillEstimate = null
          estimateSnapshot = null
          fetchEstimate(true)
          return
        }
        sync()
      })
      button(live, tr('查看用量与记录 →', 'View usage & activity →'), () => selectTab('usage'))
    }
    restore.onchange = () => {
      if (restore.checked) backfill.checked = false
      backfill.onchange()
    }
    backfill.onchange = () => {
      if (backfill.checked) restore.checked = false
      if (!backfill.checked) {
        estimateGen++
        data.backfillEstimate = null
        estimateSnapshot = null
        sync()
        return
      }
      if (data.backfillEstimate && estimateSnapshot) {
        sync()
        return
      }
      fetchEstimate(false)
    }
    sync()
    return {}
  }

  const intro = add(panel, 'article', '')
  const head = group(intro, 'row')
  add(head, 'h2', tr('全站今日用量与队列', 'Site-wide usage & queue'))
  const tools = group(head)
  let retry
  if (enabled.length) {
    button(
      tools,
      paused ? tr('继续后台任务', 'Resume queue') : tr('暂停后台任务', 'Pause queue'),
      () => run(action('pause', { paused: !paused, siteWide: true })),
    )
    retry = button(tools, tr('重试任务', 'Retry tasks'), () =>
      run(action('retry', { siteWide: true })),
    )
  } else if (data.vectors)
    button(tools, tr('清理本地云端向量', 'Clear cached vectors'), () =>
      ask(
        tr('清理向量', 'Clear vectors'),
        tr(
          '删除全库的云端向量，保留记忆原文。',
          'Clear cached cloud vectors across all scopes and keep original text.',
        ),
        action('clearVectors', { siteWide: true }),
        true,
      ),
    )
  const metric = group(intro, 'ai-metrics')
  const details = add(intro, 'details', '')
  add(details, 'summary', tr('各模型调用、Token 与限额', 'Per-model calls, tokens and quotas'))
  const stats = group(details, 'ai-stats')
  function updateMetrics(state) {
    const { counts, queue, usage, models } = state
    const vectors = state.vectors ?? data.vectors ?? 0
    const activeEmb = (state.policy?.enabled ?? enabled).includes('embedding')
    const selectedEmb = (state.policy?.selected ?? selected).includes('embedding')
    const skipped = selectedEmb ? skippedLabel(counts) : ''
    const indexedSub = activeEmb
      ? skipped
      : [vectors > 0 ? tr('已缓存 ', '') + vectors + tr(' 条', ' cached') : '', skipped]
          .filter(Boolean)
          .join(' · ')
    if (retry) retry.hidden = !queue.retrying && !queue.failed
    metric.replaceChildren()
    stats.replaceChildren()
    const total = (f) => usage.reduce((sum, row) => sum + f(row), 0)
    for (const [label, value, sub] of [
      [tr('全库活跃记忆', 'Active (all)'), counts.total, ''],
      [tr('全库已索引', 'Indexed (all)'), counts.indexed, indexedSub],
      [tr('待处理 / 失败', 'Pending / failed'), queue.pending + ' / ' + queue.failed, ''],
      [tr('今日调用', 'Calls today'), total((r) => r.calls), ''],
      [tr('今日用量 · Token', 'Tokens today'), total((r) => r.input + r.output).toLocaleString(), ''],
    ]) {
      const box = group(metric, 'ai-metric')
      add(box, 'time', label)
      add(box, 'b', value)
      if (sub) add(box, 'span', sub).className = 'ai-sub'
    }
    for (const m of models) {
      const row = group(stats, 'row event')
      title(row, m.role)
      const used = usage.find((u) => u.role === m.role)
      const reported = (used?.input || 0) + (used?.output || 0)
      add(
        row,
        'time',
        !reported && used?.calls
          ? tr('Token 未回报', 'Tokens unavailable')
          : tr('输入 ', 'In ') +
              (used?.input || 0).toLocaleString() +
              tr(' · 输出 ', ' · Out ') +
              (used?.output || 0).toLocaleString() +
              ' Token',
      )
      add(row, 'time', explain(tr, m.state) + (m.lastMs != null ? ' · ' + m.lastMs + ' ms' : ''))
      add(
        row,
        'time',
        tr('调用 ', 'Calls ') +
          (used?.calls || 0) +
          ' / ' +
          m.limit +
          tr(' · 失败 ', ' · Failed ') +
          (used?.failed || 0),
      )
    }
  }
  updateMetrics(data)
  add(
    intro,
    'time',
    tr(
      '全站按功能统一计数与限额，UTC 00:00 重置。失败和测试请求计入次数。Token 只统计接口回报，可能低于实际用量。仅回报总量时记入输入。',
      'Site-wide quotas and counters per feature. Resets at 00:00 UTC. Attempts include tests and failures. Only provider-reported tokens are counted. Unsplit totals appear as input.',
    ),
  )
  return { panel, updateMetrics }
}

// Update counters without re-rendering user selections, open reviews or drafts.
export function watchQueue(ctx, initial, root, draw) {
  let failures = 0
  let staleNote = null
  let timer = null
  const clear = () => {
    if (timer !== null) {
      clearTimeout(timer)
      timer = null
    }
  }
  ctx.pollSignal?.addEventListener?.('abort', clear, { once: true })
  const fetchStatus = () =>
    (ctx.poll ? ctx.poll('status', { light: true }) : ctx.call('status', { light: true }))
  const schedule = (state, delayMs) => {
    clear()
    if (
      ctx.pollSignal?.aborted ||
      !state.queue.pending ||
      state.policy.paused ||
      state.policy.changed ||
      !state.policy.enabled.length
    )
      return
    timer = setTimeout(
      async () => {
        timer = null
        if (!root.isConnected || ctx.pollSignal?.aborted) return
        try {
          const next = await fetchStatus()
          if (
            !root.isConnected ||
            ctx.pollSignal?.aborted ||
            next.policy.revision !== initial.policy.revision ||
            next.connectionRevision !== initial.connectionRevision
          )
            return
          await draw(next)
          failures = 0
          if (staleNote) {
            staleNote.remove()
            staleNote = null
          }
          schedule(next)
        } catch (err) {
          if (!root.isConnected || ctx.pollSignal?.aborted) return
          if (++failures <= 3) {
            schedule(state, Math.min(30000, 3000 * 2 ** failures))
          } else if (!staleNote && ctx.add && ctx.tr) {
            staleNote = ctx.add(
              root,
              'time',
              ctx.tr('实时进度刷新已暂停，请点击刷新查看最新状态。', 'Live refresh paused. Click Refresh for latest status.'),
            )
            staleNote.className = 'signal'
          }
        }
      },
      delayMs ?? (state.queue.pending === state.queue.retrying ? 30000 : 3000),
    )
  }
  schedule(initial)
}
