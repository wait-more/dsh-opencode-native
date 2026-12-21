# dsh-opencode-native

## 目标与边界

OpenCode 是导入会话的唯一所有者和执行引擎；DeepSeek Harness（DSH）只提供原生
Session 外壳、展示、集成与实时镜像。

每个 OpenCode 根会话在 DSH 中映射为一个普通原生 Session：侧栏/工作区归属、标题、
cwd、模型、历史、搜索、projection 与事件都通过 DSH 公共 API 可读，其他插件不需要
知道本插件的存在。

- DSH 发出的消息、模型选择和取消请求发回同一个 OpenCode 会话处理。
- OpenCode 控制模型、工具、权限、上下文、压缩和后台 shell 任务。
- OpenCode 的 `parentID` 子会话映射为 DSH 原生一次性子智能体（`origin: "subagent"`）：
  父会话原生目录列出它们，点击后只读查看各自的完整镜像消息；不把子会话放进侧栏顶层，
  也不从 DSH 反向续写子智能体。
- TUI/手机在 OpenCode 中新建、续写、删除会话时，DSH 通过原服务 API 与原生 SSE
  事件实时对账；不新建空白副本，也不把完成历史改成 DSH Agent 回合。
- DSH Agent 的回合或 ACP 回合正在进行时，镜像层避让；写前网络等待后还会再次检查，
  避免两边并发写同一个原生 turn 编号。

## 目录结构

```text
.
├─ index.js                 DSH Host 入口（薄包装，指向 src/index.js）
├─ client.js                浏览器侧专用会话徽标（DSH 客户端入口）
├─ cordis.patch.yml         DSH bundle 元数据
├─ icon.svg / locale/       图标与本地化
├─ src/
│  ├─ index.js              Host 插件装配、HTTP 路由、镜像 worker 启动/停止
│  ├─ mirror-events.js      ACP 回合开始/结束的内部事件总线
│  ├─ acp/                  继承的 ACP 路由与原生外壳底座
│  │  ├─ manager.js         配置、registry、provider/tool/模型路由
│  │  ├─ chat-provider.js   ACP 与 OpenCode 原服务的模型路由
│  │  ├─ acp-client.js      ACP JSON-RPC 客户端
│  │  ├─ acp-options.js     模型/模式/权限选项解析
│  │  ├─ catalog.js         ACP agent 目录
│  │  ├─ store.js           ACP 配置与续接记录持久化
│  │  └─ workspace.js       ACP 工作区/会话挂载
│  └─ opencode/             OpenCode 原生会话桥
│     ├─ source.js          读取原服务 descriptor、调用 OpenCode v2 HTTP API
│     ├─ new-session.js     DSH 新建选项意图、服务端生成 ID + metadata 认领、首条消息懒绑定
│     ├─ events.js          /api/event SSE 订阅与解析（created/deleted）
│     ├─ session-map.js     OpenCode ↔ DSH ↔ ACP 持久映射与游标规范
│     ├─ map-lock.js        根导入与 worker tick 的可重入映射读写串行锁
│     ├─ native-materialize.js  历史翻译为合法 DSH 原生事件
│     ├─ bootstrap.js       发现根会话、物化、工作区挂载与 ACP 续接记录
│     ├─ subagents.js       OpenCode 子会话 → DSH 原生一次性子智能体会话与父目录
│     ├─ forms.js           OpenCode Form/Questions：目录对账、SSE、校验与回答/取消
│     ├─ native-questions.js OpenCode Form → DSH AskUserQuestion 原生问答桥
│     ├─ execution.js       DSH→原服务 prompt/模型选择与进度回传
│     ├─ mirror.js          完整回合边界判断与事件游标
│     ├─ mirror-worker.js   OpenCode→DSH 实时镜像、后台唤醒、生命周期对账
│     ├─ background.js      后台 shell / subagent 状态识别（用于唤醒与子会话发现）
│     ├─ native-jobs.js     OpenCode 后台 shell → DSH 原生 jobs 面板/输出/停止桥
│     ├─ deletion.js        已确认删除后的 DSH 原生清理
│     └─ label.js           干净标题（不添加 OC 文字前缀）
├─ test/opencode/           本项目新增模块测试
├─ test/                    继承的 ACP 基础测试与本地测试辅助
├─ docs/
│  ├─ ARCHITECTURE.md       本文件：现行架构、目录结构与数据流
│  └─ archive/              仅保存上游历史讨论稿（不代表当前实现）
└─ package.json             导出、DSH bundle 与 npm 脚本
```

## 关键数据流

### 1. 启动与历史导入

`src/index.js` 启动时枚举 OpenCode 原服务根会话，为每个 `ses_*` 分配稳定的 DSH
Session UUID，用懒导入队列调用 `bootstrapOpenCodeNative`，通过 DSH 原生 persistence
写入历史并发布 `api-session/added`。发现空会话时先保持 pending/延后，不产生半截历史。

当前导入使用**有界并发**：`concurrency.js` 根据 `os.availableParallelism()` 与可用
内存分别为根/子估算并发，默认保留约一半逻辑核心和 1.5GB/15% 内存余量，各自最多 4 路，
低内存自动降到 1；`DSH_OPENCODE_NATIVE_IMPORT_CONCURRENCY` 可显式覆盖（1–16）。
各根 bootstrap 的 `persistProgress` 只能把**本次实际处理的会话**合并进最新磁盘映射；
不得把未处理根的旧快照写回，否则并行任务会互相把 active 覆盖回 hydrating。该合并写入
由纯互斥的 `map-lock.js` 串行化（不用 AsyncLocalStorage 隐式重入；worker tick 内唯一
嵌套调用显式传 `mapLockHeld: true`）。
物化完成后即使收到取消也必须提交 active；若 `hydrating` 映射已有遗留原生目录，先清理
该派生目录再重试，避免取消/崩溃后的半成品让 create 永久 EEXIST。
根导入的映射/ACP 记录按当前处理的会话短锁合并写入，不覆盖并行任务进度。子物化在独立
并发池中运行，映射在物化完成后短锁合并落盘。非后台运行中的子会话每 4 个 tick 轮询一次，
减少大量子会话的镜像开销。

根会话全部完成懒导入后，`mirror-worker.js` 才通过 `client.listSessions()` 发现带
`parentID` 的子会话并低优先级逐个物化；后台运行中的子 agent 会被优先排队。每个子
Session 写入 `parentSession`、`origin: "subagent"`、`delegationDepth: 1` 头和
`subagent/descriptor`（`mode: "one-shot"`, `provider: "opencode"`），并在父原生日志
追加 `subagent/catalog`（本地 one-shot 条目；`external` 在 DSH 客户端不可打开）。
写目录后重发父摘要、子物化后重发子摘要，确保客户端 projection 和右侧“子智能体”
面板刷新。**不得为了写目录而冷打开并 detach 父会话**：已发布 Session 的 detach 会
触发 `session/disposed` → `api-session/removed`，导致侧栏行闪烁。父会话未打开时只
在子映射记录 `catalogPending`；worker 检测到父会话已 live 后一次批量追加全部待写
目录、flush 一次并刷新一次摘要。`map-lock.js` 串行化根导入与 worker tick 对同一
映射文件的修改，防止旧快照覆盖根状态或子映射。

### 2. DSH → OpenCode

`chat-provider` 对 OpenCode provider 跳过独立 ACP 子进程的 prompt，改由
`opencode/execution.js` 向 TUI 正在使用的原 HTTP 服务发送 prompt；轮询消息并把
assistant reasoning/text/tool 增量转成 ACP 风格 update 给 DSH sink。回合结束把精确
idle 游标交给镜像 worker，避免重复镜像 DSH 自己发起的回合。

空白 DSH 草稿可通过工作区、模式所在 New Session 行右侧、由宿主统一右对齐的
`conversation.hero.options` 里的 `OpenCode 会话` 选项设置创建意图。该控件不修改
共享父容器，与其他插件在同一官方 list 中按各自 id/order 共存。Host 只校验空白状态、记录原模型并切换当前 DSH Agent 到 OpenCode 模型，
不调用 OpenCode。首条真正用户消息进入 `chat-provider` 时，`new-session.js` 调原服务
`POST /api/session`，**不传自定义 id**，由 OpenCode 生成其运行时认可的正规 `ses_*`。
实测 OpenCode 接受手写 id 却能创建存储，但随后所有模型都会返回 `provider.free-limit`；
因此不能再用 `ses_dsh…` 作为幂等键。创建前在状态文件生成一次性 `creationId`，并用
`metadata.dshOpencodeNative.{dshSessionId,creationId}` 写入 OpenCode；响应丢失时先按
metadata 对账恢复已创建根，找不到才再次创建。SSE 自动导入看到创建认领时跳过；映射、
cwd、ACP record 保存成功后清理意图并让现有连接载入同一个 OpenCode 根。旧错误
`ses_dsh…` 映射在下次使用时自动创建正常根、重绑并删除坏根。DSH 实际新建会话 id
形如 `session-<uuid>`；导入镜像使用裸 UUID，两者都在删除与绑定校验范围内。

### 3. OpenCode → DSH

`opencode/mirror-worker.js` 每约 1.5 秒读取原服务新消息：

- 只在完整回合边界消费；外部长回合开始即创建原生 DSH turn，并按步骤实时追加；
- 模型/工具映射为独立 assistant step；后台任务不再写入文字提示 step，而由原生
  `native-jobs.js` 桥接到 DSH `ctx.jobs`：登记为 **unowned job**，标签为 `[会话标题] 命令`，
  这样 DSH `tool-jobs` 不会向 owner Agent 投递完成通知而与 OpenCode synthetic 唤醒撞车；
  代价是任务面板全局可见（所有会话都能看到全部 OpenCode 后台任务），输出来自
  OpenCode `/api/shell/{id}/output` 游标分页，状态/退出码来自 `/api/shell/{id}`；
  仅用户点击 DSH 停止时转发 OpenCode `DELETE /api/shell/{id}`，DSH teardown 只解除镜像
  不杀 OpenCode 进程。synthetic 仍作为完成唤醒信号，用来开启续写 turn。
- 后台 `subagent` tool part（`metadata.status: "running"`、`metadata.sessionID`）用于
  优先物化其子会话；不再写运行/完成文字提示，自动唤醒续写走同一镜像循环；
- 映射中 `kind: "subagent"` 的子会话与根会话复用同一游标轮询与避让规则，实时追加其
  独立原生日志；只镜像，不接受 DSH 向子会话发送新消息；
- 外部消息在 DSH Agent 空闲时通过原生 Session API 写入并发布，DSH 发起的回合计入
  跳过集合；网络等待后写前再次检查 Agent 状态，并在任何 `append`/openTurn 之前检查
  原生 Session 快照是否已有未闭合 turn（DSH Agent 或导入持有），有则让路，避免并发写碰撞；
- 没有活跃 Agent 的冷会话使用短生命周期写句柄，结束后释放并恢复列表行。

### 4. 会话生命周期

- `opencode/events.js` 订阅 OpenCode 原生 `/api/event` 的 `session.created` 与
  `session.deleted`。
- 新根会话进入待导入队列，首个完整 turn 出现后自动物化、挂工作区并发布，无需重启。
- 删除事件只触发核对；必须以 `GET /api/session/{id}` 的明确 404 确认后，才取消并
  移出 DSH Agent、detach 原生 Session、移除工作区/归档/缓存/ACP 记录/映射，并发送
  `api-session/removed`。网络错误与 5xx 不会删除任何数据。
- SSE 重连、插件启动和每分钟对账补发现事件流断开期间遗漏的新建与删除。

### 5. OpenCode 提问（Form）

OpenCode 2.6 的交互提问通过 Form API 暴露，而不是 `question` 字符串：
`GET /api/form`（可带 `location[directory]`）列 pending，`GET /api/session/{id}/form` 列会话 pending，
`POST /api/session/{id}/form/{formID}/reply` 提交 `{ answer: { [field.key]: value } }`，
`DELETE /api/session/{id}/form/{formID}` 取消，SSE 事件为 `form.created` / `form.replied` / `form.cancelled`。
`forms.js` 按映射中所有唯一 cwd 对账（覆盖 UNC/其他工作区），同时接收 SSE 实时更新；
对于普通文本/选项/多选/自定义/布尔/数字字段，`forms.js` 优先调用 `ctx.userQuestions.ask({agent,questions})`：
目标 DSH 会话没有 live Agent 时临时 `ctx.agents.resume({resumeSessionId})`，问答结束/取消后 dispose；
官方 `dsh-client-ui-user-questions` 在桌面和手机端渲染原生问答卡，form 快照标 `native:true`，桌面 overlay 不重复显示。
含 `when` 条件字段或 external 等原生协议无法表达的表单，`client.js` 通过全局 `shell.overlay`
模态框渲染并调用同源 `/forms/reply` / `/forms/cancel`；原生“跳过”映射为取消原 form。
Host 端在调用 OpenCode 前按 Form schema 校验 required、string min/max/pattern/format、
number/integer 范围、boolean、multiselect minItems/maxItems 与 `when` 条件；external 字段提示在 OpenCode 中完成。

## 不变量

- OpenCode 持久数据与 API 是会话内容、状态、删除的权威来源。
- DSH 原生日志是派生镜像，不由用户手工改写；清理只针对已确认删除的派生数据。
- DSH 辅助请求（标题、时间线、压缩）由 DSH 侧本地响应，不消耗 OpenCode 上下文。
- 临时禁用：保留全部数据，只释放活跃句柄并将**之前未归档**的映射 DSH 会话归档隐藏；用户原本已归档的会话不标记为插件隐藏、重新启用时也不取消归档。重新启用只恢复插件临时隐藏的会话。
- 卸载：清理插件派生的 DSH 镜像、映射、工作区成员、projection cache、ACP 记录与草稿状态；不删除 OpenCode 原数据。
- 原生子智能体是只读派生镜像：`one-shot` 不禁用查看，但不提供 DSH 续写；删除根映射
  会级联清理其子映射；临时禁用保留子映射与子日志，卸载时一并清理。
- 设置 `DSH_OPENCODE_NATIVE_KEEP_MIRRORS=1` 可在临时禁用时跳过隐藏/清理，保留镜像行显示。
