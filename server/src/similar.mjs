import { cosineSimilarity, decodeVector } from './embeddings.mjs'

function grams(text) {
  const chars = Array.from(text.normalize('NFKC').toLowerCase().replace(/\s+/gu, ''))
  const pairs = new Set()
  for (let i = 1; i < chars.length; i++) pairs.add(chars[i - 1] + chars[i])
  return pairs
}

function dice(a, b) {
  if (!a.size || !b.size) return 0
  let shared = 0
  for (const pair of b) if (a.has(pair)) shared++
  return (2 * shared) / (a.size + b.size)
}

const text = (row) => [row.title, row.description, row.body].join('\n')

// Eligibility must be symmetric and independent of the top ten suggestions.
export function closeText(a, b) {
  const left = grams(text(a))
  const right = grams(text(b))
  return Math.min(left.size, right.size) >= 5 && dice(left, right) >= 0.8
}

// Compare only existing data. No embedding request or writes during inspection.
export function similarItems(db, source, client) {
  const vector =
    client?.enabled &&
    (!client.scoped || (!source.is_protected && client.allowed(source))) &&
    source.embedding_model === client.model &&
    source.embedding_version === source.version
      ? decodeVector(source.embedding)
      : null
  const compatible = vector && (!client.dimensions || client.dimensions === vector.length)
  const original = text(source)
  const pairs = grams(original)
  const items = []
  for (const row of db.searchCandidates(
    source.scope_key,
    compatible ? client.model : null,
    compatible ? vector.length : 0,
  )) {
    if (row.pk === source.pk) continue
    const exact =
      row.title === source.title &&
      row.description === source.description &&
      row.body === source.body
    const overlap = exact ? 1 : dice(pairs, grams(text(row)))
    const cosine =
      compatible &&
      row.vector &&
      (!client.scoped || (row.allowed && !row.is_protected && (!client.allowed || client.allowed(row))))
        ? cosineSimilarity(vector, row.vector)
        : null
    if (!exact && !(pairs.size >= 5 && overlap >= 0.8) && !(cosine >= 0.93)) continue
    items.push({
      id: row.id,
      ref: { id: row.id, pk: row.pk, version: row.version },
      title: row.title,
      exact,
      overlap,
      cosine,
    })
    items.sort(
      (a, b) =>
        Number(b.exact) - Number(a.exact) ||
        Math.max(b.overlap, b.cosine ?? 0) - Math.max(a.overlap, a.cosine ?? 0),
    )
    if (items.length > 10) items.pop()
  }
  return items
}
