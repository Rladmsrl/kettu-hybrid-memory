# Kettu Hybrid Memory 0.2.1

Kettu ≥ 0.1.77 · Tier 2 · network.custom

## 安装与管理
插件需要独立部署的记忆服务。请从[发布页](https://github.com/Rladmsrl/kettu-hybrid-memory/releases/tag/v0.2.1)选择与插件同版本的 `kettu-hybrid-memory-0.2.1.tar.gz` 和校验文件。校验后解压至新目录。安装 Node.js 24 或更高版本，在含 `package.json` 的服务端目录运行 `npm run deploy`，并保持终端运行。也可以安装 Docker Compose 后运行 `npm run deploy -- docker`。

- **服务地址**　填写浏览器能打开记忆管理页的根地址。本机默认 `http://127.0.0.1:8787`，改过端口请使用实际端口。远程请使用 HTTPS。不要附加 `/v1` 或 `/healthz`。
- **API 令牌**　首次启动会在服务端目录生成 `.env`。只粘贴 `API_TOKEN=` 等号右侧的值，不加 `Bearer` 前缀，也不要填模型密钥。请勿公开此令牌。

保存后检查连接状态。认证失败时核对令牌，连接失败时检查服务地址和网络权限。确认连接正常并完成备份后，在 Kettu 的记忆设置中按需选择全局、项目或机器人后端。原有记忆不会自动迁移，导入、备份和回滚见服务端包内 OPERATIONS.md。

在 0.2.1 管理页选择范围，在「活跃记忆」调整重要性、到期时间与保护，在「重复与冲突」核对原文和来源。合并保留一条，另一条可从归档恢复。「整理策略与记录」中可预览后单独开启自动合并、到期归档和清理，三者默认关闭。清理只将过期归档移入回收站。恢复后自动保护。一个令牌可读写、导出、删除全部作用域。服务接收记忆、来源和查询。

默认使用基础模式，无需模型密钥。可按[部署说明](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.1/README.md)使用预构建的 Docker 镜像。在服务端配置[云端智能](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.1/docs/ai-setup.md)后，进入「智能设置」按范围授权。模型提供方可能收到查询、记忆文本或片段并产生费用，历史记忆补建需另行勾选。语义搜索不可用时仍可用关键词检索。关系与评分建议、带原文引证的摘要需人工核对。

## Setup and management
This plugin requires a separate server. Verify kettu-hybrid-memory-0.2.1.tar.gz from the [releases page](https://github.com/Rladmsrl/kettu-hybrid-memory/releases/tag/v0.2.1) and extract into a fresh directory. With Node 24+ run npm run deploy or use npm run deploy -- docker with Docker Compose. Manage at http://127.0.0.1:8787/ or your chosen port. /healthz checks liveness only. Use trusted HTTPS remotely.

Save the base URL without /v1 or /healthz. Paste only the API_TOKEN value from the server .env file, without Bearer. Check status. Verify the token on auth failure and service and network permissions on connection failure. Vector failures fall back to keywords. Back up first, then select layers in Settings › Memory. Existing memories stay in place. See OPERATIONS.md in the source bundle for import, backup and rollback.

Use the 0.2.1 server page to adjust importance, review conflicts and restore archives. Preview and opt in separately to exact merging, expiry and cleanup. Cleanup moves expired archives to recoverable trash. One token can read, write, export and delete across all scopes. Content, source metadata and queries reach the server.

Basic mode needs no model keys. See the [server guide](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.1/README.md) for the prebuilt Docker image. Optional [cloud intelligence](https://github.com/Rladmsrl/kettu-hybrid-memory/blob/v0.2.1/docs/ai-setup.md) requires per-scope consent and a separate opt-in for historical backfill. Providers may receive queries, memory text or excerpts and may charge for usage. Review suggestions and cited drafts before acting on them.

Purge removes live history. Backups, disk pages and provider logs may retain copies. Use separate servers for separate trust boundaries.

## 后续迭代计划

计划改进中英文检索和冲突识别，增加召回反馈与草稿编辑。

**主动召回**　根据当前对话找回相关经验，减少手动搜索。该功能取决于 Kettu 是否提供相应的对话上下文接口。

## Roadmap

Plans include Chinese and English retrieval improvements, better conflict detection, recall feedback and draft editing. Proactive recall during conversations depends on Kettu providing access to the current conversation context.
