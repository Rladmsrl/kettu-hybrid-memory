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
