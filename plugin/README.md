# Kettu Hybrid Memory 0.2.0

Kettu ≥ 0.1.77 · Tier 2 · network.custom

## 安装与管理
插件需要独立服务。使用发行方提供并校验过的 kettu-hybrid-memory-0.2.0.tar.gz，在新目录解压。安装 Node 24+ 后运行 npm run deploy，或使用 Docker Compose 运行 npm run deploy -- docker。打开 http://127.0.0.1:8787/ 管理记忆（改端口后使用实际地址），/healthz 只检查进程。远程部署使用可信 HTTPS。

在插件设置填服务地址和服务端 .env 中的 API_TOKEN 值，保存后看状态。认证失败时核对令牌，连接失败时检查服务和网络权限，向量故障时仍可使用关键词。备份后在设置的记忆页按需选择全局、项目或 Bot。原有记忆不会自动迁移，导入、备份和回滚见源码包 OPERATIONS.md。

管理页提供搜索、修订历史、回收站恢复和只读相似提示。默认不清理回收站，不自动合并。一个令牌可读写、导出、删除全部作用域。服务接收记忆、来源和查询。默认仅全文检索，启用向量后提供方也会收到内容和查询。

## Setup and management
This plugin requires a separate server. Verify the distributor's kettu-hybrid-memory-0.2.0.tar.gz and extract into a fresh directory. With Node 24+ run npm run deploy or use npm run deploy -- docker with Docker Compose. Manage at http://127.0.0.1:8787/ or your chosen port. /healthz checks liveness only. Use trusted HTTPS remotely.

Save the server URL and API_TOKEN value from the server's .env in plugin settings. Check status. Verify the token on auth failure and service and network permissions on connection failure. Vector failures fall back to keywords. Back up first, then select layers in Settings › Memory. Existing memories stay in place. See OPERATIONS.md in the source bundle for import, backup and rollback.

Search by scope, inspect revisions and read-only similarity hints, or restore trash. Automatic trash cleanup is off by default. No automatic merging. One token can read, write, export and delete across all scopes. Content, source metadata and queries reach the server. Search defaults to keywords. Optional embeddings send content and queries to the provider.

Purge removes live history. Backups, disk pages and provider logs may retain copies. Use separate servers for separate trust boundaries.

## 后续迭代计划

以下功能尚未上线，版本安排暂定。

- v0.3 · 记忆整理：识别重复记忆，支持确认后合并或按需启用自动合并。为记忆评估重要性，让关键偏好优先保留。
- v0.4 · 冲突与过期管理：标出相互矛盾的记录，供你选择保留哪一条。过时记忆先归档，可选择启用自动清理。
- v0.5 · 主动召回：根据当前对话找回相关经验，减少手动搜索。该功能取决于 Kettu 是否提供相应的对话上下文接口。

## Roadmap

These features are planned for future releases. Version targets may change.

- v0.3 · Organization: Detect duplicates and let you review merges or opt in to automatic merging. Score importance to prioritize key preferences.
- v0.4 · Conflicts and retention: Flag conflicting memories so you can choose which to keep. Archive stale entries first, with optional automatic cleanup.
- v0.5 · Proactive recall: Bring up relevant memories during a conversation. This depends on Kettu providing access to the current conversation context.
