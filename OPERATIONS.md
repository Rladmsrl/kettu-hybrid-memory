# 迁移、恢复与排障 / Operations

## 先备份 / Snapshot first

以下命令使用新版本源码工具，路径仅为示例。先核实源文件和空闲端口。不要在生产目录试跑。数据库须来自 0.1.1 或 0.2.0（SQLite user_version 1）。用全新目录保存每次备份。升级切换前暂停写入，确保最后一次快照含全部更改。在线备份使用 SQLite backup API，含已提交 WAL、三层内容、回收站、修订、FTS 与向量。不要只复制打开中的 .db。逻辑导出缺少修订和向量。

```sh
npm run backup -- ../old/data/memory.db ../snap-01
npm run verify:backup -- ../snap-01
npm run restore -- ../snap-01 ../restore-rehearsal
```

快照目录含 memory.db 与 manifest.json。清单包含 SHA-256、各范围条数、回收站数、向量数、修订和索引总数。工具检查 SQLite 完整性、外键、版本、FTS 行映射与摘要。恢复拒绝已有目录，在复制后再验一次。失败的目标目录不要用于启动，排查后换新目录重试。清单可发现意外损坏，防篡改还需独立保管可信摘要。配置、令牌、原始 Markdown 和插件设置另行加密备份。Docker 使用相同的宿主机 ./data，备份前先停目标容器，避免跨虚拟机锁问题。

Use the commands above with explicit paths. Back up the matching configuration and credentials separately. Treat even the inventory as sensitive. Keep an independent trusted checksum. Test a restore into a **new** directory. A logical export cannot replace a full snapshot.

## 升级与回退 / Stage and roll back

在另一个全新解压目录运行下列命令。它直接从已校验的快照恢复到新建的 ./data，分配新的令牌并关闭向量和自动清理。Docker 方案在 --from 前加 docker。不要同时使用上一步的演练目录。

```sh
npm run deploy -- --from ../snap-01 --port 18788
```

用新地址 http://127.0.0.1:18788/ 和新令牌核对状态、作用域条数、典型搜索、历史与回收站。先用合成库演练。确认后才切换插件、地址、令牌及记忆层。旧库和旧配置保持独立。回退时暂停新写入、另存新快照、人工对账新增变更，再恢复配套旧服务、插件及路由。禁止用旧程序打开新库。旧版可能启动即清理过期回收站。默认不清理的新版本仅在显式配置 AUTO_PURGE_TRASH=true 后才会在启动及每日永久清除超过 TRASH_RETENTION_DAYS（默认 90）的已删除记录与历史。请先评估风险。

Stage the snapshot in a fresh release directory on another port. Compare counts, scopes, history, trash and search results before changing plugin settings. To roll back, freeze writes, save another snapshot and reconcile the delta. Return to the old service, data and plugin as a set. Earlier servers may purge trash on startup. Automatic purge requires explicit opt-in in 0.2.0.

## Markdown 导入 / Import

使用经许可的记忆副本和空白隔离实例。目录结构为 global/*.md、projects/文件夹/*.md 和 bots/BotID/*.md。跳过 MEMORY.md 索引，仅支持 Kettu 标量 frontmatter，标题、描述、正文上限分别为 80、200、8000 个 Unicode 码点。必须知道宿主准确的 projectKey，不能从项目名猜测。若 project.json 没有提供，在项目映射文件中按文件夹名填写，例如 `{"app-111":"key-A","app-222":"key-B"}`。映射优先，缺失或冲突阻止上传。Bot 文件夹名必须与宿主 ID 一致。先在管理页对照作用域。勿公开日志。

```sh
node scripts/import-kettu-memories.mjs --memory-root ../memory-copy --project-map ./project-map.json --dry-run
node --env-file=.env scripts/import-kettu-memories.mjs --memory-root ../memory-copy --project-map ./project-map.json --url http://127.0.0.1:18787 --apply
node --env-file=.env scripts/import-kettu-memories.mjs --memory-root ../memory-copy --project-map ./project-map.json --url http://127.0.0.1:18787 --verify
```

确认当前 shell 没有覆盖 API_TOKEN。预演离线验证。写入前关闭向量，核实目标地址。每批最多 512 KiB，逐条提交，中断后用相同副本重跑 --apply。默认跳过同范围同 ID（含回收站）。--overwrite 会覆盖活跃项并接受删除标志，可能丢失内容，勿用于常规重试。--verify 读取包含回收站的全量导出，按精确范围及 ID 比对规范化内容、来源与删除时间，额外记录或差异都返回非零。创建和更新时间不参与逐项比对。保留源副本，确认检索及历史符合预期后再决定切换。Markdown 不含完整修订历史。

Preview a trusted Markdown copy with --dry-run. Map project folders to exact host keys. Use --apply only against the intended isolated server. Retry without --overwrite to preserve existing IDs. Use --verify for a full logical comparison including trash. Extra records, missing entries or changed content require manual review. Keep the originals.

## 向量与诊断 / Embeddings and diagnostics

Node 本机部署可在 .env 显式设置以下三行。先换成已安装模型的真实标识和服务端口。仅支持回环 IP 的 /v1，向其 POST /embeddings。默认不带密钥，可选 EMBEDDING_API_KEY。禁止重定向，不会切到云端。本机模型服务自身也应禁用转发和日志。容器回环只指容器内，使用宿主模型时选择 Node 方案。

```ini
EMBEDDING_MODE=local
EMBEDDING_BASE_URL=http://127.0.0.1:11434/v1
EMBEDDING_MODEL=your-installed-model
```

远程模式 remote 必须明确设置 HTTPS 基址、模型与密钥。重启后先用合成样例查询。获准处理全部内容并备份后才可在目标目录运行 `npm run reindex`，它会逐条发送所有活跃记录。更换模型或提供方前暂停写入并在隔离副本重建，不要复用同名异义模型。失败或并发改动会报告 skipped，核对后重试。检索仅使用模型、维度、记录版本匹配的向量。关键词始终可用。

| 现象 / Signal | 操作 / Action |
| --- | --- |
| needs_setup | 核对服务根地址和非空令牌，不带 /v1。Use the base URL. |
| Timeout / 连接失败 | 检查进程、端口、HTTPS 证书和 network.custom 授权。Check /healthz, port and permissions. |
| 401 / 403 | 核对同一实例的 API_TOKEN 值，去掉 Bearer 前缀。Check token. |
| API / version | 检查反向代理和版本。Use server and plugin 0.2.x. |
| off / untested | 未启用或本进程尚未请求向量。Run a synthetic query before relying on it. |
| degraded / ready | 最近一次向量请求失败或成功。核对模型、覆盖率、维度和延时。Check last request and coverage. |

Use local mode with an OpenAI-compatible loopback endpoint. No cloud fallback. Remote mode requires explicit HTTPS, model and key. Reindex only with consent to send every active entry. The optional `TEST_APPLE_NL=1 npm test` needs macOS, Swift and installed English and Simplified Chinese sentence models. It computes real vectors for synthetic queries and documents and serves them through a temporary loopback protocol fixture, independently per language. This measures neither a production provider nor cross-language retrieval.
