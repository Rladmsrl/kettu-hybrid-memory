// Deterministic data for integration tests only. Never contacts a provider.
export const modelEnv = {
  AI_BASE_URL: 'https://demo.invalid/v1',
  AI_API_KEY: 'dummy-key',
  AI_RERANK_URL: 'https://demo.invalid/v1/reranks',
}
export const scope = { layer: 'global' }
export const samples = [
  {
    id: 'release-wed',
    scope,
    draft: { title: '生产发布计划', body: '生产项目每周三发布，发布前需要备份。' },
  },
  {
    id: 'release-fri',
    scope,
    draft: { title: '生产发布计划更新', body: '生产项目改为每周五发布，发布前需要备份。' },
  },
]
export function mockModels(url, init) {
  const req = JSON.parse(init.body)
  const json = (obj) => Response.json({ model: req.model, usage: { input_tokens: 20 }, ...obj })
  if (url.endsWith('/embeddings')) return json({ data: [{ index: 0, embedding: [1, 0.5, 0] }] })
  if (url.endsWith('/reranks'))
    return json({
      results: req.documents
        .map((_, index) => ({ index, relevance_score: (index + 1) / req.documents.length }))
        .reverse(),
    })
  if (url.endsWith('/chat/completions')) {
    const state = JSON.parse(req.messages[1].content)
    const facts = Object.entries(state).map(([id, v]) => {
      const quote = v.split('\n').at(-1)
      return { text: quote, evidence: [{ id, quote }] }
    })
    return json({ choices: [{ message: { content: JSON.stringify({ facts, unresolved: [] }) } }] })
  }
  if (!url.endsWith('/systemone')) throw Error('Unexpected request')
  const answers = {}
  for (const [id, { type, criteria }] of Object.entries(req.questions)) {
    if (type === 'noul') {
      answers[id] = { type, noul: 0.98 }
      continue
    }
    const choice = type === 'score' ? '3' : id === 'time' ? 'effective' : 'supersedes'
    const probabilities = Object.fromEntries(
      Object.keys(criteria).map((k) => [k, Number(k === choice)]),
    )
    answers[id] = {
      type,
      confidence: 0.94,
      probabilities,
      ...(type === 'score' ? { score: 3 } : { choice }),
    }
  }
  return json({ answers })
}
