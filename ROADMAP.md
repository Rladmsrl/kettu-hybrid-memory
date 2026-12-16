# 接口边界与路线图 / Roadmap

以下版本仅为讨论顺序，无发布日期承诺。不得以真实记忆开展自动合并、自动裁决或淘汰实验。先在合成数据和可回滚副本上验收。

## 0.2.0 范围

Kettu 0.1.77 的 memoryBackend 提供 getStatus、getSessionContext、list、get、create、update、delete，作用域为 global、project、bot。标题、描述、正文上限为 80、200、8000 个字符，list 查询最多 200 个字符，每页最多 100 条。会话启动时仅获得 scope、maxBytes 和可选 projectName，按更新时间在预算内返回最多 200 条摘要。宿主上下文时限 1.5 秒，状态 5 秒。插件请求分别限 1.2 秒和 4 秒。仅申请 network.custom。

同源管理页通过 POST /v1/memory/similar 传入 scope 和 id。仅比较同范围活跃记录，排除自身与回收站。最多 10 条，展示完全一致、规范化字符双字集合的 Dice 重叠度（源集合至少 5 个且分数 ≥ 0.80）或已存兼容向量的余弦值（≥ 0.93）。不发向量请求，不写入、合并或删除。阈值仅供初筛，短句、否定、数字和模板可能误判。RRF 用于检索排序，分值不表示概率。全范围扫描有延迟，参见 BENCHMARK.md。

## 未来验收 / Future acceptance criteria

| 暂定 | 风险与边界 | 通过条件 |
| --- | --- | --- |
| v0.3 重复合并 | 相似内容可能对应不同主体、版本或否定含义。自动合并仅为未来独立自选功能。 | 默认仅预览差异和来源，同作用域逐项人工确认，写入前核对版本，遇并发变化拒绝，合成用例可完整撤销，跨范围写入为零。 |
| v0.3 重要性 | 服务端评分会放大近期偏差和重复偏好。 | 显示理由，可手动纠正、关闭与保护。对照冷热样例和同义改写验证排序，不据评分删除或绕过字节预算。 |
| v0.4 矛盾检测 | 时间变化、条件和否定容易误报。 | 同屏列出双方来源、日期和依据。以否定、条件变动、时间变化与无冲突对照组记录误报和漏报，允许忽略，不自动裁决。 |
| v0.4 自动淘汰 | 沉默不代表失效，长期偏好需要保护。 | 先预览并归档，可恢复、可豁免，保护项和跨域项零误处置。自动清理必须另行授权并留审计，区别于用户已删除记录的回收站保留策略。 |
| v0.5 随对话主动召回 | 启动钩子缺少当轮文本。用户会话 session.beforeSend 和 prompt.attach 不能保证每轮、Bot 或精确范围。读取内容需要高风险 sessions.content，摘要需 sessions.summary。 | 显式授权后才可试验。验证主体到范围的准确映射、最小摘要、字节与时限、来源标记和提示注入防护。拒绝授权、超时、映射不明时不附加、不阻塞、不外发。跨项目和 Bot 泄漏为零。 |

Tentative only. v0.3 targets reversible, reviewed duplicate merges with any automation separately opt-in, and explainable, correctable importance ranking. v0.4 targets evidence-based conflict review and reversible archival with protected entries. Automated removal requires separate consent. v0.5 depends on host permissions and reliable scope mapping for conversational recall. Missing consent or ambiguous context must leave prompts unchanged. No new conversation permission is requested in 0.2.0.
