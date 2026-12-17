// Local, explainable signals only. These are ranking hints, never deletion criteria.
export const DAY = 86_400_000

export function priorityHint(row) {
  const text = [row.title, row.description, row.body].join('\n')
  if (
    /临时|暂时|仅本次|这一次|今天|一次性|试验用|\b(temporary|today only|one[- ]off|just this time)\b/iu.test(
      text,
    )
  )
    return 'temporary'
  if (
    /始终|长期|务必|必须|禁止|不允许|偏好|默认|一直|永远|优先|\b(always|must|never|prefer|default|permanent)\b/iu.test(
      text,
    )
  )
    return 'durable'
  return 'normal'
}

// Only a manual or accepted score is fixed. Keep the model's 0–4 rating
// separate from the time-dependent rule component until the instant of use.
export function combinedScore(rule, rating) {
  return rating == null ? rule : Math.round(rule * 0.7 + rating * 7.5)
}

export function importance(row, now) {
  const age = Math.max(0, now - row.updated_at)
  const fresh = age < 7 * DAY ? 15 : age < 30 * DAY ? 10 : age < 90 * DAY ? 5 : 0
  const signal = row.priority_hint === 'durable' ? 30 : row.priority_hint === 'temporary' ? -20 : 0
  return {
    score: row.manual_score ?? 45 + fresh + signal,
    manualScore: row.manual_score,
    hint: row.priority_hint,
    fresh,
    signal,
    protected: Boolean(row.is_protected),
  }
}

// Preserve punctuation, case, numbers and whitespace for automatic identity.
export const contentKey = (row) => JSON.stringify([row.title, row.description, row.body])
export const reference = (row) => ({ id: row.id, pk: row.pk, version: row.version })
export function describe(row, now) {
  return {
    ref: reference(row),
    id: row.id,
    title: row.title,
    description: row.description,
    body: row.body,
    agent: row.agent_id,
    session: row.session_id,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
    archivedAt: row.archived_at,
    reason: row.archive_reason,
    mergedInto: row.parent_id ?? null,
    ...importance(row, now),
  }
}

// Only compare explicit assertions with matching subjects. Keep conditional
// and time qualifiers in the key. Never treat a vector match as proof.
const normalize = (text) => text.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ')
const negation =
  /禁止|不能|不(?:要|允许|可以|可|应该|应|得|需要|再)?|勿|避免|\b(?:never|(?:do|does|did|must|should|can|will|would|may|need) not|(?:don|doesn|didn|mustn|shouldn|can|won|wouldn|needn)['’]t|cannot|not|avoid)\b/iu
const positive =
  /务必|必须|应该|应当|总是|始终|允许|可以|需要|优先|默认|\b(?:must|always|should|prefer|allow|can|will|would|may)\b/iu
const polarity = new RegExp('(?:' + negation.source + '|' + positive.source + ')\\s*', 'iu')
const opposite = /^(.*?)(开启|启用|打开|关闭|禁用|停用|\benable\b|\bdisable\b)(.*)$/iu
const assignment = /^(.{1,72}?)(?:设置为|设为|改为|默认为|为|是|:|=|\bis\b)\s*(.{1,64})$/iu
const choice = /^(.*?)(默认使用|默认采用|首选|优先使用|\bdefault to\b|\bprefer\b)\s*(.{1,64})$/iu
const conditional =
  /如果|仅当|当.+时|仅限|除非|以前|之前|之后|现在|今天|明天|昨天|临时|测试环境|生产环境|开发环境|\b(if|when|unless|before|after|today|yesterday|temporary|production|staging)\b/iu

export function facts(row) {
  const result = new Map()
  const title = normalize(row.title)
  const context = [title, normalize(row.description)].filter((s) => conditional.test(s)).join(' · ')
  function put(key, value, kind) {
    if (key.length > 1 && value) result.set(kind + '|' + key, { kind, key, value })
  }
  for (const field of [row.title, row.description, row.body]) {
    for (const raw of field.split(/[。！？!?\n;；]+/u).slice(0, 32)) {
      const line = normalize(raw).replace(/\.$/u, '')
      if (!line || line.length > 240) continue
      // Leave conditions in the assertion so matching environments can still disagree.
      const subject = context ? context + ' · ' : ''
      const base = line.replace(polarity, '').trim()
      const negative = negation.test(line)
      if (base.length >= 2) put(subject + base, negative ? 'negative' : 'positive', 'polarity')
      const toggle = base.match(opposite)
      if (toggle) {
        const off = /关闭|禁用|停用|disable/u.test(toggle[2])
        put(subject + (toggle[1] + toggle[3]).trim(), off !== negative ? 'off' : 'on', 'toggle')
      }
      const pair = line.match(assignment)
      if (pair && !/^[a-z][a-z\d+.-]*:\/\//iu.test(line))
        put(subject + pair[1].trim(), pair[2].trim(), 'value')
      const value = line.match(choice)
      if (value && !negation.test(line))
        put(subject + (value[1].trim() || title), value[3].trim(), 'value')
      if (
        field !== row.title &&
        /\d/.test(line) &&
        !conditional.test(line) &&
        !/\d{4}[-年/]/.test(line)
      ) {
        const key = line.replace(/\d+(?:\.\d+)?/g, '#')
        if (
          key.replace(/[^\p{L}]/gu, '').length >= 2 &&
          /#\s*(?:毫秒|秒|分钟|小时|天|次|条|个|%|ms\b|seconds?\b|minutes?\b|hours?\b|days?\b)|端口|超时|间隔|上限|下限|\b(?:port|timeout|interval|limit)\b/iu.test(
            key,
          )
        )
          put(subject + key, line.match(/\d+(?:\.\d+)?/g).join(', '), 'number')
      }
    }
  }
  return result
}

export function conflict(left, right) {
  for (const [key, a] of left) {
    const b = right.get(key)
    if (b && a.value !== b.value) return { kind: a.kind, key: a.key, left: a.value, right: b.value }
  }
  return null
}

export function riskyDifference(a, b) {
  const signature = (row) =>
    [row.title, row.description, row.body].map((text) => [
      negation.test(text),
      conditional.test(text) ? normalize(text) : null,
      text.match(/\d+(?:\.\d+)?/g),
    ])
  return JSON.stringify(signature(a)) !== JSON.stringify(signature(b))
}
