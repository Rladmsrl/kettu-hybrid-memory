import assert from 'node:assert/strict'
import test from 'node:test'
import { MemoryDatabase } from '../src/db.mjs'
import { HybridMemoryService } from '../src/service.mjs'
import { createEmbeddingClient } from '../src/embeddings.mjs'

const day = 86400000
const scope = { layer: 'project', projectKey: '雨燕' }
const other = { layer: 'bot', botId: '雨燕' }

function fixture(t) {
  const db = new MemoryDatabase(':memory:')
  t.after(() => db.close())
  let time = 1800000000000
  const service = new HybridMemoryService({
    db,
    now: () => time,
    config: { trashRetentionDays: 1 },
    embeddings: createEmbeddingClient({}, { embedFn: () => [1, 0] }),
  })
  const add = async (id, body = '默认使用深色主题', params = {}) => {
    const created = await service.create({
      id,
      scope,
      draft: { title: '界面偏好', body },
      ...params,
    })
    assert.equal(created.ok, true)
  }
  const call = (action, params = {}) => service.manage(action, { scope, ...params })
  const info = (id) => call('info', { id }).item
  const edit = (id, changes) => call('edit', { ref: info(id).ref, changes })
  const enable = (patch) => {
    const policy = { ...call('settings').policy, ...patch }
    const { proof } = call('preview', { policy })
    return call('save', { policy, proof })
  }
  return {
    service,
    db,
    add,
    call,
    info,
    edit,
    enable,
    now: () => time,
    advance: (n) => {
      time += n
    },
  }
}

test('exact duplicates merge only on opt-in, survive as reversible records and stay scoped', async (t) => {
  const { service, db, add, call, info, enable } = fixture(t)
  await add('a')
  await add('b')
  await add('c', '默认使用浅色主题')
  await add('b', undefined, { scope: other })
  service.maintain()
  assert.equal(service.getStatus().counts.project, 3)
  const policy = { ...call('settings').policy, autoMerge: true }
  const preview = call('preview', { policy })
  assert.equal(preview.counts.merge, 1)
  assert.equal(service.getStatus().counts.project, 3)
  enable({ autoMerge: true })
  service.maintain()
  service.maintain()
  const list = call('archives').items
  assert.equal(list.length, 1)
  assert.equal(list[0].reason, 'merge')
  assert.equal(info(list[0].mergedInto).members.length, 1)
  assert.equal(service.get({ scope, id: list[0].id }), null)
  assert.equal(service.get({ scope: other, id: 'b' }).id, 'b')
  assert.equal(db.searchFts('project:雨燕', '深色').length, 1)
  assert.equal(service.getSessionContext({ scope }).total, 2)
  assert.equal((await service.list({ scope, query: 'anything' })).total, 2)
  assert.equal(service.getStatus().embeddedCount, 3)
  assert.equal(service.getStatus().trashCount, 0)
  assert.equal(call('settings').events.filter((e) => e.action === 'merge').length, 1)
  call('restore', { ref: list[0].ref })
  assert.throws(() => call('restore', { ref: list[0].ref }), { status: 409 })
  service.maintain()
  assert.equal(service.getStatus().counts.project, 3)
  assert.equal(info(list[0].id).protected, true)
  assert.equal(db.searchFts('project:雨燕', '深色').length, 2)
})

test('importance favors durable facts, supports corrections, protection and disabling', async (t) => {
  const { service, call, info, add, edit, advance, enable } = fixture(t)
  await add('a', '始终使用深色主题')
  advance(45 * day)
  await add('b', '临时使用浅色主题')
  const first = () => service.getSessionContext({ scope }).entries[0].id
  assert.ok(info('a').score > info('b').score)
  assert.equal(first(), 'a')
  edit('b', { score: 99 })
  assert.equal(first(), 'b')
  edit('a', { protected: true })
  assert.equal(first(), 'a')
  assert.equal(service.getSessionContext({ scope, maxBytes: 2 }).entries.length, 0)
  enable({ ranking: false })
  assert.equal(first(), 'b')
  edit('b', { score: null })
  assert.equal(info('b').manualScore, null)
  assert.throws(() => edit('a', { score: -1 }), { status: 400 })
  assert.throws(() => call('archive', { ref: info('a').ref }), { status: 409 })
})

test('conflicts show both sources, reject merge, support dismissal until text changes', async (t) => {
  const { service, call, info, add } = fixture(t)
  await add('a', '必须使用深色主题', { source: { agentId: 'user' } })
  await add('b', '禁止使用深色主题', { source: { agentId: 'assistant' } })
  const pairs = call('review').items
  assert.equal(pairs.length, 1)
  assert.equal(pairs[0].kind, 'conflict')
  const action = { ref: info('a').ref, peer: info('b').ref }
  assert.throws(() => call('merge', action), { status: 409 })
  call('ignore', action)
  assert.equal(call('review').items.length, 0)
  await service.update({ scope, id: 'a', draft: { title: '界面偏好', body: '应该使用深色主题' } })
  assert.equal(call('review').items[0].kind, 'conflict')
  assert.throws(() => call('ignore', action), { status: 409 })
  assert.equal(service.getStatus().counts.project, 2)
})

test('archive, then separately authorized cleanup, never expires via the ordinary trash sweep', async (t) => {
  const { add, edit, call, info, service, enable, now, advance, db } = fixture(t)
  await add('a')
  await add('b')
  await add('c', undefined, { scope: other })
  edit('a', { expiresAt: now() + day })
  edit('b', { expiresAt: now() + day, protected: true })
  enable({ autoArchive: true })
  advance(day - 1)
  service.maintain()
  assert.equal(call('archives').total, 0)
  advance(1)
  service.maintain()
  const archived = call('archives', { query: '深色' }).items[0]
  assert.equal(archived.id, 'a')
  assert.equal(archived.reason, 'expired')
  assert.equal(service.get({ scope, id: 'a' }), null)
  assert.equal((await service.update({ scope, id: 'a', draft: { title: 'oops' } })).ok, false)
  assert.equal(
    (await service.importEntries([{ scope, id: 'a', title: 'oops' }], { overwrite: true })).skipped,
    1,
  )
  assert.equal(
    service.exportEntries().some((x) => x.id === 'a'),
    false,
  )
  advance(30 * day)
  service.maintain()
  assert.equal(service.listTrash().length, 0)
  enable({ autoCleanup: true, cleanupDays: 30 })
  service.maintain()
  const item = service.listTrash()[0]
  assert.equal(item.entry.id, 'a')
  advance(90 * day)
  service.purgeExpiredTrash()
  assert.equal(service.listTrash().length, 1)
  service.restoreTrash(item)
  service.maintain()
  assert.ok(info('a').protected)
  assert.equal(info('a').expiresAt, null)
  assert.equal(service.getStatus().counts.project, 2)
  assert.equal(db.searchFts('project:雨燕', '深色').length, 2)
  assert.equal(db.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
})

test('stale preview and cross-scope or replaced identities cannot act', async (t) => {
  const { service, call, add, info, edit } = fixture(t)
  await add('a')
  await add('b')
  await add('a', undefined, { scope: other })
  const policy = { ...call('settings').policy, autoMerge: true }
  const { proof } = call('preview', { policy })
  const ref = info('a').ref
  assert.throws(() => call('archive', { scope: other, ref }), { status: 409 })
  edit('a', { protected: true })
  assert.throws(() => call('save', { policy, proof }), { status: 409 })
  assert.throws(() => call('archive', { ref }), { status: 409 })
  const old = info('b').ref
  service.delete({ scope, id: 'b' })
  service.purgeTrash(service.listTrash()[0])
  await add('b')
  assert.throws(() => call('archive', { ref: old }), { status: 409 })
  assert.throws(() => call('preview', { policy: { ...policy, cleanupDays: 0 } }), { status: 400 })
})

test('manual near-merge keeps sources, full text and original revision history', async (t) => {
  const { service, call, add, info, enable, edit } = fixture(t)
  await add('a', '默认使用中文撰写提交说明，并列出验证步骤。')
  await add('b', '默认使用中文撰写提交说明，并列出验证步骤！', {
    source: { agentId: 'bot', sessionId: 'origin' },
  })
  const pair = { ref: info('a').ref, peer: info('b').ref }
  enable({ autoMerge: true })
  service.maintain()
  assert.equal(call('archives').total, 0)
  assert.equal(call('compare', pair).canMerge, true)
  call('merge', pair)
  const archived = call('archives').items[0]
  assert.equal(archived.session, 'origin')
  assert.equal(archived.body, '默认使用中文撰写提交说明，并列出验证步骤！')
  assert.equal(info('a').members[0].agent, 'bot')
  assert.equal(service.listRevisions({ scopeKey: 'project:雨燕', id: 'b' }).length, 1)
  call('restore', { ref: archived.ref })
  assert.equal(info('a').members.length, 0)
  assert.equal(info('b').body, archived.body)
  assert.throws(() => call('merge', { ref: info('a').ref, peer: info('b').ref }), { status: 409 })
  edit('b', { protected: false })
  await add('c', '默认使用中文撰写提交说明，并列出验证步骤。')
  await add('d', '默认使用中文撰写提交说明，并列出验证步骤。')
  call('ignore', { ref: info('a').ref, peer: info('c').ref })
  service.maintain()
  assert.equal(call('archives').total, 0)
})

test('conflict evidence on explicit assertions and controls with different qualifiers', async () => {
  const { facts, conflict } = await import('../src/rules.mjs')
  const positives = [
    ['必须开启通知', '禁止开启通知'],
    ['默认使用深色主题', '默认使用浅色主题'],
    ['端口设为 8787', '端口设为 18787'],
    ['每次等待 10 秒', '每次等待 20 秒'],
    ['启用调试日志', '关闭调试日志'],
    ['Always send summaries', 'Never send summaries'],
    ['Enable telemetry', 'Disable telemetry'],
    ['Default locale is en', 'Default locale is zh'],
    ['如果登录成功，必须发送通知', '如果登录成功，禁止发送通知'],
    ['生产环境端口为 8000', '生产环境端口为 9000'],
    ['不需要发送邮件', '需要发送邮件'],
    ['用户喜欢咖啡', '用户不喜欢咖啡'],
  ]
  const controls = [
    ['今天必须发通知', '明天禁止发通知'],
    ['如果登录成功，必须发送通知', '如果登录失败，禁止发送通知'],
    ['生产环境端口为 8000', '测试环境端口为 9000'],
    ['今天端口设为 8787', '端口设为 18787'],
    ['临时开启日志', '必须关闭日志'],
    ['之前使用深色主题', '现在使用浅色主题'],
    ['端口为 8080', '端口为 8080'],
    ['端口为 8080', '超时为 30 秒'],
    ['https://example.org', 'https://example.com'],
    ['项目 1', '项目 2'],
    ['文档 51', '文档 65', '项目 1', '项目 2'],
    ['禁止开启通知', '关闭通知'],
    ['If offline, never upload', 'If online, always upload'],
    ['会议在 2026-01-01', '会议在 2026-01-02'],
    ['必须使用深色主题', '禁止使用深色主题', '测试环境', '生产环境'],
  ]
  const check = ([a, b, x = '偏好', y = x]) => {
    const get = (title, body) => facts({ title, body, description: '' })
    return conflict(get(x, a), get(y, b))
  }
  const missed = positives.filter((x) => !check(x)),
    falseAlarms = controls.filter(check)
  assert.deepEqual({ missed, falseAlarms }, { missed: [], falseAlarms: [] })
})

test('conflicts require a human choice, protect the other side and do not erase either source', async (t) => {
  const { add, call, info, edit, service, enable } = fixture(t)
  await add('a', '端口设为 8787')
  await add('b', '端口设为 18787')
  edit('a', { protected: true })
  enable({ autoMerge: true })
  service.maintain()
  const pair = { ref: info('a').ref, peer: info('b').ref }
  assert.equal(call('compare', pair).kind, 'conflict')
  assert.throws(() => call('resolve', { ref: pair.peer, peer: pair.ref }), { status: 409 })
  call('resolve', pair)
  assert.equal(call('archives').items[0].reason, 'resolved')
  assert.equal(call('review').total, 0)
  call('restore', { ref: call('archives').items[0].ref })
  assert.equal(call('review').total, 1)
  assert.equal(service.get({ scope, id: 'b' }).body, '端口设为 18787')
})

test('preview is bounded, opt-in is atomic and timer resumes the next batch', async (t) => {
  const { service, add, db, call } = fixture(t)
  for (let i = 0; i < 103; i++) await add('id-' + i)
  const policy = { ...call('settings').policy, autoMerge: true }
  const { actions, proof } = call('preview', { policy })
  assert.equal(actions.length, 100)
  db.db.exec(
    "CREATE TRIGGER fail_batch BEFORE UPDATE OF archived_at ON memories WHEN NEW.id='id-8' BEGIN SELECT RAISE(ABORT,'test failure'); END",
  )
  assert.throws(() => call('save', { policy, proof, applyNow: true }), /test failure/)
  assert.equal(call('settings').policy.autoMerge, false)
  assert.equal(call('settings').events.length, 0)
  assert.equal(db.searchFts('project:雨燕', '深色', 200).length, 103)
  db.db.exec('DROP TRIGGER fail_batch')
  const result = call('save', { policy, proof, applyNow: true })
  assert.equal(result.counts.merge, 100)
  assert.throws(() => call('save', { policy, proof }), { status: 409 })
  assert.equal(service.maintain()[0].counts.merge, 2)
  assert.equal(service.maintain()[0].counts.merge, 0)
  assert.equal(call('archives', { offset: 100 }).items.length, 2)
  assert.equal(call('archives', { limit: 1 }).hasMore, true)
  assert.deepEqual(db.db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('age threshold respects explicit expiry and excludes other archive reasons from cleanup', async (t) => {
  const { service, call, info, edit, add, enable, now, advance } = fixture(t)
  await add('a')
  await add('b')
  await add('c')
  await add('d')
  edit('b', { expiresAt: now() + 90 * day })
  edit('c', { protected: true })
  call('archive', { ref: info('d').ref })
  enable({ autoArchive: true, ttlDays: 7, autoCleanup: true, cleanupDays: 1 })
  advance(7 * day)
  const plan = call('preview', { policy: call('settings').policy })
  assert.deepEqual(
    plan.actions.map((x) => x.ref.id),
    ['a'],
  )
  call('run', { proof: plan.proof })
  assert.throws(() => call('run', { proof: plan.proof }), { status: 409 })
  advance(day)
  service.maintain()
  assert.deepEqual(
    service.listTrash().map((t) => t.entry.id),
    ['a'],
  )
  assert.equal(call('archives').items[0].id, 'd')
  assert.ok(info('c').protected)
  assert.ok(info('b').expiresAt)
  const restored = service.exportEntries({ includeArchived: true, includeDeleted: true })
  const second = fixture(t)
  assert.equal((await second.service.importEntries(restored)).errors.length, 2)
  assert.deepEqual(second.info('b').expiresAt, info('b').expiresAt)
  assert.equal(second.info('c').protected, true)
})

test('manual comparison works in both directions outside the suggestion page', async (t) => {
  const { add, call, info } = fixture(t)
  for (let i = 0; i < 12; i++)
    await add('same-' + i, '总是使用清晰、简短的中文描述变更，并说明验证方法。')
  await add('other', '总是使用清晰、简短的中文描述变更，并说明验证方法！')
  const ref = info('same-11').ref
  const peer = info('other').ref
  assert.equal(call('compare', { ref, peer }).canReverse, true)
  call('merge', { ref: peer, peer: ref })
  assert.equal(info('other').members[0].id, ref.id)
})

test('a new exact duplicate extends expiry without rewriting the original date or nesting sources', async (t) => {
  const { service, add, enable, advance, info, call } = fixture(t)
  await add('first')
  await add('second')
  enable({ autoMerge: true, autoArchive: true, ttlDays: 7 })
  service.maintain()
  const original = info('first').updatedAt
  const tick = 600000
  advance(7 * day - tick)
  await add('recent')
  service.maintain()
  assert.equal(info('first').members.length, 2)
  assert.equal(info('first').updatedAt, original)
  advance(tick)
  service.maintain()
  assert.equal(service.getSessionContext({ scope }).total, 1)
  advance(7 * day - tick)
  service.maintain()
  assert.equal(call('archives').items.filter((x) => x.reason === 'expired').length, 1)
  assert.equal(service.getSessionContext({ scope }).total, 0)
})

test('deleted records do not keep another pair excluded from automatic merging', async (t) => {
  const { service, add, info, call, enable } = fixture(t)
  await add('a')
  await add('b')
  call('ignore', { ref: info('a').ref, peer: info('b').ref })
  service.delete({ scope, id: 'b' })
  await add('c')
  enable({ autoMerge: true })
  assert.equal(service.maintain()[0].counts.merge, 1)
  assert.equal(service.listTrash()[0].entry.id, 'b')
})

test('dismissing two pairs does not hide an unrelated conflict for the same subject', async (t) => {
  const { add, info, call } = fixture(t)
  await add('a', '服务端口设为 1000')
  await add('b', '服务端口设为 2000')
  await add('c', '服务端口设为 3000')
  for (const id of ['b', 'c']) call('ignore', { ref: info('a').ref, peer: info(id).ref })
  assert.deepEqual(
    call('review').items.map((x) => [x.left.id, x.right.id]),
    [['b', 'c']],
  )
})

test('stale conflict choices cannot archive the other record after a dismissal', async (t) => {
  const { add, info, call } = fixture(t)
  await add('a', '必须关闭日志')
  await add('b', '必须开启日志')
  const action = { ref: info('a').ref, peer: info('b').ref }
  call('ignore', action)
  assert.throws(() => call('resolve', action), { status: 409 })
  assert.throws(() => call('resolve', { ref: action.peer, peer: action.ref }), { status: 409 })
  assert.equal(call('archives').total, 0)
  assert.equal(call('compare', action).dismissed, true)
})

test('opposite English instructions are not offered for manual merging', async (t) => {
  const { add, info, call } = fixture(t)
  await add('a', 'You should include a list of changes in every release summary.')
  await add('b', 'You should not include a list of changes in every release summary.')
  await add('c', 'You shouldn’t include a list of changes in every release summary.')
  for (const id of ['b', 'c']) {
    const action = { ref: info('a').ref, peer: info(id).ref }
    assert.equal(call('compare', action).kind, 'conflict')
    assert.throws(() => call('merge', action), { status: 409 })
  }
})

test('archived records match non-ASCII case variants just like active ones', async (t) => {
  const { add, info, call } = fixture(t)
  await add('a', 'MÜNCHEN')
  call('archive', { ref: info('a').ref })
  for (const query of ['MÜNCHEN', 'münchen']) assert.equal(call('archives', { query }).total, 1)
})

test('age extension excludes near-matches and respects an explicit keeper expiry', async (t) => {
  const { add, advance, now, service, call, info, edit, enable } = fixture(t)
  await add('a', '使用简体中文回复用户，并附上每次检查的结果。')
  await add('b', '在备忘录中记录会议总结。')
  advance(6 * day)
  await add('near', '使用简体中文回复用户，并附上每次检查的结果！')
  await add('exact', '在备忘录中记录会议总结。')
  call('merge', { ref: info('a').ref, peer: info('near').ref })
  call('merge', { ref: info('b').ref, peer: info('exact').ref })
  edit('b', { expiresAt: now() + day })
  enable({ autoArchive: true, ttlDays: 7 })
  advance(day - 1)
  assert.equal(service.maintain()[0].counts.expired, 0)
  advance(1)
  assert.equal(service.maintain()[0].counts.expired, 2)
  assert.equal(call('archives').total, 4)
})
