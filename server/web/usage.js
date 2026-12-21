// Planning examples, not a provider tokenizer. History volumes come from
// the same scope and job filters as backfill. No user text reaches this module.
const guide = { memory: 200, query: 20, draft: 300, generation: 180, verification: 170 }

export function estimateUsage(roles, { writes = 0, searches = 0, history = null } = {}) {
  const enabled = new Set(roles)
  if (!enabled.has('embedding')) return {}
  const batch = history ?? {
    eligible: writes,
    embedding: writes,
    chat: writes,
    embeddingInput: writes * guide.memory,
    decisionInput: writes * guide.memory,
    chatInput: writes * guide.memory,
  }
  const queries = history ? 0 : searches
  const savedDecision = batch.saved?.decision
  const savedChat = enabled.has('decision') ? batch.saved?.verified : batch.saved?.chat
  const decisions = batch.eligible - (savedDecision?.calls ?? 0)
  const summaries = enabled.has('chat') ? batch.chat - (savedChat?.calls ?? 0) : 0
  const checks = enabled.has('decision') ? summaries : 0
  const peers = history ? Math.min(3, Math.max(0, batch.eligible - 1)) : 3
  const sources = history && batch.chat < 2 ? 1 : 2
  const sourceInput = (batch.chatInput - (savedChat?.input ?? 0)) * sources
  // Approximate the question scaffolding of judgmentRequest, plus a candidate
  // block per peer. The verification model also receives the draft and quotes.
  const estimates = {
    embedding: {
      calls: batch.embedding + queries,
      input: batch.embeddingInput + queries * guide.query,
    },
    rerank: { calls: queries, input: queries * (guide.query + 8 * guide.memory) },
    decision: {
      calls: decisions + checks,
      input:
        (batch.decisionInput - (savedDecision?.input ?? 0)) * (1 + peers) +
        decisions * (150 + 285 * peers) +
        (checks ? sourceInput + checks * (guide.verification + guide.draft) : 0),
    },
    chat: {
      calls: summaries,
      input: sourceInput + summaries * guide.generation,
      output: summaries * guide.draft,
    },
  }
  return Object.fromEntries(Object.entries(estimates).filter(([role]) => enabled.has(role)))
}

export function usagePreview(ctx, parent, data, labels) {
  const { add, group, tr, input } = ctx
  const box = group(parent, 'ai-forecast')
  const heading = group(box, 'row')
  add(heading, 'b', tr('用量预估', 'Usage estimate'))
  add(heading, 'time', tr('本地计算', 'Calculated locally'))
  const inputs = group(box, 'ai-volume editor')
  const make = (cn, en, n) =>
    input(inputs, tr(cn, en), 'number', n, { min: 0, max: 1000000, step: 1, required: true })
  const writes = make('每日新增或修改', 'Writes per day', 10)
  const searches = make('每日搜索', 'Searches per day', 30)
  const results = group(box, 'ai-estimate-results')
  results.setAttribute('aria-live', 'polite')
  const method = add(box, 'details', '')
  add(method, 'summary', tr('估算依据与额外调用', 'Assumptions and extra calls'))
  for (const note of [
    tr(
      '每日数字可改，仅供试算，不会保存为限额。每条记忆按 200 个输入 Token、每次搜索按 20 个估算。按每次搜索都触发重排、每条符合条件的记忆都生成摘要计算。',
      'Edit daily volumes to try a scenario. These are not quotas. Allow 200 input tokens per memory and 20 per query. Assume each eligible search reranks and each eligible entry generates a summary.',
    ),
    tr(
      '补建按全库实际文本长度粗估，每个非 ASCII 字符计 1 Token，每 4 个 ASCII 字符计 1 Token。重排按 8 个候选，整理最多 3 个候选，摘要最多 2 个来源，取同类平均长度。',
      'Backfill uses local text lengths across all scopes, counting roughly one token per non-ASCII character or four ASCII characters. Use 8 rerank candidates, up to 3 decision peers and up to 2 summary sources of average length.',
    ),
    tr(
      '计入估算的提示词和复核引文。Chat 每次输出约 300 Token，请求上限 1,600。配对、复用已有结果和跳过会减少调用。测试每次 1 次，手动组合另用 Chat 1 次，启用 Decision 时最多再复核 1 次。',
      'Includes estimated prompts and verification quotes. Chat assumes 300 output tokens per call, with a 1,600-token request limit. Pairing, reuse and skips can reduce calls. Each test uses one call. Manual drafts add one Chat call and up to one enabled Decision check.',
    ),
  ])
    add(method, 'time', note)
  const fmt = (n) => n.toLocaleString('en-US')
  const amount = (item) =>
    fmt(item.calls) +
    tr(' 次，约 ', ' calls, about ') +
    fmt(item.input + (item.output || 0)) +
    ' Token'
  const byRole = new Map()
  let selected = [],
    include = false,
    confirmation = ''
  const render = () => {
    byRole.clear()
    results.replaceChildren()
    if (![writes, searches].every((field) => field.validity.valid)) {
      confirmation = ''
      add(
        results,
        'time',
        tr('请填入 0 到 1,000,000 的整数。', 'Use whole numbers from 0 to 1,000,000.'),
      ).className = 'signal'
      return
    }
    const volumes = { writes: writes.valueAsNumber, searches: searches.valueAsNumber }
    const daily = estimateUsage(selected, volumes)
    const history = include ? estimateUsage(selected, { history: data.backfillEstimate }) : null
    const table = add(results, 'table', '')
    const header = add(add(table, 'thead', ''), 'tr', '')
    add(header, 'th', tr('模型', 'Model'))
    add(header, 'th', tr('每日示例', 'Daily example'))
    if (history) add(header, 'th', tr('补建一次', 'Backfill'))
    const body = add(table, 'tbody', '')
    const total = { calls: 0, input: 0, output: 0 }
    const initial = { ...total }
    const risks = []
    const cell = (row, item, sum) => {
      const td = add(row, 'td', '')
      add(td, 'b', fmt(item.calls) + tr(' 次', ' calls'))
      add(td, 'time', '≈ ' + fmt(item.input + (item.output || 0)))
      if (sum) {
        sum.calls += item.calls
        sum.input += item.input
        sum.output += item.output || 0
      }
    }
    for (const role of selected) {
      const row = add(body, 'tr', '')
      const name = add(row, 'th', labels[role])
      const limit = data.models.find((m) => m.role === role).limit
      const remaining = Math.max(0, limit - (data.usage.find((u) => u.role === role)?.calls || 0))
      add(name, 'time', tr('今余 ', 'Left ') + fmt(remaining) + tr(' 次', ''))
      cell(row, daily[role], total)
      if (history) cell(row, history[role], initial)
      byRole.set(
        role,
        tr('每日示例 ', 'Daily example ') +
          amount(daily[role]) +
          (history ? tr(' · 补建 ', ' · Backfill ') + amount(history[role]) : ''),
      )
      if (daily[role].calls + (history?.[role].calls || 0) > remaining) risks.push(labels[role])
    }
    const foot = add(add(table, 'tfoot', ''), 'tr', '')
    add(foot, 'th', tr('合计', 'Total'))
    cell(foot, total)
    if (history) cell(foot, initial)
    add(
      results,
      'time',
      tr(
        '上行为调用次数，下行为估算 Token（输入与输出合计）。未计重试、已有队列及手动操作。费用以服务商账单为准。',
        'Calls above, estimated input + output tokens below. Excludes retries, existing jobs and manual actions. Check provider billing for costs.',
      ),
    )
    const caution = risks.length
      ? risks.join(tr('、', ', ')) +
        tr(
          ' 的预计需求可能超过今日剩余额度。后台任务可跨日，搜索可能降级。',
          ' may exceed the remaining quota today. Jobs can roll over and searches may fall back.',
        )
      : ''
    if (caution) add(results, 'time', caution).className = 'signal'
    confirmation = [
      tr('每日示例（写入 ', 'Daily example (writes ') +
        fmt(volumes.writes) +
        tr('，搜索 ', ', searches ') +
        fmt(volumes.searches) +
        tr('） ', ') ') +
        amount(total),
      history
        ? tr('一次性补建 ', 'One-time backfill ') + amount(initial)
        : tr('不补建历史。', 'No history backfill.'),
      tr(
        '未计重试、已有任务及手动操作，实际费用以供应商账单为准。',
        'Excludes retries, existing work and manual actions. Provider charges may differ.',
      ),
      caution,
    ]
      .filter(Boolean)
      .join('\n')
  }
  writes.oninput = searches.oninput = render
  return {
    forRole: (role) => byRole.get(role),
    update(roles, fill) {
      selected = roles
      include = fill
      box.hidden = !selected.length
      if (!box.hidden) render()
    },
    summary() {
      if (!confirmation) {
        if (writes.reportValidity()) searches.reportValidity()
      }
      return confirmation
    },
  }
}
