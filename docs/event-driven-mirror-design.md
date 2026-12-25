# 事件驱动镜像重构方案（OpenCode SSE → DSH 实时同步）

> **状态：方案稿，尚未实施。** 本文把 OpenCode→DSH 的消息镜像从"定时轮询"**一次性完全
> 重构**为"事件驱动 + 对账兜底"：**不留旧轮询路径、不做版本兼容、不分阶段**，整体重构
> 完成后统一测试。重大取舍已由"一次做完整、完全重构、不留兼容、不分阶段"这一要求确定，
> 仅剩少量可调参数见 §10。
>
> 现行架构见 [ARCHITECTURE.md](./ARCHITECTURE.md)。本文以消息镜像的触发机制为主，
> 不改变映射、journal、避让、子智能体等既有语义；§8 是插件内其余轮询点的审计，其可
> 事件化结论已纳入本次一次性重构范围（§5.6 / §5.7）。

## 1. 背景与问题

当前 `mirror-worker.js` 的镜像是**纯轮询**：tick 循环每 `intervalMs`（默认 1500ms）
遍历全部映射，每个映射发一次 `GET /api/session/{id}/message`（REST），再用
`advanceCursor` 判断可镜像内容。实测一个完整 tick 周期约 2~3 秒（处理时间与映射数
成正比，17 个映射约 1.7s，加上间隔）。

这带来三个问题：

1. **延迟**：OpenCode 那边消息结算后，DSH 最多要等一个 tick 周期（~2-3s）才显示。
   长回合虽然已能逐 step 追加，但**每个 step 仍要等下一次轮询**才被追加。
2. **负载**：无论会话是否活跃，每个 tick 都扫描全部映射。空闲时是纯浪费；映射越多
   （大量子智能体时）tick 越慢，延迟越高。
3. **体验**：用户感知为"没有实时同步"——消息刷新好久了，DSH 迟迟不动。

根因不是镜像逻辑错误，而是**触发机制**：用"定时全量扫描"代替了"事件到达即同步"。

## 2. 现状：插件已有的 SSE 基础设施

**重要前提：插件已经在用 OpenCode 的 SSE，只是没用在消息镜像上。**

- `opencode/events.js` 提供可复用的 SSE 消费器：
  - `streamOpenCodeEvents({ types, signal, ... })`：连接 `GET /api/event` 的异步生成器；
  - `parseSseBlock(block)`：把 SSE 块解析为 `{ type, sessionID, payload, parentID?, id? }`。
- 现有消费方：
  - `mirror-worker.js` 的 `runEventLoop()`（约 L419-440）：**只处理 `session.created` /
    `session.deleted`**（会话生命周期），其余事件类型直接丢弃；
  - `forms.js`：订阅 `form.created/replied/cancelled`；
  - `execution.js`：DSH→OpenCode prompt 的进度回传。
- 已实测并写入代码注释的约束（`events.js` L30-38）：
  - **流是易失的**（OpenCode 契约：每订阅者内存队列上限 4096，慢消费者丢事件）→
    调用方必须在连接/重连后对账；
  - **OpenCode 2.6.6 拒绝逗号分隔的 `?types=` 多类型查询（HTTP 400）**→ 当前实现订阅
    无过滤流、在本地按 `type` 过滤。重构沿用此策略。

**结论**：重构不是"从零搭 SSE"，而是**扩展现有 `runEventLoop`**，让它对 execution/step
事件也做出反应，把消息镜像从"tick 轮询触发"改为"事件触发 + 对账兜底"。

## 3. OpenCode 事件能力（实测，2.6.7 / EventV2）

在 `qwen-tts-demo`（`ses_f1cf65a7…`）上发一条 prompt，实测抓到完整回合事件序列：

```text
POST /api/session/{id}/prompt → HTTP 200（入队即返回，非阻塞）
session.inbox.enqueued      {sessionID, inboxID, item:{type:user, payload:{text}}}
session.execution.started   {sessionID}
session.inbox.delivered     {sessionID, inboxID}
session.step.started        {sessionID, assistantMessageID, model, ...}
session.step.first-token    {sessionID, assistantMessageID}
session.reasoning.delta / session.text.delta   ← 流式逐 token（过细）
session.step.ended          {sessionID, assistantMessageID}   ← step 结算
session.execution.succeeded {sessionID}                        ← 回合结束
```

关键结论：

- **广播、无需按会话订阅**：`/api/event`（Operation ID `event.subscribe`）跨所有工作目录
  推送，每个事件带 `sessionID`，可直接映射到镜像表；
- **回合结束信号 = `session.execution.succeeded`**（失败为 `session.execution.failed`）。
  注意：旧文档常见的 `session.idle` / `session.status` 在 2.6.7 **不触发**，不能依赖；
- 逐 token 的 `*.delta` 过细，不适合逐个镜像；`session.step.ended` 是"step 结算"信号；
- 服务端每 15s 发 `: heartbeat` 注释行（可用于死连接检测）；
- **版本**：SSE 事件流至少从 v0.5.18（2025-08-24，"add sse streaming to sdk"）就存在；
  事件系统经历过 GlobalEvent(v1) → EventV2（事件溯源、带序号、可续传）的演进，2.6.7 用
  的是 EventV2；事件流 gzip 压缩自 v2.6.4 起。**本重构只针对 2.6.x / EventV2，不做版本
  探测与降级**（§4.2 不留兼容）；OpenCode 大版本升级若改事件 schema，需届时适配，本方案
  不自动回退。

### 3.1 Shell / Job 事件（同批实测）

在 `qwen-tts-demo` 上让 bash 工具真实跑了一条 `echo`，抓到 shell 完整生命周期：

```text
shell.created  {location:{directory}, data:{info:{id, status:'running', command, cwd, shell, file,
               metadata:{sessionID,…}}}}                    ← shell 创建（带命令/工作目录/会话）
shell.exited   {location:{directory}, data:{id, exit, status:'exited'}}   ← shell 退出（带退出码）
shell.deleted  {location:{directory}, data:{id}}            ← shell 记录删除
experimental.job.updated                                   ← job 更新
```

关键结论：

- **bash 工具的 shell 不发 `pty.updated`**（PTY 事件只属于交互式 TTY）；shell 生命周期
  靠 `shell.created / exited / deleted` 三事件；
- `shell.created` 的 `data.info.metadata.sessionID` 可关联镜像表，`location.directory` 可用于
  目录级过滤；
- **事件流是全局广播**：同一次捕获里还收到其它会话（不同目录）的 shell 事件，消费方必须
  按 `sessionID` / `directory` 本地过滤（与 §5.1 策略一致）；
- **没有 `shell.output` 事件**：shell 输出仍需轮询 `GET /api/shell/{id}/output`，这决定了
  §5.6 中 native-jobs / scoped-shells 只能事件化"状态"、输出保持轮询。

## 4. 目标架构

```text
                ┌─────────────────────────────────────────┐
                │  OpenCode  /api/event (SSE, 广播)         │
                └────────────────┬────────────────────────┘
                                 │ execution.started / step.ended /
                                 │ execution.succeeded|failed
                                 │ shell.created|exited|deleted
                                 ▼
                  ┌──────────────────────────────┐
                  │ runEventLoop（扩展）           │
                  │  按 sessionID 命中映射表？      │
                  │  是 → 标记 dirty + 唤醒同步     │
                  └───────────────┬──────────────┘
                                  │ （每会话防抖 ~200ms）
                                  ▼
                  ┌──────────────────────────────┐       ┌──────────────────────┐
                  │ syncSession(mapping)          │◄──────│ 对账 tick             │
                  │ （从 tick 主体抽取，复用全部    │ 兜底  │ （~30s 扫全部映射，   │
                  │  镜像/避让/journal 逻辑）       │       │  漏事件/断连/重启补偿）│
                  └──────────────────────────────┘       └──────────────────────┘
```

核心原则：**事件是唯一触发器，对账是可靠性兜底，镜像核心一行不动。** `syncSession` 就是
现在 tick 主体里 `for (const [ocId, mapping] of map)` 循环体的抽取，包含 `advanceCursor`、
open-turn / appendStep / close、journal、map-lock、避让检查。事件路径和对账路径调用同一个
函数。

### 4.1 重构范围

**纳入本次一次性重构：**

| 对象 | 现状 | 改为 |
|---|---|---|
| 消息镜像触发（mirror-worker 主 tick） | ~1.5s 全量轮询 `GET /message` | 事件驱动（§5.1-5.5），对账放慢到 ~30s |
| Shell 状态（native-jobs / scoped-shells） | 1s 轮询 `getShell` 状态 | `shell.created/exited/deleted` 事件驱动（§5.6） |
| 会话列表重发布（sessionListTimer） | 5s 定时 `republishActiveSessions` | 会话生命周期事件触发（§5.7） |

**明确不纳入（技术约束，非取舍）：**

- **Shell 输出流**：OpenCode 无 `shell.output` 事件（§3.1），`getShellOutput` 仍需轮询，
  保持现状（可放慢，见 §5.6）；
- 镜像内容 / 映射 / journal / 避让 / 子智能体语义：一行不动（§5.8）。

### 4.2 重构原则（由本次要求确定）

1. **一次做完整**：上表三项在同一次重构内全部完成，不拆分阶段、不分批上线。
2. **完全重构、不留兼容**：
   - **删除**旧的"每 ~1.5s 全量轮询"触发路径，事件驱动成为**唯一**触发机制；
   - **不保留**"断连回退快速轮询"——断连时靠重连 + 对账恢复（§5.5）；
   - **不做版本兼容**：只针对 OpenCode 2.6.x / EventV2，不保留 GlobalEvent v1 支持、
     不保留"探测不到 `execution.*` 就退回轮询"的降级路径。
3. **不分阶段、完成后统一测试**：实现是一个整体，测试在重构全部完成后进行（§9），
   不做"每阶段各测一遍"。

## 5. 技术设计

### 5.1 事件订阅与过滤

- 扩展 `runEventLoop` 的事件处理（现 L425-431 只认 created/deleted）：
  - 新增关心的类型：`session.execution.started`、`session.execution.succeeded`、
    `session.execution.failed`、`session.step.ended`、`shell.created`、`shell.exited`、
    `shell.deleted`；
  - 沿用 `events.js` 的**本地过滤**（`?types=` 逗号分隔在 2.6.x 不可用）；
  - 事件 `sessionID`（shell 事件用 `metadata.sessionID` / `location.directory`）命中映射表
    才处理，否则忽略（与现逻辑一致）；
- 不订阅 `*.delta`（逐 token，过细且镜像用不上）；
- **只依赖 EventV2 的 `type` + `sessionID`，不做版本探测/降级**（§4.2）。

### 5.2 事件 → 会话同步触发

- 从 tick 主体抽取 `syncSession(mapping, ctx)`（纯重构，行为不变）；
- 事件命中映射 → 把该 `ocId` 放入 `pendingEventSync`（Set），并唤醒一次即时同步；
- **每会话防抖 ~200ms**：合并突发事件（如 `step.ended` 与 `execution.succeeded` 相邻），
  避免重复同步；
- 即时同步与对账 tick 共用 `syncSession` 与 map-lock（§5.3）。

### 5.3 并发与锁

- 沿用 `map-lock.js` 串行化映射读写：事件触发的 `syncSession` 与对账 tick **必须共用
  同一把锁**，防止旧快照覆盖或并发写同一原生 turn；
- **每会话同步进行中标记**（in-flight guard）：同一会话的事件同步未结束时，新事件只
  置 dirty、不重入；结束后若有遗留 dirty 再补一次；
- DSH Agent 忙 / ACP 回合进行中 / 原生已有未闭合 turn / 冷会话持 open turn 等**避让规则
  全部保留**（它们在 `syncSession` 内部，抽取后自动继承）。

### 5.4 对账（架构组成部分，不是旧轮询的兜底）

对账**不是**"兼容/回退到旧轮询"，而是事件驱动架构**固有**的可靠性组成部分。OpenCode
事件流是易失的（§2：每订阅者队列上限 4096、慢消费者丢事件），纯事件驱动必然漏消息；
对账以低频全量扫描补偿漏事件、重连间隙、重启与边界情况。

与旧轮询的本质区别：

| | 旧轮询（删除） | 对账（保留） |
|---|---|---|
| 角色 | **唯一**触发机制 | 事件漏掉后的**补偿** |
| 频率 | ~1.5s | ~30s |
| 延迟贡献 | 每条消息最多等一个周期 | 仅影响漏网消息 |
| 负载 | 每周期扫全部映射 | 低频扫全部映射 |

- 连接建立 / 重连 / 插件启动时立即触发一次对账（现有 `reconcileRequested` 机制）；
- 对账同时承担子智能体发现、删除核对等现有职责（不变）。

### 5.5 断连与恢复（不回退旧轮询）

"不留兼容"体现在：断连时**不**回退到旧的快速轮询。断连期间的处理：

- SSE 断开 → 立即标记，按现有 `eventRetryMs` 退避重连；
- 重连成功后立即触发一次对账（补偿断连间隙漏掉的事件）；
- 心跳死连接检测：>45s 未收到任何帧（含 `: heartbeat`）视为死连接，主动重连；
- **断连期间消息镜像暂停**（事件不可用），靠重连 + 对账追平。这是"不留兼容"的明确代价：
  断连窗口内无实时性，但恢复后由对账保证最终一致，**不会丢消息**。

### 5.6 Shell 生命周期事件化（native-jobs / scoped-shells）

- **现状**：`native-jobs.js`（1s，L185）+ `scoped-shells.js`（1s，L101）轮询每个 shell 的
  `getShell` 状态 + `getShellOutput` 输出；
- **状态事件化**：订阅 `shell.created`（即时登记 job）、`shell.exited`（即时结算带退出码）、
  `shell.deleted`（清理），按 `location.directory` / `metadata.sessionID` 过滤到对应会话；
  状态变更（启动/退出/被杀）从"最多 1s 延迟"降到"事件即达"；
- **输出仍轮询**：无 `shell.output` 事件（§3.1），`getShellOutput` 保持轮询——但状态已由
  事件驱动，输出只是补充，轮询间隔可放慢（如 2-5s）；
- 收益：省掉 1s 状态轮询；job 面板的状态更新实时化。

### 5.7 会话列表事件触发（sessionListTimer）

- **现状**：`index.js` `sessionListTimer`（5s，L449）定时 `republishActiveSessions`；
- **事件化**：会话生命周期事件（`session.created` / `session.deleted`，现有 `runEventLoop`
  已订阅）触发重发布，OpenCode 侧会话增删时列表即时更新；
- **局限**：`republish` 的触发源也含 DSH 侧变更（不只 OpenCode 事件），所以只能部分事件
  化——DSH 侧变更仍需一个触发（在 DSH 侧变更处直接触发，或保留一个低频兜底）。

### 5.8 与现有数据流的边界

- DSH→OpenCode（`execution.js`）、Form（`forms.js`）、会话生命周期（created/deleted）
  均不变；
- 本重构只改"OpenCode→DSH 消息/状态镜像的触发时机"，不改镜像内容、映射、journal 语义。

## 6. 取舍与风险

| 风险 | 说明 | 缓解 |
|---|---|---|
| 易失流丢事件 | 队列上限 4096，慢消费者丢事件 | 对账兜底（§5.4），事件仅作低延迟触发 |
| 断连窗口无实时性 | 不留兼容 → 断连时不回退快速轮询，断连期间镜像暂停 | 重连 + 对账保证最终一致（§5.5）；这是"不留兼容"的明确代价 |
| 并发写碰撞 | 事件同步与对账 tick 同时写同一会话 | 共用 map-lock + 每会话 in-flight guard + 防抖 |
| 一次性改动面大 | 完全重构 + 不留兼容，改动比渐进式大、一次性风险高 | 镜像核心复用；实施顺序收敛（§7）；完成后统一测试（§9） |
| Shell 输出仍需轮询 | 无 `shell.output` 事件 | 输出轮询放慢即可，状态已事件驱动（§5.6） |
| 无版本降级 | 只保证 2.6.x/EventV2；OpenCode 大版本升级若改 schema 会失效 | 符合"不留兼容"；届时需人工适配（§3） |

**诚实结论**：这比渐进式**改动面更大、一次性风险更高**，不是"更省事"；但它是更正确的架构
（OpenCode 的设计意图），延迟和空闲负载都显著更优。因为复用镜像核心，改动是收敛的、可整体
回退的（单个 git 提交）。

## 7. 实施顺序（单次重构内部步骤，非阶段）

> 以下只是**一次重构内部的施工顺序**，不是可独立上线的阶段；全部完成后才进入测试（§9）。

1. **抽取 `syncSession`**：把 tick 主体循环体抽成 `syncSession(mapping, ctx)`（纯重构，
   行为不变，tick 仍走原路径，先保证不回归）；
2. **扩展 `runEventLoop`**：新增 `execution.started/succeeded/failed`、`step.ended`、
   `shell.created/exited/deleted` 的本地过滤与分发；
3. **接线事件触发**：事件命中映射 → `pendingEventSync` + 防抖 + 唤醒即时 `syncSession`；
   shell 事件 → 触发对应会话的 job 登记/结算；会话生命周期事件 → 触发列表重发布；
4. **接入对账**：把 tick 放慢到 ~30s 作为对账；连接/重连/启动时触发即时对账；
5. **删除旧路径**：移除 ~1.5s 全量轮询触发、移除任何版本探测/降级分支（§4.2）；
6. **断连处理**：实现 §5.5（不回退快速轮询；重连 + 对账 + 心跳死连接检测）；
7. **Shell/会话列表落地**：按 §5.6 / §5.7 改造 native-jobs / scoped-shells / sessionListTimer。

## 8. 其他轮询点审计（补充）

除消息镜像外，对插件内全部周期性轮询点（`setInterval` / 递归 `setTimeout` + REST 轮询）
做了一次审计，分三类。总体结论：**事件驱动基础设施已在用**（`streamOpenCodeEvents` 被
execution.js 与 forms.js 共享），mirror-worker 是剩下最大的一块纯轮询，其余要么已事件化、
要么不是变更轮询。

### 8.1 已经事件驱动（轮询只是兜底，不用动）

| 位置 | 现状 | 结论 |
|---|---|---|
| `execution.js`（DSH→OpenCode 回合执行） | 已订阅 SSE `LIVE_EVENT_TYPES`（step.* / reasoning.delta / text.delta / tool.*，L16-19），实时 token 流与工具状态走事件；450ms 轮询（L246-277）只补漏事件 + 检测回合结束 | 不用动。可选优化：用 `execution.succeeded/failed` 替代 `idle` 判回合结束，延迟更低 |
| `forms.js`（question 交互） | 已订阅 SSE `form.created/replied/cancelled`；2s 轮询（L306）只是对账兜底 | 不用动 |

### 8.2 纯轮询，可事件化（已纳入本次重构，见 §4.1）

| 位置 | 现状 | 对应事件（已实测） | 去向 |
|---|---|---|---|
| `mirror-worker.js` 主 tick（~1.5s，L1499） | 轮询全部映射的 `GET /message` | `execution.started` / `step.ended` / `execution.succeeded\|failed` | §5.1-5.5 |
| `native-jobs.js`（1s，L185）+ `scoped-shells.js`（1s，L101） | 轮询每个 shell 的 `getShell` 状态 + `getShellOutput` 输出 | `shell.created` / `shell.exited` / `shell.deleted`（§3.1） | 状态事件化（§5.6）；输出无事件仍轮询 |
| `index.js` `sessionListTimer`（5s 重发布，L449） | 定时 `republishActiveSessions` | `session.created` / `session.deleted`（已订阅）+ updated 类事件 | §5.7（部分事件化） |

### 8.3 不该动（不是变更轮询）

- `index.js` `serviceRecoveryTimer`（5s，L398）：服务断连时重试 pending imports，是**恢复机制**，保留；
- `scheduleServiceRetry` / heartbeat：连接失败退避重试、心跳，保留；
- 各种一次性 `setTimeout`（超时/退避/启动合并/单次重试）：非轮询，保留。

### 8.4 Shell 事件化收益评估（native-jobs / scoped-shells）

这两处轮询两样东西：**shell 状态**（running/exited/killed）与 **shell 输出**。事件化后拆开看：

- **状态/生命周期**：`shell.created`（即时登记）、`shell.exited`（即时结算带退出码）、
  `shell.deleted`（清理）都可事件触发，省掉 1s 状态轮询；
- **输出**：无 `shell.output` 事件（§3.1），`getShellOutput` 仍需轮询——但状态已事件驱动，
  输出只是补充，轮询可放慢（2-5s）。

结论：收益真实（状态半），输出半受限于无事件、保持轮询；已纳入本次重构（§5.6）。

## 9. 测试计划（重构完成后统一进行）

> 按"一次重构完成后测试"的要求，**不做分阶段测试**；以下全部在 §7 实施顺序走完后执行。

- **单元**：`parseSseBlock` 对 execution/step/shell 事件的解析；事件→sessionID 映射；
  防抖合并；`syncSession` 抽取后行为不变（回归）；
- **集成（模拟 SSE）**：注入可控的模拟事件流（`execution.started` / `step.ended` /
  `succeeded` / `shell.created|exited`），验证触发了对应同步、job 登记/结算、列表重发布，
  且与对账 tick 不并发写同一会话；
- **对账与断连**：模拟漏事件（对账补回）、模拟断连（暂停→重连→对账追平、心跳死连接重连），
  验证最终一致、不丢消息；
- **不留兼容验证**：确认旧 ~1.5s 轮询路径已删除、无版本探测/降级分支残留；
- **回归**：现有 119 项测试全部通过；
- **实机**：在 `qwen-tts-demo` 上发 prompt + 跑一条 shell 命令，确认 DSH 侧亚秒级显示、
  job 状态实时更新、空闲时近零轮询。

## 10. 默认参数（可在实现时调整，非阻塞项）

| 参数 | 默认 | 说明 |
|---|---|---|
| 对账间隔 | ~30s | 补偿漏事件/断连/重启；越短越费、越长补偿越慢 |
| 每会话防抖 | ~200ms | 合并突发事件，避免重复同步 |
| 心跳死连接阈值 | >45s 无帧 | 含 `: heartbeat`；超时主动重连 |
| Shell 输出轮询 | 2-5s | 状态已事件驱动，输出仅作补充 |
| 重连退避 | 沿用现有 `eventRetryMs` | 不变 |