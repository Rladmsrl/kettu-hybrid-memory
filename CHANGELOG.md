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
