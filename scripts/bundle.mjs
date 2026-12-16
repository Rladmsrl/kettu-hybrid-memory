import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'

const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
const manifest = JSON.parse(readFileSync('plugin/plugin.json', 'utf8'))
if (!/^\d+\.\d+\.\d+$/.test(version) || manifest.version !== version)
  throw new Error('Set matching release versions')
const name = 'kettu-hybrid-memory-' + version
const files = [
  'package.json',
  'LICENSE',
  '.gitignore',
  '.github/workflows/release.yml',
  'OPERATIONS.md',
  'ROADMAP.md',
  'scripts/archive.py',
  'scripts/setup.mjs',
  'scripts/snapshot.mjs',
  'server/web/app.css',
  'server/web/app.js',
  'server/web/intelligence.js',
  'docs/ai-setup.md',
  'server/test/mock-models.mjs',
  'server/web/index.html',
  'README.md',
  'CHANGELOG.md',
  'BENCHMARK.md',
  'Dockerfile',
  'docker-compose.yml',
  '.env.example',
  '.dockerignore',
  'plugin/README.md',
  'plugin/plugin.json',
  'plugin/script.js',
  'plugin/LICENSE',
  'plugin/assets/icon.png',
  'scripts/icon.svg',
  'scripts/bundle.mjs',
  'scripts/benchmark.mjs',
  'scripts/import-kettu-memories.mjs',
  'scripts/reindex.mjs',
  ...[
    'ai-schema',
    'models',
    'intelligence',
    'judgment',
    'config',
    'db',
    'embeddings',
    'http',
    'index',
    'rules',
    'organize',
    'search',
    'service',
    'similar',
  ].map((n) => 'server/src/' + n + '.mjs'),
  ...[
    'intelligence',
    'db-search',
    'http-api',
    'import',
    'organize',
    'restart',
    'local-vector',
    'snapshot',
    'deployment',
  ].map((n) => 'server/test/' + n + '.test.mjs'),
]
mkdirSync('dist', { recursive: true })
execFileSync('python3', ['scripts/archive.py', name, ...files], { stdio: 'inherit' })
for (const file of [name + '.tar.gz', name + '-plugin.zip']) {
  const digest = createHash('sha256')
    .update(readFileSync('dist/' + file))
    .digest('hex')
  writeFileSync('dist/' + file + '.sha256', digest + '  ' + file + '\n')
  console.log(file, digest)
}
