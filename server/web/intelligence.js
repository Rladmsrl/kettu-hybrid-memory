import { controls, watchQueue } from './controls.js'

export function explain(tr, code) {
  const labels = {
    locked: ['连接文件已锁定', 'Connection file locked'],
    origin_denied: [
      '请先在服务端 AI_ALLOWED_ORIGINS 允许这个 HTTPS 站点。',
      'Allow this HTTPS origin in AI_ALLOWED_ORIGINS on the server.',
    ],
    storage: [
      '保存失败，请检查数据目录权限。',
      'Cannot save. Check the data directory permissions.',
    ],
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
    unindexed: ['尚无可用的云端向量', 'No cloud vectors yet'],
  }
  return tr(...(labels[code] || ['暂时不可用', 'Unavailable']))
}

export async function dashboard(ctx) {
  const { tr, add, group, button, input, run, refresh, ask, date, call, ignore } = ctx
  const data = await call('status')
  ctx.root.replaceChildren()
  const { policy, changes, notes, scores } = data
  const { revision, enabled } = policy
  const action = (name, params, message) => async () => {
    await call(name, { revision, ...params })
    await refresh(message || tr('已更新。', 'Updated.'))
  }
  const { panel, updateMetrics } = controls(ctx, data, action, explain)
  if (!panel) return
  const scope = ctx.scopeLabel
    ? ctx.scopeLabel(ctx.key)
    : ctx.key === 'global'
      ? tr('全局', 'Global')
      : ctx.key.startsWith('project:')
        ? tr('项目 · ', 'Project · ') + ctx.key.slice(8)
        : tr('机器人 · ', 'Bot · ') + ctx.key.slice(4)
  const hasAutoRoles = enabled.includes('chat') || enabled.includes('decision')
  const hasAutoHistory = (data.automatic ?? 0) > 0 || (data.totalAutomatic ?? 0) > 0
  const hasLocalHistory = changes.length > 0 || notes.length > 0 || scores.length > 0
  const showScoped =
    hasAutoRoles || hasAutoHistory || hasLocalHistory || Boolean(data.hasScopedHistory)
  if (showScoped && ctx.scopes && ctx.selectScope) {
    const bar = group(panel, 'ai-scope-bar')
    const heading = group(bar, 'ai-name')
    add(heading, 'h3', tr('按范围查看记录与工具', 'Scoped activity & tools'))
    add(
      heading,
      'time',
      tr(
        '仅筛选下方的自动优化记录、已确认变更与手动工具，不影响上方全站用量。',
        'Filters records and manual tools below only. Site-wide usage above is unaffected.',
      ),
    )
    const pick = add(bar, 'select', '')
    pick.className = 'ai-scope-select'
    pick.setAttribute('aria-label', tr('按范围筛选', 'Filter by scope'))
    for (const item of ctx.scopes) {
      const label = ctx.scopeLabel ? ctx.scopeLabel(item) : item
      pick.add(new Option(label, item, false, item === ctx.key))
    }
    pick.onchange = () => ctx.selectScope(pick.value)
  }
  const pendingLoads = []
  let refreshRecords
  if (hasAutoRoles || hasAutoHistory) {
    const log = add(panel, 'article', '')
    const heading = group(log, 'row')
    const label = add(heading, 'h2', tr('自动优化记录', 'Automatic optimizations') + ' · ' + scope)
    const nav = group(heading)
    const hint = add(log, 'time', '')
    const list = group(log, 'ai-results')
    const types = {
      score: tr('智能评分', 'Score'),
      duplicate: tr('重复折叠', 'Duplicate folded'),
      supersedes: tr('新规优先', 'Replacement'),
      conflict: tr('冲突提示', 'Conflict'),
      summary: tr('会话摘要', 'Summary'),
    }
    let at = 0
    let requestedAt = 0
    let recordGen = 0
    const records = async (offset, state, usePoll = false) => {
      if (usePoll && (requestedAt !== 0 || list.querySelector('details[open]'))) return
      const gen = ++recordGen
      if (!usePoll) requestedAt = offset
      const invoke = usePoll && ctx.poll ? ctx.poll : call
      let res
      try {
        res = await invoke('optimizations', { offset, limit: 10 })
      } catch (err) {
        if (!usePoll && gen === recordGen) requestedAt = at
        throw err
      }
      const { items, total } = res
      if (!list.isConnected || gen !== recordGen) return
      if (usePoll && (requestedAt !== 0 || list.querySelector('details[open]'))) return
      at = offset
      const expanded = new Set([...list.querySelectorAll('details[open]')].map((d) => d.dataset.id))
      list.replaceChildren()
      nav.replaceChildren()
      label.textContent =
        tr('自动优化记录', 'Automatic optimizations') + ' · ' + scope + ' · ' + total
      if (offset)
        button(nav, tr('上一页', 'Previous'), () => run(() => records(offset - 10, state)))
      if (total > offset + items.length)
        button(nav, tr('下一页', 'Next'), () => run(() => records(offset + 10, state)))
      hint.textContent = total
        ? tr(
            '用于后续会话，原文仍可搜索。展开记录查看依据或撤销。',
            'Used in future sessions. Originals remain searchable. Expand for evidence or undo.',
          )
        : !hasAutoRoles
          ? tr(
              '当前范围没有已应用的自动优化记录，可切换上方范围查看或前往功能开关重新授权。',
              'No automatic optimizations in this scope. Switch scopes above or review Features.',
            )
          : state.queue.pending
            ? tr(
                '后台自动处理中，完成后会在这里显示。',
                'Processing in the background. Results will appear here.',
              )
            : tr(
                '没有已应用的优化。新增或修改符合条件的记忆后，会自动处理。',
                'No optimizations yet. Eligible new or edited memories are processed automatically.',
              )
      for (const item of items) {
        const { id, kind, detail, source, peer } = item
        const box = add(list, 'details', '')
        box.dataset.id = String(id)
        box.open = expanded.has(String(id))
        const title = add(box, 'summary', '')
        add(title, 'span', types[kind]).className = 'ai-tag active'
        add(title, 'b', item.title + (source === peer ? '' : ' · ' + item.other))
        add(title, 'time', kind === 'score' ? detail.rule + ' → ' + detail.value : date(item.at))
        add(box, 'time', date(item.at) + ' · ' + source + (source !== peer ? ' / ' + peer : ''))
        if (kind === 'summary') {
          add(box, 'p', detail.summary)
          add(
            box,
            'strong',
            detail.verified
              ? tr('引文与 Decision 复核通过', 'Verified with Decision')
              : tr('摘自原文完整句子', 'Verbatim sentences'),
          )
          for (const e of detail.evidence)
            add(box, 'time', (e.id === 'A' ? source : peer) + ' · ' + e.quote)
        } else {
          const why = {
            score: tr(
              '规则分占 70%，模型分占 30%。手动评分优先。',
              '70% local rules and 30% model rating. Manual scores win.',
            ),
            duplicate:
              tr('会话中折叠重复项，保留 ', 'Folded the duplicate in context. Kept ') + peer,
            supersedes:
              tr(
                '较新的原文明确表示替代，优先使用 ',
                'The newer source indicates a replacement. Prefer ',
              ) + peer,
            conflict: tr(
              '两条说法有分歧，保留原文并在会话中提示。',
              'Both sources remain with a conflict notice.',
            ),
          }
          add(box, 'p', why[kind])
          add(
            box,
            'time',
            tr('模型置信度 ', 'Confidence ') + Math.round(detail.confidence * 100) + '%',
          )
        }
        button(group(box), tr('撤销这项优化', 'Undo optimization'), () =>
          ask(
            tr('撤销自动优化', 'Undo automatic optimization'),
            item.title +
              ' · ' +
              tr(
                '保留原文，在来源更新前不再应用这项优化。',
                'Keep the originals. Skip this optimization until the sources change.',
              ),
            action('undoAuto', { id }),
          ),
        )
      }
    }
    pendingLoads.push(records(0, data))
    refreshRecords = async (state) => {
      if (at === 0 && !list.querySelector('details[open]')) await records(0, state, true)
    }
  }
  watchQueue(ctx, data, panel, async (state) => {
    updateMetrics(state)
    await refreshRecords?.(state)
  })
  if (hasLocalHistory) {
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
  } else if (!hasAutoRoles && !hasAutoHistory && data.hasScopedHistory) {
    const empty = add(panel, 'article', '')
    add(
      empty,
      'p',
      tr('当前范围（', 'No accepted changes in ') +
        scope +
        tr('）没有已确认的变更，可切换上方范围查看其他项目的历史记录。', '. Switch scopes above to view other projects.'),
    )
  }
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
      // Changing either source clears the result container while a request may still be in flight.
      if (!box.contains(pending)) {
        if (draft.ticket) await call('discard', { revision, ticket: draft.ticket })
        return
      }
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
        (draft.manual
          ? tr(
              '仅核对了原文引用和数字，未启用 Decision，草稿仅供预览。',
              'Only local quote and number checks ran. Preview only without Decision.',
            )
          : tr('仍有疑点，无法保存。', 'Unverified. Saving is disabled.')) +
          draft.unresolved.join(' '),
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

  if (enabled.includes('chat')) {
    const composer = add(add(panel, 'article', ''), 'details', '')
    composer.className = 'ai-extra'
    add(
      composer,
      'summary',
      tr('可选工具 · 手动组合两条记忆', 'Optional · Combine two sources manually'),
    )
    add(
      composer,
      'time',
      enabled.includes('decision')
        ? tr(
            '将两条已授权记忆的标题、描述和正文发给 Chat 生成草稿，再将来源、草稿和引文发给 Decision。各调用最多 1 次，复核通过后可单独保存。',
            'Send both authorized titles, descriptions and bodies to Chat, then the sources, draft and quotes to Decision. Up to one call each. Verified drafts can be saved separately.',
          )
        : tr(
            '将两条已授权记忆的标题、描述和正文发给 Chat。调用 1 次，仅生成预览，不写入记忆库。',
            'Send both authorized titles, descriptions and bodies to Chat. One call for a preview. No changes are saved.',
          ),
    )
    const fields = group(composer, 'ai-fields sources')
    const tools = group(composer)
    const result = group(composer, 'ai-draft')
    const picks = []
    const draft = button(
      tools,
      tr('生成摘要', 'Generate draft'),
      () =>
        run(async () => {
          draft.disabled = true
          try {
            await showDraft(result, { ref: picks[0].ref, peer: picks[1].ref })
          } finally {
            sync()
          }
        }),
      true,
    )
    const hint = add(tools, 'time', '')
    function sync(loading = false) {
      draft.disabled = loading || !picks[0] || !picks[1] || picks[0].ref.pk === picks[1].ref.pk
      hint.textContent = loading
        ? tr('正在加载可选记忆…', 'Loading eligible records…')
        : draft.disabled
          ? tr(
              '请选两条不同的记忆。仅最近 50 个匹配项可选。',
              'Choose different records. Showing up to 50 matches each.',
            )
          : ''
    }
    sync(true)
    const loadSources = async () => {
      picks.length = 0
      fields.replaceChildren()
      result.replaceChildren()
      sync(true)
      try {
        const initial = await call('sources', { revision })
        if (!composer.isConnected) return
        fields.replaceChildren()
        for (const [i, id] of ['A', 'B'].entries()) {
          const col = group(fields, 'editor')
          const lookup = group(col, 'ai-filter')
          const query = input(lookup, tr('来源 ', 'Source ') + id, 'search', '', {
            maxLength: 200,
            placeholder: tr('搜索已授权的记忆', 'Find eligible records'),
          })
          const pick = add(col, 'select', '')
          pick.setAttribute('aria-label', tr('选择记忆 ', 'Select source ') + id)
          const text = add(col, 'time', '')
          function populate({ items }) {
            pick.replaceChildren()
            if (!items.length)
              pick.add(
                new Option(tr('无可用记忆，请检查历史授权', 'No match. Review history grants.'), ''),
              )
            items.forEach((item, j) =>
              pick.add(new Option(item.title + ' · ' + item.ref.id, String(j))),
            )
            pick.disabled = !items.length
            pick.onchange = () => {
              picks[i] = items[pick.selectedIndex]
              text.textContent = picks[i]?.excerpt || ''
              result.replaceChildren()
              sync(false)
            }
            pick.onchange()
          }
          const search = () =>
            run(async () => populate(await call('sources', { revision, query: query.value })))
          button(lookup, tr('筛选', 'Filter'), search)
          query.onkeydown = (e) => {
            if (e.key === 'Enter' && !e.isComposing) search()
          }
          populate(initial)
          if (i && initial.items.length > 1) {
            pick.selectedIndex = 1
            pick.onchange()
          }
        }
      } catch (err) {
        if ((err?.status || Number(err?.message)) === 401) throw err
        if (err?.name === 'AbortError' || !composer.isConnected) return
        fields.replaceChildren()
        add(
          fields,
          'p',
          tr('加载可选记忆失败，请重试。', 'Failed to load eligible sources. Please retry.'),
        ).className = 'signal'
        button(fields, tr('重试加载来源', 'Retry loading sources'), () => run(loadSources))
        sync(false)
      }
    }
    pendingLoads.push(loadSources())
  }
  if (!enabled.includes('decision')) {
    await Promise.all(pendingLoads)
    return
  }
  const manual = add(add(panel, 'article', ''), 'details', '')
  manual.className = 'ai-extra'
  add(manual, 'summary', tr('判断详情与手动调整', 'Decision details and overrides'))
  const review = group(manual, 'ai-review')
  const page = async (offset) => {
    const { items, total } = await call('review', { offset, limit: 10 })
    review.replaceChildren()
    const heading = group(review, 'row')
    add(heading, 'h2', tr('判断详情', 'Decisions') + ' · ' + total)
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
        item.title +
          ' · ' +
          (item.automatic != null
            ? tr('自动评分 ', 'Automatic score ') + item.automatic
            : tr('建议分 ', 'Score ') + item.suggested),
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
      else if (item.automatic != null)
        add(section, 'time', tr('评分已自动生效。', 'Score applied automatically.'))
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
        if (enabled.includes('chat') && pair.canDraft && !item.truncated && !pair.truncated) {
          add(
            section,
            'time',
            tr(
              '生成会把两条来源发给 Chat，再将来源、草稿和引文发给 Decision，各最多调用 1 次。',
              'Drafting sends both sources to Chat and the sources, draft and quotes to Decision. Up to one call each.',
            ),
          )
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
  pendingLoads.push(page(0))
  await Promise.all(pendingLoads)
}
