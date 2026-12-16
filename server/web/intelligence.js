export function explain(tr, code) {
  const labels = {
    unconfigured: ['未配置', 'Not configured'],
    invalid_budget: ['请设置正整数 AI_DAILY_LIMIT', 'Set a positive AI_DAILY_LIMIT'],
    invalid_config: [
      '请检查 HTTPS 地址、模型名及独立密钥',
      'Check HTTPS URL, model and separate key',
    ],
    missing_key: ['缺少独立密钥', 'Missing key'],
    untested: ['已配置 · 待测试', 'Configured · untested'],
    ready: ['可用', 'Ready'],
    limited: ['接口限流', 'Rate limited'],
    auth: ['鉴权失败', 'Authentication failed'],
    busy: ['请求较多', 'Busy'],
    budget: ['今日用量已达上限', 'Daily limit reached'],
    cooldown: ['等待恢复', 'Cooling down'],
    timeout: ['接口超时', 'Timed out'],
    http_error: ['接口异常', 'Provider error'],
    invalid_response: ['返回格式或维度不匹配', 'Invalid response or dimensions'],
    truncated: ['原文过长，无法完整核对', 'Text exceeds the verification limit'],
    unsupported: ['引用或证据未通过检查', 'Unverified evidence'],
    offline: ['连接失败', 'Offline'],
    cancelled: ['授权已变化', 'Permission changed'],
    private: ['敏感内容仅本地匹配', 'Sensitive text stays on server'],
    exact: ['精确 ID 命中', 'Exact ID'],
    unindexed: ['尚无可用向量', 'No vectors yet'],
  }
  return tr(...(labels[code] || ['暂时不可用', 'Unavailable']))
}

export async function dashboard({
  root,
  key,
  tr,
  add,
  group,
  button,
  input,
  run,
  refresh,
  ask,
  date,
  call,
  ignore,
}) {
  const data = await call('status')
  const { policy, models, counts, queue, changes, notes, scores, legacy } = data
  const { revision, selected, enabled, paused } = policy
  const active = enabled.length > 0
  const panel = group(root, 'ai-dashboard')
  const intro = add(panel, 'article', '')
  const head = group(intro, 'row')
  const heading = group(head, 'ai-title')
  add(heading, 'small', key === 'global' ? tr('全局', 'Global') : key)
  add(
    heading,
    'h2',
    legacy
      ? tr('旧版向量服务已启用', 'Legacy embeddings enabled')
      : active
        ? tr('云端智能模式', 'Cloud intelligence')
        : tr('基础模式', 'Basic mode'),
  )
  const action = (name, params, message) => async () => {
    await call(name, { revision, ...params })
    await refresh(message || tr('已更新。', 'Updated.'))
  }
  const save = (roles) => {
    const fill = roles.length > 0 && backfill.checked
    const names = roles
      .map((r) => models.find((m) => m.role === r))
      .map((m) => m.model + ' @ ' + m.origin)
      .join('、')
    const details = roles.length
      ? [
          names,
          fill
            ? tr('本范围共 ', 'Scope total ') +
              counts.total +
              tr(' 条，其中受保护 ', ' · protected ') +
              counts.protected +
              tr(
                ' 条。将处理符合条件的历史记忆及后续新增和修改的内容。',
                ' · Includes eligible existing and new or updated memories.',
              )
            : tr('只处理之后新增和修改的记忆。', 'Only new or updated memories.'),
          roles.includes('embedding')
            ? tr(
                '检索词和记忆文本将发给向量服务。',
                'Queries and text go to the embedding provider.',
              )
            : '',
          roles.includes('decision')
            ? tr(
                '判断关系会发送同范围片段和更新时间。',
                'Decisions use excerpts and timestamps from this scope.',
              )
            : '',
          roles.includes('chat')
            ? tr(
                '仅点击生成时发送两条片段，草稿另交决策模型复核。',
                'On demand, send two excerpts and verify the draft with the decision provider.',
              )
            : '',
          selected.length
            ? tr(
                '将重置本范围的任务和未采纳建议。',
                'Resets tasks and pending suggestions in this scope.',
              )
            : '',
        ]
          .filter(Boolean)
          .join('\n')
      : tr(
          '停止本范围的新请求，清空任务和未采纳建议。已发送的数据无法撤回。已确认的变更与本地向量保留，可单独撤销或清理。',
          'Stop requests and clear tasks and suggestions. Previously sent data cannot be recalled. Accepted edits and vectors are kept until undone or cleared.',
        )
    ask(
      roles.length
        ? tr('确认允许外发', 'Allow sending data')
        : tr('切回基础模式', 'Switch to basic mode'),
      details,
      action('configure', { roles, proof: data.proof, backfill: fill }),
    )
  }
  const tools = group(head)
  const probeButtons = []
  const providerRows = new Map()
  const testInfo = add(intro, 'time', '')
  testInfo.setAttribute('role', 'status')
  const testModels = (targets) =>
    run(async () => {
      for (const b of probeButtons) b.disabled = true
      testInfo.textContent = tr('正在测试…', 'Testing…')
      try {
        const results = await Promise.all(
          targets.map(async (m) => {
            const r = await call('probe', { role: m.role })
            return (
              m.model +
              ' · ' +
              explain(tr, r.ok ? 'ready' : r.issue) +
              (r.dimensions ? ' · ' + r.dimensions + tr(' 维', ' dimensions') : '')
            )
          }),
        )
        const latest = await call('status')
        if (latest.policy.revision !== revision || latest.proof !== data.proof) {
          await refresh(
            tr(
              '范围或配置发生变化，请重新核对授权。',
              'Scope or configuration changed. Review permissions again.',
            ),
          )
          return
        }
        // Replacing the dashboard would silently restore default grants or drop a visible draft.
        updateMetrics(latest)
        testInfo.textContent = results.join(' / ')
      } finally {
        for (const b of probeButtons) b.disabled = false
        if (testInfo.textContent === tr('正在测试…', 'Testing…')) testInfo.textContent = ''
      }
    })
  if (!legacy && models.filter((m) => m.ready).length > 1) {
    const probes = button(tools, tr('测试全部连接', 'Test all'), () =>
      testModels(models.filter((m) => m.ready)),
    )
    probeButtons.push(probes)
    probes.title = tr(
      '仅使用示例，计入今日用量',
      'Uses sample data and counts against today’s limit',
    )
  }
  if (active) {
    button(
      tools,
      paused ? tr('继续后台任务', 'Resume queue') : tr('暂停后台任务', 'Pause queue'),
      () => run(action('pause', { paused: !paused })),
    )
    if (queue.retrying || queue.failed)
      button(tools, tr('重试任务', 'Retry tasks'), () => run(action('retry', {})))
  }
  if (selected.length) button(tools, tr('切回基础模式', 'Switch to basic'), () => save([]))
  const metric = group(intro, 'ai-metrics')
  function updateMetrics({ counts, queue, usage, models }) {
    metric.replaceChildren()
    const total = (f) => usage.reduce((sum, row) => sum + f(row), 0)
    for (const [label, value] of [
      [tr('活跃记忆', 'Active'), counts.total],
      [tr('已索引', 'Indexed'), counts.indexed],
      [tr('待处理 / 失败', 'Pending / failed'), queue.pending + ' / ' + queue.failed],
      [tr('今日调用', 'Calls today'), total((r) => r.calls)],
      [tr('今日用量 · Token', 'Tokens today'), total((r) => r.input + r.output).toLocaleString()],
    ]) {
      const box = group(metric, 'ai-metric')
      add(box, 'time', label)
      add(box, 'b', value)
    }
    for (const m of models) {
      const { status, counter } = providerRows.get(m.role)
      status.textContent = explain(tr, m.state) + (m.lastMs != null ? ' · ' + m.lastMs + ' ms' : '')
      status.className =
        m.state === 'ready' ? 'ai-ready' : m.ready && m.state !== 'untested' ? 'ai-issue' : ''
      const used = usage.find((r) => r.role === m.role)
      counter.hidden = !used
      if (used)
        counter.textContent =
          tr('调用 ', 'Calls ') +
          used.calls +
          ' / ' +
          data.limit +
          tr(' · 失败 ', ' · Failed ') +
          used.failed
    }
  }
  if (legacy || policy.changed || paused || queue.retrying)
    add(
      intro,
      'p',
      legacy
        ? tr(
            '请先在服务端关闭旧版 EMBEDDING_MODE。',
            'Disable legacy EMBEDDING_MODE on the server first.',
          )
        : policy.changed
          ? tr(
              '模型或地址已变更。外发已停，请重新确认。',
              'Provider changed. Review permissions to resume.',
            )
          : paused
            ? tr(
                '后台已暂停。主动搜索和手动生成仍可调用模型。',
                'Queue paused. Search and manual drafts are still available.',
              )
            : tr('等待自动重试的任务数为 ', 'Tasks waiting to retry · ') + queue.retrying,
    ).className = 'signal'
  const providers = group(intro, 'ai-providers')
  const fields = {}
  for (const m of models) {
    const card = group(providers, 'ai-provider')
    const [name, desc] = {
      embedding: [
        tr('语义检索', 'Semantic search'),
        tr('搜索词与获准的记忆文本', 'Queries and approved memory text'),
      ],
      decision: [
        tr('关系与评分', 'Relations and scores'),
        tr('本范围内的记忆片段与更新时间', 'Scoped excerpts and timestamps'),
      ],
      chat: [
        tr('核对摘要', 'Verified drafts'),
        tr('手动生成，需开启关系与评分', 'On demand, requires decisions'),
      ],
    }[m.role]
    fields[m.role] = input(
      card,
      name,
      'checkbox',
      !legacy && m.ready && (!selected.length || selected.includes(m.role)),
      { disabled: legacy || !m.ready },
    )
    add(card, 'p', desc)
    add(card, 'b', m.model)
    add(card, 'time', m.origin || tr('等待服务端接入', 'Awaiting configuration'))
    const info = group(card, 'row')
    const status = add(info, 'span', '')
    if (m.ready && !legacy) {
      const probe = button(info, tr('测试', 'Test'), () => testModels([m]))
      probeButtons.push(probe)
      probe.title = tr('仅发送示例数据，会计入用量', 'Uses synthetic data and counts towards usage')
    }
    providerRows.set(m.role, { status, counter: add(card, 'time', '') })
  }
  updateMetrics(data)
  const backfill = input(
    intro,
    tr('同时处理本范围的历史记忆', 'Include existing memories in this scope'),
    'checkbox',
    false,
  )
  backfill.parentNode.hidden = legacy || !counts.total || !models.some((m) => m.ready)
  if (models.every((m) => m.state === 'unconfigured' || m.state === 'missing_key')) {
    add(
      intro,
      'p',
      tr(
        '在服务端设置 AI_BASE_URL 和 AI_API_KEY 后重启。这里无需填写模型密钥。',
        'Set AI_BASE_URL and AI_API_KEY on the server and restart. No model keys are entered here.',
      ),
    )
  } else if (!legacy && models.some((m) => m.ready)) {
    const controls = group(intro, 'ai-options')
    intro.insertBefore(controls, backfill.parentNode)
    const pending = button(
      controls,
      selected.length
        ? tr('保存授权', 'Save permissions')
        : tr('启用云端智能', 'Enable cloud intelligence'),
      () => save(Object.keys(fields).filter((k) => fields[k].checked)),
      true,
    )
    const sync = () => {
      fields.chat.disabled =
        !fields.decision.checked || !models.find((m) => m.role === 'chat').ready
      if (fields.chat.disabled) fields.chat.checked = false
      const changed = Object.entries(fields).some(
        ([role, el]) => el.checked !== selected.includes(role),
      )
      pending.disabled =
        !Object.values(fields).some((f) => f.checked) ||
        (!policy.changed && !changed && !backfill.checked)
      pending.textContent = backfill.checked
        ? tr('授权并补建', 'Enable and index')
        : selected.length
          ? tr('保存授权', 'Save permissions')
          : tr('启用云端智能', 'Enable cloud intelligence')
    }
    backfill.onchange = sync
    for (const field of Object.values(fields)) field.onchange = sync
    sync()
  }
  if (!legacy)
    add(
      intro,
      'time',
      tr(
        '默认只处理后续新增或修改的内容。跳过受保护条目和匹配密钥规则的文本。测试只发送示例。用量按 UTC 每日统计。',
        'Only new or edited text by default. Protected and detected sensitive text is skipped. Tests send samples only. Usage resets daily in UTC.',
      ),
    )
  if (!enabled.includes('embedding') && data.vectors)
    button(group(intro), tr('清理本地云端向量', 'Clear cached vectors'), () =>
      ask(
        tr('清理向量', 'Clear vectors'),
        tr(
          '删除本范围保存的云端向量，保留所有记忆原文。',
          'Delete cached vectors for this scope and keep all text.',
        ),
        action('clearVectors', {}),
      ),
    )

  if (changes.length || notes.length || scores.length) {
    const history = add(panel, 'article', '')
    add(history, 'h2', tr('已确认的变更', 'Accepted changes'))
    const undo = (label, name, params) => {
      const line = group(history, 'row event')
      add(line, 'span', label)
      button(line, tr('撤销', 'Undo'), () =>
        ask(tr('撤销变更', 'Undo change'), label, action(name, params)),
      )
    }
    for (const c of changes)
      undo(
        c.prior +
          ' [' +
          c.priorId +
          '] → ' +
          c.latest +
          ' [' +
          c.latestId +
          '] · ' +
          date(c.effective),
        'undoChange',
        { id: c.id },
      )
    for (const ref of notes)
      undo(ref.title + tr(' · 撤销将移入回收站', ' · Undo moves to trash'), 'undoNote', { ref })
    for (const ref of scores)
      undo(ref.title + tr(' · 已采纳评分 ', ' · Accepted score ') + ref.value, 'score', {
        ref,
        undo: true,
      })
  }
  if (!enabled.includes('decision')) return
  const review = add(panel, 'article', '')
  const percent = (n) => Math.round(n * 100) + '%'
  const showDraft = async (box, params) => {
    box.replaceChildren()
    const pending = add(
      box,
      'p',
      tr('正在生成并核对每条引文…', 'Drafting and checking each quote…'),
    )
    let draft
    try {
      draft = await call('draft', { revision, ...params })
      const latest = await call('status')
      if (latest.policy.revision !== revision || latest.proof !== data.proof) {
        await refresh(
          tr('原文或授权已变化，请重新核对。', 'Source or permissions changed. Review again.'),
        )
        return
      }
      updateMetrics(latest)
    } finally {
      pending.remove()
    }
    if (draft.issue) {
      add(box, 'p', explain(tr, draft.issue)).className = 'signal'
      return
    }
    for (const fact of draft.facts) {
      add(box, 'strong', fact.text)
      for (const e of fact.evidence) add(box, 'p', e.id + ' · ' + e.quote)
    }
    if (!draft.ok) {
      add(
        box,
        'p',
        tr('仍有疑点，无法保存。', 'Unverified. Saving is disabled.') + draft.unresolved.join(' '),
      ).className = 'signal'
    } else {
      button(
        box,
        tr('保存为受保护的新摘要', 'Save protected summary'),
        () =>
          ask(
            tr('保存摘要', 'Save summary'),
            tr(
              '保留两条原文，新增独立摘要，可在已确认的变更中撤销。',
              'Keep both sources and add a separate summary. Undo in accepted changes.',
            ),
            action('apply', { ticket: draft.ticket }),
          ),
        true,
      )
    }
    button(box, tr('放弃草稿', 'Discard draft'), () =>
      run(async () => {
        if (draft.ticket) await call('discard', { revision, ticket: draft.ticket })
        box.replaceChildren()
      }),
    )
  }

  const page = async (offset) => {
    const { items, total } = await call('review', { offset, limit: 10 })
    review.replaceChildren()
    const heading = group(review, 'row')
    add(heading, 'h2', tr('智能建议', 'Suggestions') + ' · ' + total)
    const nav = group(heading)
    if (offset) button(nav, tr('上一页', 'Previous'), () => run(() => page(offset - 10)))
    if (total > offset + items.length)
      button(nav, tr('下一页', 'Next'), () => run(() => page(offset + 10)))
    if (!items.length)
      add(
        review,
        'p',
        tr(
          '暂无建议。后台处理完成后点刷新查看。',
          'Refresh after the queue finishes to see suggestions.',
        ),
      )
    for (const item of items) {
      const section = add(review, 'details', '')
      const summary = add(
        section,
        'summary',
        item.title + ' · ' + tr('建议分 ', 'Score ') + item.suggested,
      )
      const relations = {
        duplicate: tr('可能重复', 'Duplicate'),
        supersedes: tr('可能替代', 'Replacement'),
        conflict: tr('可能冲突', 'Conflict'),
        coexist: tr('可并存', 'Coexist'),
        complements: tr('互补', 'Complementary'),
        unrelated: tr('无关', 'Unrelated'),
        other: tr('不确定', 'Uncertain'),
      }
      if (item.pairs.length)
        add(
          summary,
          'span',
          ' · ' + [...new Set(item.pairs.map((p) => relations[p.choice]))].join(' / '),
        )
      const time = {
        none: tr('无明确时限', 'No time limit'),
        effective: tr('可能有生效时间', 'Possible start date'),
        expiry: tr('可能有到期日', 'Possible expiry'),
        both: tr('可能有起止时间', 'Possible time range'),
        other: tr('时间不确定', 'Uncertain dates'),
      }
      add(
        section,
        'time',
        date(item.at) +
          ' · ' +
          time[item.time.choice] +
          ' · ' +
          tr('规则分 ', 'Rule ') +
          item.rule +
          tr(' · 模型等级 ', ' · Model rating ') +
          item.rating.score.toFixed(2) +
          '/4 · ' +
          tr('置信度 ', 'Confidence ') +
          percent(item.rating.confidence),
      )
      add(section, 'time', 'A · ' + item.ref.id)
      add(section, 'pre', item.excerpt)
      if (item.truncated)
        add(
          section,
          'time',
          tr(
            '仅展示和分析前 1800 字，请先核对完整原文。',
            'Only the first 1800 characters were analyzed. Check the full source.',
          ),
        ).className = 'signal'
      if (item.manual) add(section, 'time', tr('保留手动分', 'Manual score takes precedence'))
      else if (item.adopted == null)
        button(section, tr('采纳建议分', 'Accept score'), () =>
          ask(
            tr('采纳建议分', 'Accept score'),
            item.title +
              ' · ' +
              item.suggested +
              tr(' 分，用于会话排序。', ' points for session ranking.'),
            action('score', { ref: item.ref, value: item.suggested }),
          ),
        )
      for (const pair of item.pairs) {
        add(
          section,
          'h3',
          'B · ' +
            pair.title +
            ' · ' +
            relations[pair.choice] +
            (pair.review ? tr(' · 请核对', ' · Review') : ''),
        )
        add(
          section,
          'time',
          tr('选项概率 ', 'Probability ') +
            percent(pair.probability) +
            tr(' · 置信度 ', ' · Confidence ') +
            percent(pair.confidence) +
            tr(' · 条件相同 ', ' · Same context ') +
            percent(pair.subject) +
            tr(' · 明确替代 ', ' · Explicit change ') +
            percent(pair.change),
        )
        add(section, 'time', 'B · ' + pair.ref.id)
        add(section, 'pre', pair.excerpt)
        if (pair.truncated)
          add(
            section,
            'time',
            tr('仅展示和分析前 1800 字。', 'Only the first 1800 characters were analyzed.'),
          ).className = 'signal'
        const tools = group(section)
        const box = group(section, 'ai-draft')
        const refs = { ref: item.ref, peer: pair.ref }
        if (enabled.includes('chat') && !item.truncated && !pair.truncated) {
          const draft = button(
            tools,
            tr('生成核对摘要', 'Draft summary'),
            () =>
              run(async () => {
                draft.disabled = true
                try {
                  await showDraft(box, refs)
                } finally {
                  draft.disabled = false
                }
              }),
            true,
          )
        }
        button(tools, tr('忽略这组关系', 'Dismiss pair'), () =>
          run(async () => {
            await ignore(item.ref, pair.ref)
            await page(offset)
          }),
        )
        if (pair.scheduled)
          add(
            section,
            'time',
            tr(
              '已关联生效时间，可在已确认的变更中撤销。',
              'An effective date is already set. Undo it under accepted changes.',
            ),
          )
        else if (
          ['supersedes', 'conflict', 'other'].includes(pair.choice) &&
          !item.truncated &&
          !pair.truncated
        ) {
          const form = add(section, 'details', '')
          add(form, 'summary', tr('指定生效时间', 'Set effective date'))
          const direction = add(form, 'select', '')
          direction.setAttribute('aria-label', tr('新旧关系', 'Direction'))
          direction.required = true
          direction.add(new Option(tr('请选择新旧关系', 'Choose direction'), ''))
          direction.add(new Option(tr('A 取代 B', 'A replaces B'), 'a'))
          direction.add(new Option(tr('B 取代 A', 'B replaces A'), 'b'))
          const field = input(
            form,
            tr('生效时间（本地）', 'Effective time (local)'),
            'datetime-local',
            '',
            { required: true },
          )
          button(form, tr('核对变更', 'Review change'), () => {
            if (!direction.reportValidity() || !field.reportValidity()) return
            const effective = new Date(field.value).getTime()
            const [old, next] = direction.value === 'a' ? [pair, item] : [item, pair]
            ask(
              tr('确认生效时间', 'Confirm effective date'),
              date(effective) +
                tr(
                  ' 前仅召回旧条目，之后仅召回新条目。保留两条原文。',
                  ' · Recall only the prior entry before this time and the new one afterwards. Both originals remain.',
                ) +
                '\n' +
                old.title +
                ' [' +
                old.ref.id +
                '] → ' +
                next.title +
                ' [' +
                next.ref.id +
                ']',
              action('schedule', { ref: old.ref, peer: next.ref, effective }),
            )
          })
        }
      }
    }
  }
  await page(0)
}
