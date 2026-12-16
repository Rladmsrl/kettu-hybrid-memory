# Kettu Hybrid Memory 0.2.0

自建 Kettu 全局、项目和 Bot 记忆服务。SQLite FTS5 支持中文双字检索，可选本地或远程向量排序。管理页提供作用域搜索、只读相似提示、历史和回收站恢复。Kettu 插件需要另行安装，要求 Kettu ≥ 0.1.77。

Self-hosted Kettu memory backend with CJK-aware FTS5, optional reciprocal rank fusion, revision history, read-only similarity hints and trash restore. Requires a separate Tier 2 plugin. [Plugin guide / 插件指南](plugin/README.md) · [Operations / 迁移与恢复](OPERATIONS.md) · [Roadmap / 规划](ROADMAP.md)

## 本机安装 / Local installation

在可信的新目录中验证配套 SHA-256 再解压。勿在旧服务目录运行。下例使用 macOS 或 Linux、Node 24+（含 SQLite、FTS5 和 JSON），无需安装 npm 依赖。选择一个空闲端口，默认 8787。示例用 18787，后续地址需保持一致。

Verify the matching checksum in a clean directory before extraction. Use Node 24+ on macOS or Linux. Choose a free port. The example uses 18787 to avoid an existing server on the default 8787.

```sh
shasum -a 256 -c kettu-hybrid-memory-0.2.0.tar.gz.sha256
mkdir khm-020
tar -xzf kettu-hybrid-memory-0.2.0.tar.gz -C khm-020
cd khm-020
npm run deploy -- --port 18787
```

1. 首次启动生成 32 字节随机令牌，写入私有 `.env`。用本地可信编辑器取出 API_TOKEN 的值。不要贴进聊天、URL、日志或 shell 历史。重复启动沿用原值。只初始化可用 `npm run setup -- --port 18787`。
2. 在同机访问 [管理页](http://127.0.0.1:18787/) 并验证登录。[/healthz](http://127.0.0.1:18787/healthz) 仅检查进程。管理页登录后可选 global、project 或 bot，搜索、核对相似项、展开历史、确认恢复。页面不提供永久清除。离开时锁定。
3. 若使用配套插件 ZIP，先校验其 .sha256，解压到独立目录，确认根目录有 plugin.json，按宿主本地插件安装流程加载。在插件设置填写服务根地址和令牌。先核对认证状态、版本与数量，再决定是否在设置的记忆页选择目标层。旧配置和数据不会自动迁移。停止前台 Node 可用 Ctrl+C。
4. 首次接入前阅读[备份与迁移](OPERATIONS.md)。升级请用新目录和快照。0.2.x 插件诊断要求 0.2.x 服务。请先升级服务。

Copy only the generated API_TOKEN value from the private .env file into the management page and Kettu settings. Open the base URL on the same device. Check status, counts and version before routing any layer in Settings › Memory. Keep the original server and plugin available through cutover. Stop foreground Node with Ctrl+C. Use a new deployment and the snapshot procedure for upgrades.

## Docker Compose

在新源码目录中改用以下命令。启动器需要 Node 24+ 和运行中的 Docker、Compose v2，自动构建本机架构镜像、按路径隔离项目名、使用当前用户 UID/GID 写入 ./data，仅映射回环端口。记录输出的项目名。停止时在同一目录用 `docker compose -p 项目名 stop`。不要在同一数据库上同时启动两种方案。检查 Docker context 指向预期的本地引擎。

```sh
npm run deploy -- docker --port 18787
```

For Docker without host Node, use a fresh directory and a unique Compose project name. The following POSIX shell example needs OpenSSL. Keep .env private. Use a non-root account. Keep the same directory, project name and IDs on restart. Set a free host port. Avoid a shell API_TOKEN override. Standalone Docker users should mount a writable /data for UID 1000 and publish only to loopback.

```sh
(
  set -euC
  umask 077
  test ! -e .env && test ! -e data || exit 1
  unset API_TOKEN PORT
  secret=$(openssl rand -hex 32)
  test "${#secret}" -eq 64
  mkdir data
  printf 'API_TOKEN=%s\nPORT=18787\nLOCAL_UID=%s\nLOCAL_GID=%s\n' "$secret" "$(id -u)" "$(id -g)" > .env
  unset secret
  docker compose -p khm-demo-18787 up -d --build --wait
)
```

For remote use terminate TLS on a trusted proxy at the origin root. Keep the upstream socket private. Forward the Authorization header. Use HTTPS in the plugin and manager. Do not put secrets in URLs. The same-origin management shell is public. All data requests require a token in normal operation. Never enable ALLOW_UNAUTHENTICATED on a deployment.

## 隐私 / Privacy

一个令牌可读写、导出和删除所有作用域的数据与历史。范围筛选不提供账户隔离。不同信任边界请独立部署。服务接收记忆、来源、标识和查询。SQLite、快照、导出文件和导入日志均可能包含敏感信息。回收站默认不自动清理。修订记录默认每条最多保留 30 份，可调 MAX_REVISIONS_PER_ENTRY。永久清除会删除在线历史，介质、备份和提供方仍可能留存副本。

One token grants administrative access to all scopes. Use separate deployments for unrelated users. Secure the data volume and backups. Optional embeddings transfer titles, descriptions, bodies and queries to the selected endpoint. Reindexing sends all active entries. See [operations](OPERATIONS.md) before enabling this.

## Build and release

`npm test` runs isolated tests. `npm run bench` repeats the [keyword benchmark](BENCHMARK.md). `npm run bundle` uses Node and Python 3.9+ to write a source .tar.gz, a plugin-only .zip and matching .sha256 files under dist/. The source list in scripts/bundle.mjs also serves as the public file inventory. Use a clean checkout made from the unpacked archive. Never add the whole live deployment to git. The SVG source is in scripts/icon.svg. The plugin includes the existing PNG. No model weights or npm runtime libraries are bundled. Node and the base Linux image retain their respective licenses. [MIT](LICENSE) · [Changes](CHANGELOG.md)

Before any public upload confirm rights to all files including artwork, the repository and package owners, visibility, release version, exact sources, workflow, checksums and platform tags. Add the verified distribution links to both plugin locales, settings and README when available, then rebuild and recheck the final archives. Do not advertise an unverified URL. Protect the release environment with reviewers. Only after approval, run the manual release workflow on the matching vVERSION tag with OWNER/REPO@vVERSION. It checks versions and tests, builds Linux amd64 and arm64 from the source archive, pushes the versioned GHCR image and creates the corresponding GitHub Release. No market submission or visibility change is automated. Check package visibility separately, anonymously verify download hashes and both platforms, then pull by digest and smoke-test on isolated storage before announcing.
