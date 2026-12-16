import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'

process.umask(0o077)
const [action, source, target, ...rest] = process.argv.slice(2)
if (
  !source ||
  rest.length ||
  !(action === 'verify' ? !target : ['backup', 'restore'].includes(action) && target)
) {
  throw new Error('backup DB NEW_DIR | verify SNAPSHOT_DIR | restore SNAPSHOT_DIR NEW_DIR')
}

function inspect(file) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (fs.existsSync(file + suffix)) throw new Error('Expected standalone snapshot')
  }
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const one = (sql) => db.prepare(sql).get()
    const schema = one('PRAGMA user_version').user_version
    if (
      one('PRAGMA integrity_check').integrity_check !== 'ok' ||
      one('PRAGMA foreign_key_check') ||
      ![1, 2].includes(schema)
    )
      throw new Error('Invalid or unsupported database')
    const active =
      schema === 2 ? 'deleted_at IS NULL AND archived_at IS NULL' : 'deleted_at IS NULL'
    const scopes = db
      .prepare(
        `SELECT scope_key, count(*) AS entries,
        sum(deleted_at IS NOT NULL) AS trash,
        ${schema === 2 ? 'sum(archived_at IS NOT NULL) AS archived,' : ''} sum(embedding IS NOT NULL) AS vectors
        FROM memories GROUP BY scope_key ORDER BY scope_key`,
      )
      .all()
    const revisions = one('SELECT count(*) AS n FROM memory_revisions').n
    const indexed = one('SELECT count(*) AS n FROM memories_fts').n
    if (
      indexed !== scopes.reduce((n, s) => n + s.entries - s.trash - (s.archived ?? 0), 0) ||
      one(`SELECT pk FROM memories WHERE ${active}
           EXCEPT SELECT rowid FROM memories_fts LIMIT 1`)
    )
      throw new Error('FTS mismatch')
    return { schema, revisions, indexed, scopes }
  } finally {
    db.close()
  }
}

async function describe(file) {
  const hash = createHash('sha256')
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk)
  return { sha256: hash.digest('hex'), ...inspect(file) }
}

const input = action === 'backup' ? source : join(source, 'memory.db')
if (!fs.lstatSync(input).isFile()) throw new Error('Expected a regular database file')
if (action === 'backup') {
  const db = new DatabaseSync(input, { readOnly: true })
  const file = join(target, 'memory.db')
  try {
    fs.mkdirSync(target, { mode: 0o700 })
    await backup(db, file)
  } finally {
    db.close()
  }
  const copy = new DatabaseSync(file)
  try {
    copy.exec('PRAGMA journal_mode=DELETE')
  } finally {
    copy.close()
  }
  const metadata = await describe(file)
  fs.writeFileSync(join(target, 'manifest.json'), JSON.stringify(metadata, null, 2), { flag: 'wx' })
  console.log('Snapshot checked', metadata.sha256)
} else {
  const expected = JSON.parse(fs.readFileSync(join(source, 'manifest.json'), 'utf8'))
  async function verify(file) {
    if (JSON.stringify(await describe(file)) !== JSON.stringify(expected))
      throw new Error('Snapshot checksum or inventory mismatch')
  }
  await verify(input)
  if (action === 'restore') {
    fs.mkdirSync(target, { mode: 0o700 })
    const file = join(target, 'memory.db')
    fs.copyFileSync(input, file, fs.constants.COPYFILE_EXCL)
    fs.chmodSync(file, 0o600)
    await verify(file)
  }
  console.log(action, 'OK', expected.sha256)
}
