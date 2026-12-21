import fs from 'node:fs'
import net from 'node:net'
import { once } from 'node:events'
import { randomBytes, createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { MemoryDatabase } from '../server/src/db.mjs'
import { pauseStagedPolicies } from '../server/src/organize.mjs'
import { loadConfig } from '../server/src/config.mjs'

process.umask(0o077)
const args = process.argv.slice(2)
const start = args[0] === 'start'
if (start) args.shift()
const docker = args[0] === 'docker'
if (docker) args.shift()
const restore = args[0] === '--from' ? args.splice(0, 2)[1] || '' : null
const selected = args[0] === '--port' ? args.splice(0, 2)[1] || '' : null
const exists = fs.existsSync('.env')
if (
  args.length ||
  restore === '' ||
  (exists && restore !== null) ||
  (selected !== null && !/^\d{1,5}$/.test(selected))
)
  throw new Error('Usage in a new directory: [docker] [--from SNAPSHOT_DIR] [--port PORT]')

// Never consume a shell token, inherited database location or Compose project.
for (const key of Object.keys(process.env)) {
  if (
    /^(API_TOKEN|HOST|PORT|DB_PATH|PUBLIC_BASE_URL|ALLOW_.*|AI_.*|EMBEDDING_.*|LOCAL_EMBEDDING.*|LOCAL_MODEL_.*|AUTO_PURGE_TRASH|TRASH_RETENTION_DAYS|MAX_REVISIONS_PER_ENTRY|COMPOSE_.*|LOCAL_UID|LOCAL_GID)$/.test(
      key,
    )
  )
    delete process.env[key]
}
if (exists) {
  const stat = fs.lstatSync('.env')
  if (!stat.isFile() || stat.mode & 0o077) throw new Error('Require a private regular .env (0600)')
  if (!fs.readFileSync('.env', 'utf8').startsWith('# KHM setup v2\n'))
    throw new Error('Preserve legacy .env. Stage a new directory from a verified backup.')
  loadConfig()
  if (
    !/^[a-f0-9]{64}$/.test(process.env.API_TOKEN ?? '') ||
    process.env.HOST !== '127.0.0.1' ||
    process.env.DB_PATH !== './data/memory.db' ||
    (selected && selected !== process.env.PORT)
  )
    throw new Error(
      'Keep generated setup settings. Use a new directory for a different deployment.',
    )
} else if (fs.existsSync('data')) {
  throw new Error('Use a new directory without data')
}
const raw = exists ? process.env.PORT : (selected ?? '8787')
const port = Number(raw)
if (!/^\d{1,5}$/.test(raw) || port < 1 || port > 65535) throw new Error('Invalid port')
if (start || !exists) {
  const probe = net.createServer()
  probe.listen(port, '127.0.0.1')
  await once(probe, 'listening')
  await new Promise((resolve) => probe.close(resolve))
}
if (!exists) {
  if (restore)
    execFileSync(process.execPath, ['scripts/snapshot.mjs', 'restore', restore, 'data'], {
      stdio: 'inherit',
    })
  if (restore) {
    const staged = new MemoryDatabase('data/memory.db')
    try {
      pauseStagedPolicies(staged)
    } finally {
      staged.close()
    }
  }
  const env = [
    '# KHM setup v2',
    'HOST=127.0.0.1',
    'PORT=' + port,
    'API_TOKEN=' + randomBytes(32).toString('hex'),
    'DB_PATH=./data/memory.db',
    'EMBEDDING_MODE=off',
    'AUTO_PURGE_TRASH=false',
    '',
  ]
  fs.writeFileSync('.env', env.join('\n'), { flag: 'wx', mode: 0o600 })
  loadConfig()
}
if (!fs.existsSync('data')) fs.mkdirSync('data', { mode: 0o700 })
if (!fs.lstatSync('data').isDirectory()) throw new Error('Expected a local data directory')
console.log('Private .env ready. Copy API_TOKEN from that file only. Port', port)
if (start && docker) {
  if (process.env.EMBEDDING_MODE === 'local')
    throw new Error(
      'Loopback in Docker targets the container. Use the Node deployment for host models.',
    )
  const id = createHash('sha256').update(process.cwd()).digest('hex').slice(0, 12)
  const project = 'khm-' + id
  console.log('Compose project', project)
  execFileSync(
    'docker',
    ['compose', '-p', project, '-f', 'docker-compose.yml', 'up', '-d', '--build', '--wait'],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        LOCAL_UID: String(process.getuid?.() ?? 1000),
        LOCAL_GID: String(process.getgid?.() ?? 1000),
      },
    },
  )
} else if (start) {
  // Built-in semantic search needs two runtime packages. Install them once; on failure the
  // service still starts with keyword search, and `npm ci --omit=dev` can be run later.
  const needsRuntime = ['onnxruntime-node', '@huggingface/tokenizers'].some(
    (name) => !fs.existsSync('node_modules/' + name + '/package.json'),
  )
  if (
    (process.env.EMBEDDING_MODE || 'off') === 'off' &&
    process.env.LOCAL_EMBEDDING !== 'off' &&
    needsRuntime &&
    fs.existsSync('package-lock.json')
  ) {
    try {
      execFileSync(
        process.platform === 'win32' ? 'npm.cmd' : 'npm',
        ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'],
        { stdio: 'inherit' },
      )
    } catch {
      console.warn('Could not install built-in semantic search packages. Keyword search stays available.')
    }
  }
  await import('../server/src/index.mjs')
}
