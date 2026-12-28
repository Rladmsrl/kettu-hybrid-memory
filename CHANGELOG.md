# 0.2.6

在 Kettu 输入框点「+」→「查找记忆」，搜“发布规则”，选好要引用的记忆，就能带着项目约定开始新会话。你可以先补充任务，再决定何时发送。

**已有 0.2.5 服务端的用户只需更新插件。** 本版没有新增权限，无需迁移数据库。

## 插件更新

- **在输入框查找记忆**　默认查看当前项目，也可以切到全局。留空可看最近更新，每次最多显示 10 条。独立查找按钮默认隐藏，可在插件页开启。
- **用记忆新建会话**　在详情页点「用此记忆新建会话」，或从同一范围选 1 至 5 条记忆。插件会重新读取原文并填入草稿。项目记忆会打开所属项目，全局记忆沿用窗口所选项目，机器人记忆打开无项目草稿。
- **把草稿存为记忆**　在「+」菜单点「将草稿存入记忆」，核对保存范围和正文，确认后才上传到自建服务。最多保存 8,000 字。
- **查看检索状态和用量**　输入框下方显示检索模式，点击可打开记忆库。「用量」页展示记忆分布、索引进度和全站当日云端调用次数（UTC），还可按范围预览最多 10 对疑似重复、相似或冲突的记忆。

查找时会忽略未发送的草稿。查找表单和 Kettu 全局搜索中的搜索词会发往自建服务。插件沿用 `network.custom` 和 `sessions.summary`，没有启用每轮自动召回。

## 下载与兼容

- [插件 ZIP](https://github.com/Rladmsrl/kettu-hybrid-memory/releases/download/v0.2.6/kettu-hybrid-memory-0.2.6-plugin.zip) · [SHA-256](https://github.com/Rladmsrl/kettu-hybrid-memory/releases/download/v0.2.6/kettu-hybrid-memory-0.2.6-plugin.zip.sha256) · [使用指南](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.6/plugin/README.md)。基础功能支持 Kettu 0.1.98+，新会话识别项目需 0.1.109+，预填草稿需 0.1.111+。旧版可从详情页复制原文。
- [服务端源码包](https://github.com/Rladmsrl/kettu-hybrid-memory/releases/download/v0.2.6/kettu-hybrid-memory-0.2.6.tar.gz) · [SHA-256](https://github.com/Rladmsrl/kettu-hybrid-memory/releases/download/v0.2.6/kettu-hybrid-memory-0.2.6.tar.gz.sha256) · [部署指南](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.6/README.md) · [升级与备份](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.6/OPERATIONS.md)。本版针对反向代理调整了 HTTP 超时，空闲连接保持 65 秒，请求头超时为 66 秒。接口、检索逻辑和数据库结构不变。

## English

Open **+ → Find memories** in the composer to search the current project or global scope. Select up to five memories from one scope to prefill a new session, then edit and send it yourself. You can also save a draft after confirmation, check search status below the composer and review indexing progress and cloud usage in Usage.

Core features require Kettu 0.1.98+, project detection in new sessions requires 0.1.109+, and draft prefill requires 0.1.111+. No new permissions are required. The plugin works with 0.2.5 servers. The optional server update adjusts HTTP timeouts for reverse proxies without changing the API or database schema.

[完整变更 / Full changelog](https://github.com/Rladmsrl/kettu-hybrid-memory/compare/v0.2.5...v0.2.6)

# 0.2.5

适配 Kettu 0.1.98 插件能力，将混合记忆的日常浏览、跨范围搜索、划词存记忆与状态监控原生接入 Kettu 界面；服务端新增跨作用域检索接口并扩展作用域元数据。

## 主要更新

- **Kettu 全局搜索接入（`search.source`）**　在 Kettu 全局搜索框输入关键词即可同步检索自建记忆服务中的全部范围（支持中英文语义与关键词联合搜索），点击结果直达记忆详情页。
- **消息与划词一键存记忆（`message.action`）**　在对话消息工具栏或划选任意文字时点击「存入混合记忆」，弹出原生表单预填标题、摘要、正文与当前会话所属项目（申请普通风险权限 `sessions.summary`，不读取对话正文），一键入库；超过 2,000 字的长摘录可保留全文（上限 8,000 字）。
- **侧边栏混合记忆工作台（`sidebar.page` + `page` 视图）**　在侧边栏直接查看服务健康度与索引进度，跨范围搜索、按作用域筛选、分页浏览记忆，打开记忆详情查看原文、相似记忆与修订历史，并支持新建、编辑、软删除以及在回收站恢复或永久清除。
- **总览健康度卡片（`overview.card`）**　在 Kettu 总览页展示活跃记忆分布、语义检索模式、索引进度与回收站条数，一键跳转侧边栏或新建记忆。
- **状态徽章直白化**　将插件侧边栏、总览卡片与连接状态栏的 13 种服务/检索状态统一改写为通俗中英文描述（如「云端语义已就绪」「云端超时 · 改用本地语义」「本地语义已就绪」），一眼即可看清当前检索模式与回退原因。
- **服务端跨范围检索与兼容**　新增 `POST /v1/memory/search-all` 支持跨全局、项目和机器人统一混合搜索（跨多范围检索自动跳过云端重排，确保不同范围内容不会拼入同一次外部重排请求）；`GET /v1/scopes` 新增 `details` 返回作用域名称与计数；云端查询向量超时由 500 ms 放宽至 1,200 ms，减少跨地域网络抖动导致的误回退；新版插件连接 0.2.4 服务端时仍可自动回退逐范围查询。

## 安装与升级

1. 需要 **Kettu 0.1.98 或更高版本**。升级插件时会提示新增普通风险权限 `sessions.summary`（用于在划词存记忆时自动匹配当前项目）。
2. 从发布页下载 `kettu-hybrid-memory-0.2.5.tar.gz` 和配套的 `.sha256` 文件，校验后按原有方式升级服务端，或使用 Docker 镜像 `ghcr.io/rladmsrl/kettu-hybrid-memory:0.2.5`。**升级前先备份数据库和私有配置。** 本次无数据库结构变更。

[部署指南](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.5/README.md) · [内置语义搜索](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.5/docs/local-semantic.md) · [升级与备份](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.5/OPERATIONS.md) · [云端智能与用量](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.5/docs/ai-setup.md)

## English

Server and plugin 0.2.5 adopt Kettu 0.1.98's native plugin slots and page views: global Search integration (`search.source`), one-click message/selection capture (`message.action`) with automatic project pre-selection (`sessions.summary`, normal risk, no conversation reading), a full sidebar workspace (`sidebar.page`) with cross-scope browsing, rich memory details (body, similar entries and revision history), create/edit forms and trash management, an Overview status card (`overview.card`), and plain-language bilingual status badges across all search/fallback states. The server adds `POST /v1/memory/search-all` (skipping cloud reranking when spanning multiple scopes to preserve scope isolation), enriches `GET /v1/scopes` with scope `details`, and raises the cloud query embedding timeout from 500 ms to 1,200 ms to reduce transient cross-region fallbacks. Older 0.2.4 servers fall back gracefully to per-scope queries. No database schema changes. Requires Kettu 0.1.98+.

# 0.2.4

基础模式内置中文语义模型：不外发、零配置，就能用语义搜索、相似记忆提示和疑似重复与冲突核对。模型未就绪时自动使用关键词搜索。插件权限不变。

## 主要更新

- **内置语义搜索**　服务进程内用 ONNX Runtime 运行中英双语向量模型 `jina-v2-base-zh`，每条记忆在后台生成本地向量，搜索时与关键词排名融合。换一种说法、用英文查中文记忆都能找到。记忆原文、搜索词和向量都不会发到第三方，ONNX Runtime 自带的使用遥测也已默认关闭。
- **语义匹配**　详情页「相似项」和「重复与冲突」列表会列出语义相近的记忆对并显示相似度，仍由本地规则判断是否冲突。高度相近且没有数字、否定差异的记录可以手动合并，另一条进入归档、可恢复。自动合并仍只处理完全相同的记录。
- **云端模式回退到本地语义**　云端向量超时、失败、未索引，或搜索词含敏感信息不能外发时，搜索改用本地向量，不再直接退回纯关键词。
- **切换模式保留自动优化结果**　切回基础模式后，系统会保留自动评分、重复折叠、冲突提示、新规优先和摘要，暂停用于会话。切回云端时开启对应功能，选择「旧记忆仅恢复本机缓存，不补建」，即可复用匹配的向量和优化结果，无需重算旧记忆。手动撤销的结果保持撤销。
- **按内存自动选模型**　内存上限不足 1 GiB（容器内按 cgroup 限制）时自动改用 `bge-small-zh-v1.5`。可用 `LOCAL_EMBEDDING_MODEL` 指定模型，用 `LOCAL_EMBEDDING=off` 关闭。
- **模型校验与回退**　加载前校验模型文件的大小和 SHA-256。模型目录不可写、下载失败或文件损坏时，服务继续提供读写与关键词检索。
- **检索与队列修正**　重复与冲突页先筛选再取相似度最高的 200 对，避免漏掉目标记忆。本地查询推理同时最多 4 个任务，繁忙时可继续用关键词搜索。仅恢复缓存后，删除摘要的一条来源不会给另一条未授权来源新建摘要任务。
- **管理页与状态**　顶部显示「基础模式 · 本地语义（已索引 x / y）」，搜索提示「关键词与本地语义联合检索」。`/v1/status` 新增 `localSemantic`，`embeddingMode` 为 `builtin`。旧版插件会直接显示「语义搜索可用」。

## 安装与升级

1. 从发布页下载 `kettu-hybrid-memory-0.2.4.tar.gz` 和配套的 `.sha256` 文件，校验后解压到新目录。`npm run deploy` 会自动安装两个运行依赖（`onnxruntime-node`、`@huggingface/tokenizers`），首次启动时在后台下载模型到 `data/models/`（可提前运行 `npm run fetch-model`）。Docker 镜像 `ghcr.io/rladmsrl/kettu-hybrid-memory:0.2.4` 已内置模型。
2. **升级前先备份数据库和私有配置。** 新增的 `local_vectors` 表存放可重建的本地索引，`ai_auto.paused_for` 用于核对暂停结果对应的模型。结构版本仍为 2。升级后服务自动为旧记忆建立本地索引。
3. 默认模型使服务进程占用约 500 MB 内存，小内存主机自动使用约 200 MB 的轻量模型。详见[内置语义搜索](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.4/docs/local-semantic.md)。
4. 0.2.1–0.2.3 插件可继续连接 0.2.4 服务端，本次没有新增插件权限。手动安装时请校验并解压 `kettu-hybrid-memory-0.2.4-plugin.zip`。

[部署指南](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.4/README.md) · [内置语义搜索](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.4/docs/local-semantic.md) · [升级与备份](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.4/OPERATIONS.md) · [云端智能与用量](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.4/docs/ai-setup.md)

## English

Server and plugin 0.2.4 add built-in semantic search to Basic mode. A Chinese/English embedding model (`jina-v2-base-zh`, or `bge-small-zh-v1.5` on hosts with less than 1 GiB) runs inside the service with ONNX Runtime. It powers hybrid search, similar-memory hints, semantic duplicate and conflict review, and manual merging of near-paraphrases. Memories, queries and vectors never leave the server, and nothing needs to be configured. Cloud mode now falls back to local vectors when cloud embedding is unavailable or a query is private. Vectors live in the additive `local_vectors` table and rebuild automatically. The Docker image bundles the models. Node deployments install two runtime packages and fetch the pinned, checksum-verified model on first start. Switching to Basic pauses automatic optimizations and clears cloud permissions. Enable the matching features and choose cache-only restoration to reuse compatible results without reprocessing history. No new plugin permissions.

# 0.2.3

云端智能改为全站统一配置与授权并新增一键索引全部旧数据；管理后台支持持久化登录态、直接新建/编辑/删除记忆与回收站永久清除，并清晰展示敏感过滤和受保护的跳过统计。默认仍为基础模式，插件权限不变。

## 主要更新

- **全站统一模式与一键补索引**　「基础模式 / 云端智能」改为全站统一生效，覆盖全局、所有项目与机器人（含后续新增范围），不再按范围逐个授权；检索、去重、冲突与摘要仍严格按范围隔离。新增顶部横幅「一键索引全部旧数据」，迁移或开启云端模式后一次补齐全部缺失的 Embedding 语义索引，不重复触发其他角色。
- **管理后台持久化登录与安全会话**　将登录方式升级为 `HttpOnly` + `SameSite=Strict` 会话 Cookie（支持勾选 30 天免登录或 24 小时浏览器会话），刷新页面不掉线，并保留当前视图、子页签与范围；点击「退出登录」或轮换 `API_TOKEN` 后服务端立即失效，同时具备同源 CSRF 校验与失败限流。
- **网页后台完整增删改与交互优化**　在管理页支持直接新建记忆、编辑已有记忆内容（带字符计数、修订历史与并发版本冲突保护）、软删除移入回收站，以及回收站内二次确认永久清除。智能设置拆分为「功能开关 / 模型连接 / 优化记录与用量」三个子页签，修复作用域联动、搜索清空与轮询竞态问题。
- **敏感过滤防误杀与跳过原因可视化**　收窄泛化 `token:` 规则，避免对纯中文设计 Token 说明（如 `{ token: 颜色}`）误判，同时继续严格拦截各类显式凭据、换行/转义绕过与拼接写法。后台用量卡片、实时状态栏、补建确认弹窗与单条记忆详情页均明确展示「敏感过滤 / 受保护」跳过数量和原因。
- **插件状态栏优化**　状态栏改用通俗中英文提示（如 `语义搜索可用 · 18 条记忆（已索引 18 条）`），打开回收站时自动同步最新状态。

## 安装与升级

1. 从发布页下载 `kettu-hybrid-memory-0.2.3.tar.gz` 和配套的 `.sha256` 文件。校验后解压至新目录，使用 Node.js 24 或更高版本运行 `npm run deploy`，也可按部署指南使用 Docker 镜像 `ghcr.io/rladmsrl/kettu-hybrid-memory:0.2.3`。手动安装插件请下载并校验 `kettu-hybrid-memory-0.2.3-plugin.zip`。
2. **升级前先备份数据库和私有配置。** 如已有 `*.models.enc`，请单独备份并与服务令牌分开保管。先在副本上验证服务端升级。从 0.2.1 / 0.2.2 升级后，原有按范围保存的云端策略会自动收敛为全站待确认状态，并保留已有向量、当日用量与暂停状态；登录管理页核对并重新确认全站授权即可继续使用。
3. 使用 `--from` 从快照新建的部署会生成新令牌，需重新配置模型连接并授权。0.2.1 / 0.2.2 插件可继续连接 0.2.3 服务端，本次没有新增插件权限。

[部署指南](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.3/README.md) · [升级与备份](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.3/OPERATIONS.md) · [云端智能与用量](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.3/docs/ai-setup.md) · [后续计划](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.3/ROADMAP.md)

## English

Server and plugin 0.2.3 unify Basic and Cloud modes site-wide (across global, project and bot scopes) and add one-click vector backfill for unindexed history. The web manager adds persistent `HttpOnly` session sign-in, full memory creation/editing/soft-delete with optimistic version checks, confirmed permanent trash purge, reorganized Intelligence tabs with URL hash state, and transparent skipped counts for sensitive-filtered and protected records. The generic `token:` filter avoids false positives on pure-CJK design-token prose while remaining fail-closed for credentials. Existing 0.2.1/0.2.2 per-scope cloud policies migrate into a pending site-wide confirmation state while preserving cached vectors, usage and pause state. No new plugin permissions.

# 0.2.2

云端智能现可重排搜索结果、自动评分、折叠重复记忆、提示冲突并生成带引文的摘要。默认仍为基础模式，使用新功能请先升级服务端至 0.2.2 并按范围授权。

## 云端智能

- **搜索结果重排**　语义搜索仍需向量模型（Embedding）。候选充足且时间允许时，重排模型会调整搜索首页的顺序。重排超时保留原排序，语义搜索不可用时仍可用关键词搜索。
- **自动整理与评分**　后台评估记忆的重要性。下次读取会话上下文时，系统可以折叠重复内容、优先使用明确的新规则，并标出可能冲突的记忆。原文保留，可在「优化记录与用量」中逐项撤销。
- **自动摘要**　摘要附有原文引文。单独开启时摘录原句，同时开启自动整理与评分时可生成并复核摘要。校验未通过时保留原描述。
- **配置与用量**　重排、自动整理与评分、自动摘要可独立开启。每项功能可分别设置地址、密钥、模型和每日上限。启用前可查看发送的数据、每日预估和一次性历史补建量，启用后可按范围查看请求数、失败次数和 Token 用量。

## 安装与升级

1. 从发布页下载 `kettu-hybrid-memory-0.2.2.tar.gz` 和配套的 `.sha256` 文件。校验后解压至新目录，使用 Node.js 24 或更高版本运行 `npm run deploy`，也可按部署指南使用 Docker。手动安装插件请下载并校验 `kettu-hybrid-memory-0.2.2-plugin.zip`。
2. **升级前先备份数据库和私有配置。** 如已有 `*.models.enc`，请单独备份该文件并与服务令牌分开保管。先在副本上验证服务端升级。用 `--from` 从快照新建的部署会获得新令牌，需重新配置模型连接并授权。0.2.1 插件可继续连接 0.2.2 服务端，本次没有新增插件权限。
3. 在管理页「智能设置」按全局、项目或机器人分别授权。旧版仅授权生成建议或手动摘要的范围，需重新确认后才会自动处理。新启用的功能默认只处理授权后新增或修改的记忆，历史记忆需另行勾选。模型服务商可能按用量收费。

[部署指南](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.2/README.md) · [升级与备份](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.2/OPERATIONS.md) · [云端智能与用量](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.2/docs/ai-setup.md) · [后续计划](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.2/ROADMAP.md)

## English

Server 0.2.2 adds optional search reranking, automatic scoring, duplicate folding, conflict flags and cited summaries. Basic mode remains the default. Upgrade the server first, then review the data sent, usage estimates and consent for each scope. Previously manual suggestions or summaries require renewed consent for automation. Staging a snapshot with `--from` generates a new token and resets cloud consent. Historical backfill requires a separate opt-in. No new plugin permissions.

# 0.2.1

默认使用基础模式，无需模型密钥。新增重复记忆合并、重要性评分、冲突核对、到期归档与可恢复清理。自动合并、归档和清理均需单独开启。云端智能按范围授权，处理历史记忆需另行确认。插件权限不变。升级前请先[备份并在副本上验证](OPERATIONS.md)。

- Added opt-in, per-scope cloud search, relationship and score suggestions, reversible effective dates and evidence-checked drafts. Model calls run outside writes and session startup. See [setup](docs/ai-setup.md).
- Added reversible merges, explainable session ranking and manual overrides.
- Added local conflict suggestions, per-scope previews, protection, archives, expiry and recoverable cleanup. Automated changes require opt-in. No new Kettu permission.
- Migrates SQLite schema 1 to 2. Back up first and stage on a copy. The 0.2.1 plugin can still use core functions on a 0.2.0 server.

# 0.2.0

- Added a same-origin bilingual manager, connection diagnostics and read-only scope-specific similarity hints.
- Added explicit off, local and remote embedding modes. Existing key-only deployments must choose a mode.
- Automatic trash expiry now requires AUTO_PURGE_TRASH=true. Existing retention periods apply only after opt-in.
- Added private setup, staged upgrade, full SQLite snapshot and restore, and explicit migration preview, apply and verification. The importer requires a source path and explicit target for network operations.
- Added normalized source and plugin packaging and a manual multi-platform release workflow. Upgrade the server before the plugin. See OPERATIONS.md.

# 0.1.1

- Purging now removes revision history. Added a one-time SQLite migration and a startup retention sweep.
- Trash actions bind to one deletion, expire on restore and use short IDs. Older clients must upgrade.
- Memory, index and revision writes commit together. Delayed updates detect edited, deleted and recreated targets.
- Migration preserves scope keys and trash, checks lengths and splits payloads. Ambiguous project mappings block uploads.
- Search merges substring, keyword and compatible vector candidates, checks active versions and returns full paginated totals. Added vector rebuilding.
- Fixed first-entry context limits, malformed health responses and unsafe deployment defaults. Added an icon, license text, benchmark and deployment notes.

Back up before upgrading. See README.md for schema and client compatibility.
