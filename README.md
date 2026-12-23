# Kettu Hybrid Memory 0.2.5

把 Kettu 的全局、项目和机器人记忆保存在自己的服务器上。默认使用基础模式，无需模型密钥，即可用中文搜索、内置语义搜索、侧边栏工作台、全局搜索、划词存记忆、核对重复与冲突、查看修订历史和找回误删的记忆。需要单独安装「混合记忆」插件，要求 Kettu ≥ 0.1.98。

**0.2.5 更新**　适配 Kettu 0.1.98 插件槽位与页面视图，新增侧边栏记忆工作台、总览健康度卡片、全局搜索接入与消息/划词一键存记忆；服务端新增跨范围检索接口 `POST /v1/memory/search-all`、作用域详情，并将云端查询向量超时放宽至 1,200 ms。查看[更新日志](CHANGELOG.md)和[内置语义搜索](docs/local-semantic.md)。

Self-hosted Kettu memory backend with CJK-aware FTS5, built-in on-server semantic search, cross-scope search, native Kettu sidebar/overview/search/capture integration, revision history, importance ranking, conflict review, reversible merging and retention rules. Requires a separate Tier 2 plugin (Kettu ≥ 0.1.98). [Plugin guide / 插件指南](plugin/README.md) · [Operations / 迁移与恢复](OPERATIONS.md) · [Roadmap / 规划](ROADMAP.md)

[下载 0.2.5 服务端、插件和校验文件](https://github.com/Rladmsrl/kettu-hybrid-memory/releases/tag/v0.2.5) · [升级与备份](OPERATIONS.md) · [可选的云端智能](docs/ai-setup.md)

## 让 Agent 帮你部署 / Deploy with an agent

把下面这段话复制给能执行终端命令的 Agent。默认在运行 Kettu 的电脑上部署，无需模型密钥。

```text
请在本机部署 Kettu Hybrid Memory 服务端，使用基础模式。
先阅读下面的 README，按「给 Agent 的部署步骤」安装并验证连接。
https://raw.githubusercontent.com/Rladmsrl/kettu-hybrid-memory/main/README.md

如果已部署，只检查现有服务，不覆盖配置或数据。
完成后给我管理页地址、令牌文件位置、Kettu 接入步骤和服务启停命令。
请勿显示令牌、迁移记忆或切换现有记忆后端。
```

**部署到服务器**时，把第一句中的「本机」换成已授权的服务器名称，并附上要使用的 HTTPS 域名。无需在提示词里填写密码或密钥。

<details>
<summary>给 Agent 的部署步骤</summary>

1. **检查目标主机。** 如果已部署，报告版本和运行状态，未经确认不[升级](OPERATIONS.md)。首次安装请新建一个长期保留的目录。优先选用端口 `18787`，如已占用则换用空闲端口，保留原有服务。
2. **根据已有环境选择一种方式。**
   - **Node.js**　macOS 或 Linux 已有 Node.js 24+ 和 npm 时，从[发布页](https://github.com/Rladmsrl/kettu-hybrid-memory/releases/tag/v0.2.5)下载 `kettu-hybrid-memory-0.2.5.tar.gz` 和同名 `.sha256` 文件。校验通过后解压，按下方「本机安装」启动。保持前台进程运行，验证时另开终端。
   - **Docker**　确认 Docker 引擎运行在目标主机上，按下方「直接使用 Docker 镜像」启动。使用独立的容器名和数据卷，检查宿主机端口映射。
3. **限制访问。** 只在宿主机的 `127.0.0.1` 上提供服务。远程访问使用指定域名的 HTTPS 反向代理，保留 `Authorization` 请求头。令牌保存在目标主机权限为 `0600` 的 `.env` 中，不写入聊天、日志或命令行参数。
4. **验证连接。** 确认 `GET /healthz` 返回 `200`，不带令牌访问 `GET /v1/status` 返回 `401`。在目标主机用脚本从本次部署的 `.env` 读取 `API_TOKEN`，在内存中构造 Bearer 请求头，重新请求状态接口。确认返回 `200`、`healthy: true` 和预期版本。远程部署还要通过 HTTPS 域名复测。
5. **引导用户接入 Kettu。** 报告实际服务根地址、安装目录、`.env` 路径、验证结果和启停命令。请用户在 Kettu 市场安装「混合记忆」（`@zhengru/kettu-hybrid-memory`），将根地址填入「服务地址」，自行把 `API_TOKEN` 的值填入「API 令牌」，不加 `Bearer`。保存并检查连接后，由用户选择要接入的记忆层。

</details>

## 本机安装 / Local installation

在可信的新目录中验证配套 SHA-256 再解压。勿在旧服务目录运行。下例使用 macOS 或 Linux、Node 24+（含 SQLite、FTS5 和 JSON）。`npm run deploy` 会自动安装内置语义搜索的两个运行依赖，首次启动时在后台下载模型到 `data/models/`；离线或安装失败时服务照常启动并使用关键词搜索。选择一个空闲端口，默认 8787。示例显式指定 18787，因此插件中的服务地址应填 `http://127.0.0.1:18787`。直接运行 `npm run deploy` 时才使用默认端口 8787。

Verify the matching checksum in a clean directory before extraction. Use Node 24+ on macOS or Linux. Choose a free port. The example uses 18787 to avoid an existing server on the default 8787.

```sh
shasum -a 256 -c kettu-hybrid-memory-0.2.5.tar.gz.sha256
mkdir khm-025
tar -xzf kettu-hybrid-memory-0.2.5.tar.gz -C khm-025
cd khm-025
npm run deploy -- --port 18787
```

1. 首次启动生成 32 字节随机令牌，写入私有 `.env`。用本地可信编辑器取出 API_TOKEN 的值。不要贴进聊天、URL、日志或 shell 历史。重复启动沿用原值。只初始化可用 `npm run setup -- --port 18787`。
2. 在同机访问 [管理页](http://127.0.0.1:18787/) 并验证登录。[/healthz](http://127.0.0.1:18787/healthz) 仅检查进程。管理页支持持久化 HttpOnly 登录会话，登录后可选 global、project 或 bot，新建、编辑、搜索、核对相似项、展开历史、移入回收站、确认恢复或二次确认永久清除。公用设备离开时请点击「退出登录」。
3. 若使用配套插件 ZIP，先校验其 .sha256，解压到独立目录，确认根目录有 plugin.json，按宿主本地插件安装流程加载。在插件设置填写服务根地址和令牌。先核对认证状态、版本与数量，再决定是否在设置的记忆页选择目标层。旧配置和数据不会自动迁移。停止前台 Node 可用 Ctrl+C。
4. 首次接入前阅读[备份与迁移](OPERATIONS.md)。升级请用新目录和快照。0.2.1–0.2.4 插件可继续访问 0.2.5 服务器；0.2.5 插件连接 0.2.4 服务器时也会自动回退逐范围查询。全站云端智能与网页会话需要 0.2.3+，内置语义搜索需要 0.2.4+，跨范围混合搜索接口需要 0.2.5 服务端，建议先升级服务端。

Copy only the generated API_TOKEN value from the private .env file into the management page and Kettu settings. Open the base URL on the same device. Check status, counts and version before routing any layer in Settings › Memory. Keep the original server and plugin available through cutover. Stop foreground Node with Ctrl+C. Use a new deployment and the snapshot procedure for upgrades.

## 内置语义搜索 / Built-in semantic search

基础模式自带中英双语向量模型，跑在记忆服务进程里。搜索时关键词与语义联合排序，详情页「相似项」和「重复与冲突」会列出语义相近的记忆。记忆、搜索词和向量都不会外发，也不需要配置。模型未就绪时自动使用关键词搜索。默认模型使服务进程占用约 500 MB 内存，内存上限不足 1 GiB 时自动换用约 200 MB 的轻量模型，`LOCAL_EMBEDDING=off` 可关闭。[工作方式、模型与配置](docs/local-semantic.md)

Basic mode ships a Chinese/English embedding model that runs inside the service. It powers hybrid search, similar-memory hints and semantic duplicate review without sending memories, queries or vectors anywhere and without any configuration. Keyword search takes over while the model loads. Expect about 500 MB of memory with the default model; hosts with less than 1 GiB switch to a compact model automatically. Set `LOCAL_EMBEDDING=off` to disable it. [Details](docs/local-semantic.md)

## 云端智能 / Cloud intelligence

「智能设置 → 模型连接」支持为每项功能单独配置 HTTPS 地址、API Key、模型 ID 和全站每日调用上限。模式、连接、授权与额度全站统一生效，记忆检索与整理仍严格按范围隔离。启用前可查看用途、发送的数据、每日预估和一次性历史补建量。试算不调用模型。[数据范围与用量示例](docs/ai-setup.md#哪些数据会发给模型)

基础模式无需配置模型。进入「智能设置 → 模型连接」配置 Embedding，再到「功能开关」全站启用云端智能。结果重排、自动整理与评分、自动摘要可分别开启。确认授权后，已开启的功能自动运行，也可通过顶部横幅「一键索引全部旧数据」补齐缺失的语义索引。变更模型地址或模型 ID 需要重新确认。原文保留，可在「优化记录与用量」中查看跳过统计并逐项撤销。保留 `EMBEDDING_MODE=off`，插件无需模型密钥。切回基础模式会暂停使用自动优化结果。要复用仍有效的结果，重新开启对应功能并选择「旧记忆仅恢复本机缓存，不补建」。需要云端处理其他旧记忆时，可改选「包含符合条件的历史记忆（全部范围）」。仅补建向量不会恢复自动评分或摘要。[接入指南](docs/ai-setup.md)包含环境变量、限额与备份说明。旧版 0.2.1 使用[原版配置流程](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.1/docs/ai-setup.md)。

Basic mode needs no model setup. In 0.2.4+, configure Embedding in **Intelligence → Connections**, then enable Cloud mode site-wide under **Features** (covering global, project and bot scopes while keeping data isolated per scope). Reranking, automatic ranking and relations, and automatic summaries are independent switches. Once enabled, background results go into session context without editing the originals. Undo individual changes and review skipped counts in Activity & usage. Existing records require explicit backfill or one-click vector backfill. Session startup and writes never wait for cloud models.


## 整理记忆 / Organize memories

在浏览器打开服务根地址并登录，先选全局、项目或机器人。每个范围独立配置。**自动合并、自动归档和自动清理初始均关闭。**

| 入口 | 可以做什么 |
| --- | --- |
| 活跃记忆 | 新建记忆或编辑标题、摘要与正文（自动记录修订历史）；查看重要性得分及理由，填入 0–100 覆盖评分或清空恢复自动评分；设置到期时间、保护、手动归档或移入回收站。 |
| 重复与冲突 | 查看两条原文、日期和来源。选保留哪条，另一条归档。忽略后，任一记录版本变化才会重新核对。相似项从活跃记忆详情进入。 |
| 整理策略与记录 | 勾选规则并点「预览影响」。核对下一轮的数量、ID 和去向，选择只保存或同时执行。规则持续影响此范围的未来记录。可在这里关掉任一规则，查看最近 50 次操作。 |
| 归档与回收站 | 归档与回收站条目不参与日常检索和会话上下文。恢复后清除原到期时间并自动保护；回收站内支持二次确认永久清除（连同修订历史一并删除）。 |

**示例**　只希望临时安排到期后隐藏时，给这条记忆指定到期时间，单独启用自动归档，把未指定到期时间的天数保留为 0。若还希望 30 天后移到回收站，再单独启用清理。重要偏好可勾选保护。分数本身不会导致归档或清理。

服务运行时每 10 分钟检查一次，每个范围每轮最多 100 条。自动合并仅处理标题、描述、正文完全一致的记录。手动评分或显式到期的记录不参与自动合并。到期判定优先使用指定时间，可选按上次内容更新时间计算。合并后按仍关联的完全相同记录中最近一次内容更新时间计算，指定到期时间优先。自动清理只把过期归档移入回收站，不永久删除。「重复与冲突」使用本地规则。云端「自动整理与评分」另可在会话中标记冲突。两者都有误报和漏报，请对照原文核实。详见[规则和边界](ROADMAP.md)。

Open the server URL, select a scope and inspect a record to correct its score or protect it. Session ranking is enabled by default. Use **Review** for conflicts and exact duplicates, and **Rules & history** to preview automation. Merging, expiry and cleanup are individually opt-in. Cleanup sends expired archives to recoverable trash. Restoring protects the entry and clears its expiry. Organization requires server 0.2.1 or later. Automatic cloud features require server 0.2.2.

## 直接使用 Docker 镜像 / Prebuilt image

镜像支持 Linux amd64 和 arm64。首次部署可在新目录中使用 Docker 和 OpenSSL，无需在宿主机安装 Node。下例用独立数据卷，只监听本机的 18787 端口。请先确认容器名和卷名未被占用。升级旧服务请先阅读[操作指南](OPERATIONS.md)。

```sh
(
  set -euC
  umask 077
  test ! -e .env || exit 1
  secret=$(openssl rand -hex 32)
  test "${#secret}" -eq 64
  printf 'API_TOKEN=%s\n' "$secret" > .env
  unset secret
  docker run -d --name khm-025 --restart unless-stopped \
    --env-file .env -p 127.0.0.1:18787:8787 -v khm-025-data:/data \
    ghcr.io/rladmsrl/kettu-hybrid-memory:0.2.5
)
```

用 `.env` 中的 `API_TOKEN` 登录 [管理页](http://127.0.0.1:18787/)。保管好该文件和数据卷。使用命名卷时请按[容器内备份说明](OPERATIONS.md#使用预构建镜像和-docker-数据卷)创建并导出快照。远程访问请在可信反向代理上配置 HTTPS。修改环境变量后需用更新的配置重新创建容器并复用原卷。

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

One token grants administrative access to all scopes. Use separate deployments for unrelated users. Secure the data volume and backups. Optional embeddings transfer titles, descriptions, bodies and queries to the selected endpoint. The built-in semantic search of Basic mode keeps everything on the server. The legacy reindex command sends all active entries. The Intelligence panel authorizes site-wide cloud mode and explicit historical backfill separately. See [operations](OPERATIONS.md) before enabling this.

## Build and release

`npm test` runs isolated tests. `npm run bench` runs the [keyword benchmark](BENCHMARK.md) and includes the semantic benchmark when the default model is present. Install dependencies with `npm ci --ignore-scripts` and run `npm run fetch-model -- jina-v2-base-zh` to include the real model tests. `npm run bundle` uses Node and Python 3.9+ to write a source .tar.gz, a plugin-only .zip and matching .sha256 files under dist/. The source list in scripts/bundle.mjs also serves as the public file inventory. Use a clean checkout made from the unpacked archive. Never add the whole live deployment to git. The SVG source is in scripts/icon.svg. The plugin includes the existing PNG. No model weights or npm runtime libraries are bundled in the source archive; `npm run deploy` installs the two runtime packages from `package-lock.json` and the service fetches the pinned, checksum-verified model on first start. The Docker image includes both. See [third-party notices](THIRD_PARTY_NOTICES.md) for the model and runtime licenses. [MIT](LICENSE) · [Changes](CHANGELOG.md)

The release workflow reads the matching top-level version section in `CHANGELOG.md` and appends the verified image digest. Kettu Marketplace version notes are submitted separately.

Before any public upload confirm rights to all files including artwork, the repository and package owners, visibility, release version, exact sources, workflow, checksums and platform tags. Add the verified distribution links to both plugin locales, settings and README when available, then rebuild and recheck the final archives. Do not advertise an unverified URL. Protect the release environment with reviewers. Run the manual release workflow on the matching vVERSION tag with OWNER/REPO@vVERSION. Compare the uploaded CI artifacts against the local checksums before approving deployment. It checks versions and tests, builds Linux amd64 and arm64 from the source archive, pushes the versioned GHCR image and creates the corresponding GitHub Release. No market submission or visibility change is automated. Check package visibility separately, anonymously verify download hashes and both platforms, then pull by digest and smoke-test on isolated storage before announcing.
