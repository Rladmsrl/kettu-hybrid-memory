# 迁移、恢复与排障 / Operations

## 先备份 / Snapshot first

以下命令使用新版本源码工具，路径仅为示例。先核实源文件和空闲端口。不要在生产目录试跑。快照工具支持 SQLite 结构版本 1（0.1.1、0.2.0）和版本 2（0.2.1–0.2.6）。新服务首次打开结构版本 1 的数据库时，会在事务中升级到版本 2，并回填重要性标记。0.2.2–0.2.6 会按需补充智能功能、网页会话与本地语义向量（`local_vectors`，可重建）表，0.2.4 起为 `ai_auto` 增加可空的 `paused_for` 字段，保存暂停结果对应的模型配置摘要。0.2.5 与 0.2.6 无数据库结构变更，结构版本仍为 2。用全新目录保存每次备份。升级切换前暂停写入，确保最后一次快照含全部更改。在线备份使用 SQLite backup API，含已提交 WAL、三层内容、回收站、修订、FTS 与向量。不要只复制打开中的 .db。逻辑导出缺少修订、向量、合并关系与策略。

```sh
npm run backup -- ../old/data/memory.db ../snap-01
npm run verify:backup -- ../snap-01
npm run restore -- ../snap-01 ../restore-rehearsal
```

快照目录含 memory.db 与 manifest.json。清单包含 SHA-256、各范围条数、回收站数、归档数（版本 2）、向量数、修订和索引总数。工具检查 SQLite 完整性、外键、版本、FTS 行映射与摘要。恢复拒绝已有目录，在复制后再验一次。失败的目标目录不要用于启动，排查后换新目录重试。清单可发现意外损坏，防篡改还需独立保管可信摘要。配置、令牌、原始 Markdown 和插件设置另行加密备份。配套 Compose 使用宿主机 `./data`，用宿主机工具备份前请先停止目标容器，避免跨虚拟机锁问题。

### 使用预构建镜像和 Docker 数据卷

README 中的 `docker run` 示例把数据存放在命名卷 `khm-025-data`。在宿主机的私有空目录执行以下命令，将容器名和快照名替换为实际值。下面的容器内工具使用在线备份，执行时需保持容器运行。最终切换前先暂停对该实例的写入，确保没有后续变更。

```sh
docker exec khm-025 node scripts/snapshot.mjs backup /data/memory.db /data/snap-01
docker exec khm-025 node scripts/snapshot.mjs verify /data/snap-01
docker cp khm-025:/data/snap-01 ./snap-01
```

确认每一步成功再继续。将复制出的目录存到独立的安全位置，另行备份服务端 `.env`。如果在管理页保存过模型连接，还需单独保存 `/data/memory.db.models.enc`，与令牌分开保管。卷内快照仍占空间，后续备份请换新名称。可在新源码目录运行下方的 `--from` 命令演练恢复。

Use the commands above with explicit paths. Back up the matching configuration and credentials separately. Treat even the inventory as sensitive. Keep an independent trusted checksum. Test a restore into a **new** directory. A logical export cannot replace a full snapshot.

## 升级与回退 / Stage and roll back

在另一个全新解压目录运行下列命令。它直接从已校验的快照恢复到新建的 ./data，生成新令牌，按基础模式启动。使用配套 Compose 时在 `--from` 前加 `docker`。不要同时使用上一步的演练目录。

```sh
npm run deploy -- --from ../snap-01 --port 18788
```

用新地址 http://127.0.0.1:18788/ 和新令牌核对状态、作用域条数、典型搜索、历史与回收站。先用合成库演练。确认后才切换插件、地址、令牌及记忆层。旧库和旧配置保持独立。回退时暂停新写入、另存新快照、人工对账新增变更，再恢复配套旧服务、插件及路由。禁止用旧程序打开新库。旧版可能启动即清理过期回收站。仅在显式配置 AUTO_PURGE_TRASH=true 后，服务才会在启动时和每天永久清除普通回收站中超过 TRASH_RETENTION_DAYS（默认 90）的已删除记录与历史。由过期清理移入的记录始终排除在此规则外。插件中的手动永久清除仍会生效。请先评估风险。

Stage the snapshot in a fresh release directory on another port. Compare counts, scopes, history, trash and search results before changing plugin settings. To roll back, freeze writes, save another snapshot and reconcile the delta. Return to the old service, data and plugin as a set. Earlier servers may purge trash on startup. Automatic purge of ordinary trash requires explicit opt-in. Deploying with --from disables all three automation switches on the staged copy. Raw restore preserves every rule.

### 整理策略与数据恢复

- `npm run restore` 原样复制数据库，保留整理策略、模型授权和排队任务。配上相同连接后启动副本可能恢复自动整理和模型调用。请勿将原样恢复的副本与原服务同时用于生产。
- `npm run deploy -- --from` 和 `npm run setup -- --from` 会在新副本上关闭自动合并、到期归档和清理，并清除云端授权、待处理任务、未采纳建议和自动优化结果。评分开关、天数、保护、合并来源和历史保留。原快照不变。新令牌无法解密旧的模型连接文件，请在新管理页重新配置模型并全站确认授权，按需另选历史补建。
- 保留原数据库和连接的升级方式沿用旧的服务令牌。从 0.2.1 / 0.2.2 升级至 0.2.4+ 时，旧版按范围保存的云端策略会自动收敛为全站待确认状态，并保留已有向量、当日用量与暂停状态，需在管理页核对并重新确认全站授权。
- 合并会把另一条原文独立归档。其内容与修订可单独恢复。删除或清除保留项不会清除已归档的副本。处理敏感信息时请核对归档、备份和回收站。
- `/v1/export` 默认只导出活跃记忆。可用 `includeArchived=true` 和 `includeDeleted=true` 另行检查。逻辑导入拒绝归档和过期清理条目，新记录保留导出的评分、保护和到期时间，覆盖已有记录时保留本地属性。完整恢复请使用快照。
- 管理页与服务同源。所有 `POST /v1/manage/<action>` 使用同一个 Bearer 令牌和明确的 scope。只读操作有 info、settings、archives、review、compare、preview。手动操作有 edit、archive、restore、merge、ignore、resolve。写入使用 ref（id、pk、version），两条记录另带 peer。save 提交完整策略、preview 返回的 proof 和可选 applyNow。run 仅运行已保存策略的当前预览。收到 409 时需刷新后重新核对。

## Markdown 导入 / Import

使用经许可的记忆副本和空白隔离实例。目录结构为 global/*.md、projects/文件夹/*.md 和 bots/BotID/*.md。跳过 MEMORY.md 索引，仅支持 Kettu 标量 frontmatter，标题、描述、正文上限分别为 80、200、8000 个 Unicode 码点。必须知道宿主准确的 projectKey，不能从项目名猜测。若 project.json 没有提供，在项目映射文件中按文件夹名填写，例如 `{"app-111":"key-A","app-222":"key-B"}`。映射优先，缺失或冲突阻止上传。Bot 文件夹名必须与宿主 ID 一致。先在管理页对照作用域。勿公开日志。

```sh
node scripts/import-kettu-memories.mjs --memory-root ../memory-copy --project-map ./project-map.json --dry-run
node --env-file=.env scripts/import-kettu-memories.mjs --memory-root ../memory-copy --project-map ./project-map.json --url http://127.0.0.1:18787 --apply
node --env-file=.env scripts/import-kettu-memories.mjs --memory-root ../memory-copy --project-map ./project-map.json --url http://127.0.0.1:18787 --verify
```

确认当前 shell 没有覆盖 API_TOKEN。预演离线验证。写入前关闭旧版向量客户端并将目标范围切回基础模式，核实目标地址。每批最多 512 KiB，逐条提交，中断后用相同副本重跑 --apply。默认跳过同范围同 ID（含回收站）。--overwrite 会覆盖活跃项并接受删除标志，可能丢失内容，勿用于常规重试。--verify 读取包含回收站的全量导出，按精确范围及 ID 比对规范化内容、来源与删除时间，额外记录或差异都返回非零。创建和更新时间不参与逐项比对。保留源副本，确认检索及历史符合预期后再决定切换。Markdown 不含完整修订历史。

Preview a trusted Markdown copy with --dry-run. Map project folders to exact host keys. Use --apply only against the intended isolated server. Retry without --overwrite to preserve existing IDs. Use --verify for a full logical comparison including trash. Extra records, missing entries or changed content require manual review. Keep the originals.

## 云端智能与旧版向量 / Cloud intelligence and legacy embeddings

新部署默认基础模式，自带不外发的[内置语义搜索](docs/local-semantic.md)（约占 500 MB 内存，小内存主机自动用轻量模型，`LOCAL_EMBEDDING=off` 可关闭）。全站启用语义检索和可选模型请看[云端智能接入指南](docs/ai-setup.md)。旧版全库向量配置单独保留，开启后不能同时启用云端智能功能。0.2.2+ 管理页保存的模型连接位于数据库旁的 `*.models.enc`，不包含在 SQLite 快照内。请单独备份并分开保管服务令牌，轮换令牌会同时令旧网页会话失效，轮换前参照接入指南重新配置。快照包含已确认的评分和生效关系，逻辑导出不包含这些附加表。恢复快照到新部署时选用 setup 的分阶段恢复流程，重新核对授权。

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
| API / version | 检查反向代理和版本。插件兼容 0.2.x 服务端，自动整理需 0.2.2+，全站云端智能与网页会话需 0.2.3+，内置语义搜索需 0.2.4+，跨范围混合搜索接口需 0.2.5+（连 0.2.4 时插件自动回退逐范围查询）。Cloud automation requires 0.2.2+; site-wide cloud & web sessions require 0.2.3+; built-in semantic search requires 0.2.4+; cross-scope search endpoint requires 0.2.5+ (0.2.4 servers fall back gracefully). |
| off / untested | 未启用或本进程尚未请求向量。Run a synthetic query before relying on it. |
| degraded / ready | 最近一次向量请求失败或成功。核对模型、覆盖率、维度和延时。Check last request and coverage. |

Use local mode with an OpenAI-compatible loopback endpoint. No cloud fallback. Remote mode requires explicit HTTPS, model and key. Reindex only with consent to send every active entry. The optional `TEST_APPLE_NL=1 npm test` needs macOS, Swift and installed English and Simplified Chinese sentence models. It computes real vectors for synthetic queries and documents and serves them through a temporary loopback protocol fixture, independently per language. This measures neither a production provider nor cross-language retrieval.
