# 混合记忆 · Hybrid Memory 0.2.6

自建中英文语义记忆库，在输入框查项目记忆，用选中的记忆预填新会话，随时查看检索状态。

需独立部署记忆服务 · Kettu ≥ 0.1.98 · Tier 2 · 申请 `network.custom` 与 `sessions.summary` 权限

## 0.2.6 更新

- **查找记忆**　在输入框的「+」菜单里点「查找记忆」。独立快捷按钮默认隐藏，需要时可在插件页开启。已有会话优先使用它所属的项目。新会话从 Kettu 0.1.109 起支持识别所选项目。没有项目时显示全局，有项目时可切换到全局。留空查最近更新，每次最多 10 条。侧边栏继续支持跨范围检索、分页、修订历史与回收站。
- **用记忆开始新会话**　在详情页点「用此记忆新建会话」，或在查找结果下方展开多选，在同一范围内选 1 至 5 条。Kettu 0.1.111+ 会预填引用文本，由你检查、补充任务并发送。项目记忆打开所属项目，全局记忆沿用窗口所选项目，机器人记忆打开无项目草稿。项目不可用时不会改投其他项目。旧版可在详情页展开「复制原文」手动选取。
- **保存草稿**　从输入框的「+」菜单点「将草稿存入记忆」，确认范围与内容后保存。最多 8,000 字。超过 2,000 字时，保留全文开关开启且正文未改才会保存全文。插件仅在运行内存中暂存最近 5 份待确认草稿。失效时可从原输入框重新打开。对话中的消息和选区仍可用「存入混合记忆」保存。
- **用量与状态**　输入框下方显示当前检索模式，点击可打开侧边栏工作台。用量页显示活跃记忆、服务状态、索引进度、回收站和当日全站云端调用（UTC）。点「核对重复与冲突」可按范围预览前 10 对，在服务管理页处理。旧版总览卡仍可用。

**权限与数据**　沿用 `network.custom` 和 `sessions.summary`。Kettu 在点击输入框入口时会传递草稿。「查找记忆」忽略草稿，只有显式保存才会上传草稿内容。查找表单与全局搜索中的搜索词会发到自建服务。不会监听每轮消息。新会话草稿由 Kettu 管理，发送前请核对接收项目和模型。

已有 0.2.5 服务端只需更新插件，不涉及数据库变更。连接 0.2.4 时仍可回退逐范围查询。[完整更新日志](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.6/CHANGELOG.md) · [内置语义搜索](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.6/docs/local-semantic.md) · [升级与回退](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.6/OPERATIONS.md)

## 首次连接

1. **部署服务**　从[发布页](https://github.com/Rladmsrl/kettu-hybrid-memory/releases/tag/v0.2.6)下载 `kettu-hybrid-memory-0.2.6.tar.gz` 和配套的 `.sha256` 文件。校验后解压至新目录。安装 Node.js 24 或更高版本，在含 `package.json` 的目录运行 `npm run deploy` 并保持终端运行。也可按[部署指南](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.6/README.md)使用 Docker 镜像 `ghcr.io/rladmsrl/kettu-hybrid-memory:0.2.6`。
2. **填写服务地址**　用浏览器打开记忆管理页，将根地址填入插件设置。本机默认 `http://127.0.0.1:8787`，改过端口请填实际端口。远程请用 HTTPS。不要附加 `/v1` 或 `/healthz`。
3. **填写 API 令牌**　从服务端首次启动生成的 `.env` 复制 `API_TOKEN=` 等号右侧的值，不加 `Bearer` 前缀。模型密钥只在服务端配置。
4. **检查连接**　保存后查看状态。认证失败请核对令牌，连接失败请检查地址和网络权限。确认正常并备份后，在 Kettu 的记忆设置中为全局、项目或机器人选择「混合记忆」。原有记忆需[单独迁移](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.6/OPERATIONS.md)。

记忆服务接收记忆内容、来源和搜索词（含通过 Kettu 全局搜索输入的关键词）。一个 API 令牌可以读写、导出和删除全部范围内的记忆。请妥善保管令牌，需要隔离数据时请使用独立服务。

## 基础模式（默认）

无需模型密钥，零配置。服务端内置中文语义模型，在本机完成语义搜索、相似记忆提示和疑似重复与冲突核对，记忆、搜索词和向量都不会外发。在 Kettu 侧边栏即可完成搜索、查看修订、新建、编辑与回收站恢复；在完整 Web 管理页可进一步做重复与冲突核对、归档恢复和整理策略配置。

- 在「活跃记忆」新建或编辑标题、摘要与正文，调整重要性、到期时间与保护状态，也可归档或移入回收站。
- 在「重复与冲突」对照原文和来源，语义相近的记忆对会标出相似度。合并保留一条，另一条可从归档恢复。
- 在「整理策略与记录」预览自动合并、到期归档和清理。三项默认关闭，可分别开启。自动合并只处理完全相同的记录，清理只将到期归档移入回收站。

## 云端智能（可选）

打开管理页「智能设置 → 模型连接」，配置向量模型（Embedding）。在「功能开关」中切换全站云端智能模式并确认授权。云端语义搜索不可用时自动改用内置语义或关键词搜索。

- **结果重排**　候选充足且时间允许时，调整单范围搜索首页的结果顺序。
- **自动整理与评分**　评估重要性，在会话中折叠重复内容、提示冲突并优先使用明确的新规则。
- **自动摘要**　摘录原句并附上引文。同时开启自动整理与评分时，可生成并复核摘要。

三项功能可独立开启。每项均可设置服务地址、模型密钥、模型 ID 和全站每日上限。确认后自动运行，关闭管理页也会继续处理。原文保留，可在「优化记录与用量」查看调用情况、跳过统计或逐项撤销自动优化。

模式、连接与额度全站统一生效，覆盖全局、所有项目和所有机器人（含后续新增范围），不支持按范围单独设置；检索、去重、冲突与摘要仍严格按范围隔离。新启用的功能默认只处理授权后新增或修改的记忆，可在切换时勾选历史或点击「一键索引全部旧数据」一次补齐语义索引。模型服务商可能收到搜索词、记忆全文或片段、更新时间、摘要和引文，并按用量收费。启用前可查看[数据范围与用量预估](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.6/docs/ai-setup.md)。

## 后续计划

计划改进中英文检索和冲突识别，增加召回反馈与草稿编辑。[查看路线图](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.6/ROADMAP.md)

## English

**What changed in 0.2.6**　Find memories and Save draft to memory share the composer’s + menu. Enable the optional lookup button on the plugin page for one-click access. Kettu 0.1.109+ passes the selected project in New session. On 0.1.111+, select up to five memories in one scope to prefill a new draft. Project memories target their project, global ones use the current selection and bot memories open without a project. Nothing is automatically sent. Lookup ignores the unsent draft. Save it explicitly via the composer menu and confirmation form. The status bar shows search health. Usage shows indexing and UTC cloud totals with on-demand pair review. No extra permissions or server upgrade from 0.2.5 required. [Changelog](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.6/CHANGELOG.md)

**Setup**　Requires Kettu 0.1.98+. Verify the [server archive](https://github.com/Rladmsrl/kettu-hybrid-memory/releases/tag/v0.2.6), extract it into a new directory and run `npm run deploy` with Node.js 24+ or use the [Docker instructions](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.6/README.md). Enter the management page base URL without `/v1` or `/healthz`. Use `http://127.0.0.1:8787` locally by default and HTTPS remotely. Paste only the `API_TOKEN` value from the server `.env` without `Bearer`. Check connectivity before choosing Hybrid Memory in Kettu. [Migrate existing memories separately](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.6/OPERATIONS.md).

**Basic mode**　Create, edit, search by keyword and meaning (built-in on-server model, nothing sent out), review duplicates and conflicts, adjust importance, soft-delete and recover or permanently purge records without model keys. Exact merging, expiry and cleanup are opt-in. Cleanup moves expired archives to recoverable trash. The server receives memory text, source metadata and queries. One token can read, write, export and delete across all scopes. Keep separate servers for separate trust boundaries. Permanent deletion removes live history. Backups, disk pages and provider logs may retain copies.

**Optional cloud intelligence**　Configure Embedding for semantic search and switch the server to Cloud mode site-wide. Keyword search remains available on model failure. Reranking, automatic scoring and organization, and cited summaries are independent options. Each feature has its own endpoint, key, model and site-wide daily limit. New features process new or edited records by default; backfill history during setup or run one-click vector backfill. Providers may receive queries, full memories or excerpts, timestamps, drafts and quotes. Charges may apply. [Check data and usage estimates](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.6/docs/ai-setup.md) before enabling. Review skipped counts and undo automatic changes in Activity & usage.

**Roadmap**　Plans include better Chinese and English search, conflict detection, recall feedback and draft editing.
