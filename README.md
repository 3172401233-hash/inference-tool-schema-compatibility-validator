# inference-tool-schema-compatibility-validator

持久化工具注册表 + 工具调用状态机，覆盖 schema 版本、模型版本、conversation、tool call ID、参数、执行结果、重试与回滚。运行环境为 **Node.js 24.16.0**，零第三方依赖（仅使用 Node 内置模块与 `node:test`）。

## 要解决的问题

工具 schema 升级后，已保存的 conversation state 仍携带旧的工具定义快照与参数缓存；新模型可能继续生成已重命名或已删除的字段。若系统把校验失败结果当作普通 tool result 写回上下文，模型会反复看到同一错误并连续失败。

本项目把这条链路改成可审计、可恢复的状态机：

- 旧 conversation **不会静默映射**到不兼容 schema；跨版本参数转换只能走显式迁移规则。
- 参数重命名必须声明 `renames` 规则；字段删除必须声明 `reject` / `drop` 策略，错误带结构化 code。
- 工具已执行但结果写入 conversation 失败时，结果与待写消息持久化在 call 记录中，可在同进程或新进程恢复。
- schema 回滚会提升 registry `epoch` 并把新版本产生的缓存标记失效；每次调用的报告逐项给出 schema、可复用结果、需清空范围和重试决策。

## 本轮新增的硬保证

- **无效调用绝不执行**：schema 校验失败、无迁移路径、conversation 已被显式失效时，调用在执行器之前阻断（`validation_failed` / `schema_blocked`），且 `retry.autoRetry=false`，系统不会自动重试无效调用，失败也不会作为 tool result 写回上下文。
- **已执行工具的重复副作用为零**：同一 `callId` 的并发提交由 `InFlightRegistry` 去重，共享同一次执行；完成后重复提交走幂等重放，执行器不再被调用。conversation 级 `KeyedMutex` 串行化同一对话的所有写入。
- **路由与校验附加延迟 ≤ 5ms**：报告 `latency.routeValidateMs` 只累计内存中的路由、迁移、校验三段 CPU 耗时（持久化 I/O 与执行器时间不计入），`withinBudget` 给出预算判定；预算可通过 `routeValidateBudgetMs` 配置，`test/latency-budget.test.js` 在 50 次调用上验证 p95 < 5ms。
- **旧 schema 缓存有限时间释放**：失效条目先标记 `valid=false` 保留一个可配置窗口（`cacheRetentionMs`，默认 30s）供复用判定与审计，到期由 `sweep()` 物理删除；`purgeInvalidated()` 支持立即释放。
- **回滚后 conversation 状态明确失效**：`rollback()` 扫描所有钉住了非当前版本的 conversation，写入持久化的 `schemaInvalidations`（open 状态）。新调用在路由入口即被 `CONVERSATION_SCHEMA_INVALIDATED` 门禁拦截，该标记跨进程重启仍然生效；按报告 `clearRanges` 清理后标记自动置为 resolved，对话恢复可用。
- **执行前 epoch 围栏**：调用通过校验后、真正进入执行器前，`executionFence()` 再次核对 registry epoch、active 版本/schemaHash 与 conversation 失效标记；若期间发生过 schema 切换，返回 `SCHEMA_CHANGED_AFTER_VALIDATION` 且执行器从未被调用。
- **并发切换验收**：`test/concurrent-switch.test.js` 覆盖模型版本与工具版本并发切换、同 callId 并发去重、回滚失效门禁的跨重启持久化以及 epoch 围栏。

## 不调用真实工具（重要声明）

- `src/tools.js` 中的 `search`、`long_task` 全部是**本地假执行器**，只返回构造数据；不发起任何网络请求，不访问真实搜索服务或模型 API。
- 测试通过 `runtime.setExecutor(name, fn)` 注入计数、瞬时失败等假执行器；`examples/demo.mjs` 也只使用 mock。
- 不存在真实模型调用：模型产出的 tool call 以普通对象形式作为 `handleToolCall` 的输入。
- 若要接入真实工具，只需替换 `executors` 映射并指定持久化 `dataDir`，状态机、迁移、缓存与恢复逻辑不变。

## 快速开始

```bash
node --test            # 运行全部 node:test 用例（等价 npm test）
node examples/demo.mjs # 端到端演示：升级/删字段/回滚/晚到结果/写入恢复
```

## 目录结构

```
package.json
.nvmrc                      # 24.16.0
README.md
src/
  index.js                  # 统一导出
  runtime.js                # ToolRuntime 编排器 + 报告生成（核心入口）
  registry.js               # 持久化工具注册表：版本、active、epoch、事件
  migration.js              # 显式迁移链解析与应用（rename / deletedFields）
  schema.js                 # 轻量 schema 校验 + DELETED_FIELD 分类
  state-machine.js          # CallState 与合法转移表
  conversation.js           # conversation 持久化、工具结果幂等追加、范围清理
  calls.js                  # call 记录持久化
  cache.js                  # 结果缓存（版本/hash/epoch/参数哈希）、失效与 TTL 清扫
  mutex.js                  # KeyedMutex / SyncLock / InFlightRegistry 并发原语
  store.js                  # JSON 原子写（tmp + rename）与 jsonl 追加
  seed.js                   # search@1.0.0 / search@2.0.0 / long_task@1.0.0
  tools.js                  # 本地 mock 执行器
  report.js                 # 报告文本格式化
  testing.js                # 测试临时目录辅助
examples/demo.mjs           # 可运行的完整故事线，打印每次调用的决策报告
test/
  schema-rollback.test.js
  field-deletion.test.js
  late-result.test.js
  duplicate-call.test.js
  recovery-write-failure.test.js
  migration-rules.test.js
  latency-budget.test.js    # 路由/校验延迟 ≤5ms（50 次调用 p95）
  cache-retention.test.js   # 失效缓存 TTL 内保留、到期物理释放
  concurrent-switch.test.js # 并发模型/工具切换、去重、失效门禁、epoch 围栏
```

## 持久化状态

默认数据目录为 `./data`（已在 `.gitignore` 忽略）；测试使用 `os.tmpdir()` 下的临时目录；演示使用 `.demo-data/`。

| 文件 | 内容 |
| --- | --- |
| `registry.json` | 每个工具的 schema 版本、schema、迁移规则、`activeVersion`、`revision`、全局 `epoch`、变更事件 |
| `calls.json` | 每个 tool call ID 的完整状态机记录（参数、解析结果、执行结果、写入状态、重试历史） |
| `result-cache.json` | 结果缓存条目：`schemaVersion`、`schemaHash`、`epoch`、`paramsHash`、`valid`、失效原因 |
| `conversations/<id>.json` | 消息列表、`toolDefinitions` 快照、`parameterCache`、`schemaHistory` |
| `reports.jsonl` | 每次调用输出的结构化决策报告（一行一个 JSON） |

所有 JSON 写入均为“写临时文件 + `rename` 原子替换”，避免半写状态。

## Schema 版本与显式迁移

种子中的 `search` 有两个版本：

- `1.0.0`：必填 `query`；可选 `limit`(1–10)、`verbose`(boolean)，`additionalProperties: false`。
- `2.0.0`：必填 `q`；可选 `pageSize`(1–20)、`includeSnippets`；迁移规则 `1.0.0 -> 2.0.0`：
  - `renames: [{ from: "query", to: "q" }]`
  - `deletedFields: [{ name: "limit", policy: "drop" }, { name: "verbose", policy: "reject" }]`

规则语义：

- `rename`：移动字段值；目标字段已存在且值不同时报 `RENAME_TARGET_CONFLICT`，不猜测合并。
- `deletedFields.policy = "drop"`：显式删除并在报告/`schemaHistory` 记录 `delete_drop` 事件（`limit` 不自动映射到语义不同的 `pageSize`）。
- `deletedFields.policy = "reject"`：迁移立即中止，错误码 `DELETED_FIELD`，调用进入 `validation_failed`，不执行工具、不向 conversation 追加任何消息。
- 迁移链按语义化版本排序，逐跳匹配目标版本声明的 `migrations[].from`；缺少规则或反向迁移（如 `2.0.0 -> 1.0.0`）返回 `NO_MIGRATION_PATH`，调用进入 `schema_blocked`。

conversation 中保存的 `toolDefinitions[tool].version` 是上下文使用的 pin。仅当迁移成功后，快照才推进到新版本并写入 `schemaHistory`；阻断时快照保持原样，由报告给出清理范围。

## 调用状态机

```
created
  ├─> schema_blocked ──(retryCall 修正/清理后)──> schema_resolved
  └─> schema_resolved ──> validating
        ├─> validated ──> executing ──> executed ──> result_persisting ──> completed
        │                    │             │              └─> result_write_failed ──> result_persisting (恢复)
        │                    └─> execution_failed ──> executing (有界自动重试) / failed
        └─> validation_failed ──> schema_resolved (retryCall 带修正参数) / failed
```

合法转移集中在 `src/state-machine.js` 的 `ALLOWED_TRANSITIONS`，非法转移抛出 `ILLEGAL_TRANSITION`；每次转移都追加 `history`。

## 每次调用的输出报告

`handleToolCall` / `retryCall` / `deliverResult` / `recoverPendingWrites` 均返回报告，并追加到 `reports.jsonl`；`formatReport(report)` 提供可读文本（`examples/demo.mjs` 直接打印）。报告包含题目要求的四部分：

- `schema`：`conversationPinnedVersion`（解析时实际 pin）、`activeVersion`、`resolvedVersion`、`schemaHash`、`migration.events`、`compatible`、`incompatibilityReason`。
- `reusableResults`：逐条评估缓存/调用记录，给出 `reusable: true/false` 与原因（`hit`、`cache_miss`、`schema_upgrade_to_x`、`schema_rollback_to_x`、`epoch_mismatch`、`duplicate_tool_call_id_idempotent_replay` 等）。
- `clearRanges`：`kind: "state_section"`（如 `toolDefinitions.search`、`parameterCache.<callId>`）或 `kind: "messages"`（精确 `messageIds` 及 `fromMessageId..toMessageId`），附 `reason`。
- `retry`：`decision`、`allowed`、`autoRetry`、`attempt/maxAttempts`、`delayMs`、`reason`。

重试决策取值：`none`、`idempotent_replay`、`reuse_cached_result`（体现为 `outcome=cache_reuse`）、`await_late_result`、`recover_pending_write`、`retry_same_arguments`（执行器瞬时错误的有界自动重试）、`resend_with_corrected_parameters`、`clear_context_and_resend`、`retry_exhausted`。

## 安全复用与失效规则

缓存键为 `sha256([tool, schemaVersion, schemaHash, 规范化参数])`。条目可复用必须同时满足：状态 `completed`、`valid !== false`、`epoch === registry.epoch`、schema 版本与哈希均等于当前 active。

- `publishVersion(..., { activate: true })` 与 `rollback(...)` 都会提升 epoch，并调用 `resultCache.invalidateTool(tool)` 把该工具旧条目标记 `valid:false` 与失效原因；回滚后 search@2.0.0 产生的缓存绝不可能被新请求命中。
- 同一 `callId` 的重复请求直接回放 call 记录中的结果，执行器只调用一次，conversation 中同一 `toolCallId` 的 tool 消息也只追加一次（`appendToolResult` 幂等）。
- 不同 `callId` 但规范化参数相同且 schema/epoch 一致时命中结果缓存，仍会为新 callId 追加一条 tool 消息（内容来自安全复用的结果）。

## 结果晚到与写入失败恢复

- 异步执行器可返回 `{ deferred: true, token }`：调用停在 `executing`，报告决策为 `await_late_result`；之后调用 `runtime.deliverResult(callId, result)` 写入结果；重复投递已完成 call 时返回 `duplicate_replay`，不重复落消息。
- 用 `runtime.conversations.injectToolResultWriteFaults(n)` 可让接下来 n 次 tool 结果追加抛错。此时工具已执行，`call.execution.result` 与 `call.write.pendingMessage` 已先持久化，状态为 `result_write_failed`；调用 `runtime.recoverPendingWrites()`（或对单个 call `recoverCall`）幂等补写。用同一 `dataDir` 新建 `ToolRuntime` 模拟进程重启后同样可以恢复。

## API 示例

```js
import { ToolRuntime, SEARCH_TOOL_V2 } from "./src/index.js";

const runtime = new ToolRuntime({ dataDir: "./data", retryDelayMs: 0 });

const report = await runtime.handleToolCall({
  conversationId: "conv-1",
  callId: "call-1",
  tool: "search",
  arguments: { query: "node", limit: 5 },
  modelVersion: "model-x",
});

runtime.publishVersion("search", SEARCH_TOOL_V2, { activate: true });
runtime.rollback("search", "1.0.0");
runtime.applyClearRanges("conv-1", report.clearRanges);
await runtime.recoverPendingWrites();
```

## 测试覆盖

`node --test` 共 13 个用例，全部通过：

| 要求场景 | 文件 | 关键断言 |
| --- | --- | --- |
| schema 回滚 | `test/schema-rollback.test.js` | 回滚后 active=1.0.0、v2 缓存 `valid=false` 且原因含 rollback；报告列出不可复用 v2 结果、清理范围；清理后 v1 调用无 drift |
| 参数字段删除 | `test/field-deletion.test.js` | `verbose` 被 reject → `DELETED_FIELD`、不写任何上下文消息；修正重试成功；直连 v2 同样分类；`limit` drop 有迁移事件 |
| 结果晚到 | `test/late-result.test.js` | deferred → pending；`deliverResult` 后 completed；重复晚到投递幂等；晚到错误进入 `execution_failed` |
| 重复调用 | `test/duplicate-call.test.js` | 同 callId 执行一次、重启后仍幂等回放；不同 callId 同参数走缓存复用 |
| 写入失败恢复 | `test/recovery-write-failure.test.js` | 故障后 `result_write_failed` 且结果留存；新进程 `recoverPendingWrites` 补写成功且只一条消息；瞬时错误自动重试；耗尽后 failed |
| 延迟预算 | `test/latency-budget.test.js` | 50 次调用 `latency.withinBudget` 全为 true、p95 < 5ms；阻断调用同样计量且不超预算 |
| 缓存有限释放 | `test/cache-retention.test.js` | 失效条目 TTL 窗口内保留、到期 `sweep` 物理删除；有效条目不过期；`purgeInvalidated` 立即释放 |
| 并发切换 | `test/concurrent-switch.test.js` | 回滚写入持久化失效门禁且跨重启生效；同 callId 并发只执行一次；模型/工具并发切换无 stale-schema 执行；epoch 围栏拦截校验后的切换 |
| 迁移规则 | `test/migration-rules.test.js` | rename 审计落 `schemaHistory`；回滚方向 `NO_MIGRATION_PATH` 不静默映射；registry 重载后版本/active/epoch 保留 |

## 非目标

- 不实现完整 JSON Schema 规范，只覆盖本项目所需的类型、必填、枚举、数值边界与 `additionalProperties` 校验。
- 不接入真实工具、网络或模型；生产使用时替换 mock 执行器即可。
