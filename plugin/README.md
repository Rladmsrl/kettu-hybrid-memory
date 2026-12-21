# 混合记忆 · Hybrid Memory 0.2.4

自建 Kettu 记忆库，内置中英文语义搜索，基础模式无需模型密钥，支持查看修订和找回误删内容。

需独立部署记忆服务 · Kettu ≥ 0.1.77 · Tier 2 · 仅申请 `network.custom` 权限

## 0.2.4 更新

基础模式内置中英双语语义模型：不外发、零配置，就能用语义搜索、相似记忆提示和疑似重复与冲突核对。云端向量不可用或搜索词不能外发时也会改用本地向量。使用新功能请先升级服务端至 0.2.4。

切回基础模式时，自动评分、摘要和重复折叠暂停生效。再次开启对应功能时，选择「旧记忆仅恢复本机缓存，不补建」即可复用有效结果，不会为旧记忆新建外发任务。如需处理其余旧记忆，请单独授权补建。

默认模型使服务进程占用约 500 MB 内存，小内存主机自动改用轻量模型。升级前先备份数据库和私有配置，旧记忆会在后台自动建索引。插件权限不变。[完整更新日志](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.4/CHANGELOG.md) · [内置语义搜索](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.4/docs/local-semantic.md) · [升级与回退](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.4/OPERATIONS.md)

## 首次连接

1. **部署服务**　从[发布页](https://github.com/Rladmsrl/kettu-hybrid-memory/releases/tag/v0.2.4)下载 `kettu-hybrid-memory-0.2.4.tar.gz` 和配套的 `.sha256` 文件。校验后解压至新目录。安装 Node.js 24 或更高版本，在含 `package.json` 的目录运行 `npm run deploy` 并保持终端运行。也可按[部署指南](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.4/README.md)使用 Docker 镜像 `ghcr.io/rladmsrl/kettu-hybrid-memory:0.2.4`。
2. **填写服务地址**　用浏览器打开记忆管理页，将根地址填入插件设置。本机默认 `http://127.0.0.1:8787`，改过端口请填实际端口。远程请用 HTTPS。不要附加 `/v1` 或 `/healthz`。
3. **填写 API 令牌**　从服务端首次启动生成的 `.env` 复制 `API_TOKEN=` 等号右侧的值，不加 `Bearer` 前缀。模型密钥只在服务端配置。
4. **检查连接**　保存后查看状态。认证失败请核对令牌，连接失败请检查地址和网络权限。确认正常并备份后，在 Kettu 的记忆设置中为全局、项目或机器人选择「混合记忆」。原有记忆需[单独迁移](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.4/OPERATIONS.md)。

记忆服务接收记忆内容、来源和搜索词。一个 API 令牌可以读写、导出和删除全部范围内的记忆。请妥善保管令牌，需要隔离数据时请使用独立服务。

## 基础模式（默认）

无需模型密钥，零配置。服务端内置中文语义模型，在本机完成语义搜索、相似记忆提示和疑似重复与冲突核对，记忆、搜索词和向量都不会外发。在管理页保持登录状态并选择范围，新建、编辑、搜索或移入回收站，查看修订历史，从归档和回收站恢复记录或手动永久清除回收站条目。

- 在「活跃记忆」新建或编辑标题、摘要与正文，调整重要性、到期时间与保护状态，也可归档或移入回收站。
- 在「重复与冲突」对照原文和来源，语义相近的记忆对会标出相似度。合并保留一条，另一条可从归档恢复。
- 在「整理策略与记录」预览自动合并、到期归档和清理。三项默认关闭，可分别开启。自动合并只处理完全相同的记录，清理只将到期归档移入回收站。

## 云端智能（可选）

打开管理页「智能设置 → 模型连接」，配置向量模型（Embedding）。在「功能开关」中切换全站云端智能模式并确认授权。云端语义搜索不可用时自动改用内置语义或关键词搜索。

- **结果重排**　候选充足且时间允许时，调整搜索首页的结果顺序。
- **自动整理与评分**　评估重要性，在会话中折叠重复内容、提示冲突并优先使用明确的新规则。
- **自动摘要**　摘录原句并附上引文。同时开启自动整理与评分时，可生成并复核摘要。

三项功能可独立开启。每项均可设置服务地址、模型密钥、模型 ID 和全站每日上限。确认后自动运行，关闭管理页也会继续处理。原文保留，可在「优化记录与用量」查看调用情况、跳过统计或逐项撤销自动优化。

模式、连接与额度全站统一生效，覆盖全局、所有项目和所有机器人（含后续新增范围），不支持按范围单独设置；检索、去重、冲突与摘要仍严格按范围隔离。新启用的功能默认只处理授权后新增或修改的记忆，可在切换时勾选历史或点击「一键索引全部旧数据」一次补齐语义索引。模型服务商可能收到搜索词、记忆全文或片段、更新时间、摘要和引文，并按用量收费。启用前可查看[数据范围与用量预估](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.4/docs/ai-setup.md)。

## 后续计划

计划改进中英文检索和冲突识别，增加召回反馈与草稿编辑。根据当前对话主动召回记忆仍需 Kettu 提供相应接口。[查看路线图](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.4/ROADMAP.md)

## English

**What changed in 0.2.4**　Basic mode now includes built-in semantic search. A Chinese/English embedding model runs on your server for hybrid search, similar-memory hints and semantic duplicate review, with zero configuration and nothing sent out. Cloud mode falls back to these local vectors when cloud embedding is unavailable. Switching to Basic pauses automatic optimizations. Re-enable matching features and choose cache-only restoration to reuse valid results without scheduling work for older entries. The service uses about 500 MB with the default model. Small hosts get a compact model automatically. Upgrade the server before the plugin and back up first. No new permissions. [Changelog](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.4/CHANGELOG.md)

**Setup**　Verify the [server archive](https://github.com/Rladmsrl/kettu-hybrid-memory/releases/tag/v0.2.4), extract it into a new directory and run `npm run deploy` with Node.js 24+ or use the [Docker instructions](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.4/README.md). Enter the management page base URL without `/v1` or `/healthz`. Use `http://127.0.0.1:8787` locally by default and HTTPS remotely. Paste only the `API_TOKEN` value from the server `.env` without `Bearer`. Check connectivity before choosing Hybrid Memory in Kettu. [Migrate existing memories separately](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.4/OPERATIONS.md).

**Basic mode**　Create, edit, search by keyword and meaning (built-in on-server model, nothing sent out), review duplicates and conflicts, adjust importance, soft-delete and recover or permanently purge records without model keys. Exact merging, expiry and cleanup are opt-in. Cleanup moves expired archives to recoverable trash. The server receives memory text, source metadata and queries. One token can read, write, export and delete across all scopes. Keep separate servers for separate trust boundaries. Permanent deletion removes live history. Backups, disk pages and provider logs may retain copies.

**Optional cloud intelligence**　Configure Embedding for semantic search and switch the server to Cloud mode site-wide. Keyword search remains available on model failure. Reranking, automatic scoring and organization, and cited summaries are independent options. Each feature has its own endpoint, key, model and site-wide daily limit. New features process new or edited records by default; backfill history during setup or run one-click vector backfill. Providers may receive queries, full memories or excerpts, timestamps, drafts and quotes. Charges may apply. [Check data and usage estimates](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.4/docs/ai-setup.md) before enabling. Review skipped counts and undo automatic changes in Activity & usage.

**Roadmap**　Plans include better Chinese and English search, conflict detection, recall feedback and draft editing. Proactive recall based on the current conversation depends on Kettu support.
