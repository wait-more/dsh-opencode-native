# dsh-opencode-native

## 目标与边界

OpenCode 是导入会话的唯一所有者和执行引擎；DeepSeek Harness（DSH）只提供原生
Session 外壳、展示、集成与实时镜像。

每个 OpenCode 根会话在 DSH 中映射为一个普通原生 Session：侧栏/工作区归属、标题、
cwd、模型、历史、搜索、projection 与事件都通过 DSH 公共 API 可读，其他插件不需要
知道本插件的存在。

- DSH 发出的消息、模型选择和取消请求发回同一个 OpenCode 会话处理。
- OpenCode 控制模型、工具、权限、上下文、压缩和后台 shell 任务。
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
│     ├─ events.js          /api/event SSE 订阅与解析（created/deleted）
│     ├─ session-map.js     OpenCode ↔ DSH ↔ ACP 持久映射与游标规范
│     ├─ native-materialize.js  历史翻译为合法 DSH 原生事件
│     ├─ bootstrap.js       发现根会话、物化、工作区挂载与 ACP 续接记录
│     ├─ execution.js       DSH→原服务 prompt/模型选择与进度回传
│     ├─ mirror.js          完整回合边界判断与事件游标
│     ├─ mirror-worker.js   OpenCode→DSH 实时镜像、后台任务提示、生命周期对账
│     ├─ background.js      后台 shell 运行/完成提示提取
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

`src/index.js` 启动时调用 `bootstrapOpenCodeNative`：枚举 OpenCode 原服务根会话，
为每个 `ses_*` 分配稳定的 DSH Session UUID，通过 DSH 原生 persistence 写入历史并
发布 `api-session/added`。发现空会话时先保持 pending/延后，不产生半截历史。

### 2. DSH → OpenCode

`chat-provider` 对 OpenCode provider 跳过独立 ACP 子进程的 prompt，改由
`opencode/execution.js` 向 TUI 正在使用的原 HTTP 服务发送 prompt；轮询消息并把
assistant reasoning/text/tool 增量转成 ACP 风格 update 给 DSH sink。回合结束把精确
idle 游标交给镜像 worker，避免重复镜像 DSH 自己发起的回合。

### 3. OpenCode → DSH

`opencode/mirror-worker.js` 每约 1.5 秒读取原服务新消息：

- 只在完整回合边界消费；外部长回合开始即创建原生 DSH turn，并按步骤实时追加；
- 模型/工具/后台任务提示映射为独立 assistant step；
- 外部消息在 DSH Agent 空闲时通过原生 Session API 写入并发布，DSH 发起的回合计入
  跳过集合；网络等待后写前再次检查 Agent 状态，避免并发写碰撞；
- 没有活跃 Agent 的冷会话使用短生命周期写句柄，结束后释放并恢复列表行。

### 4. 会话生命周期

- `opencode/events.js` 订阅 OpenCode 原生 `/api/event` 的 `session.created` 与
  `session.deleted`。
- 新根会话进入待导入队列，首个完整 turn 出现后自动物化、挂工作区并发布，无需重启。
- 删除事件只触发核对；必须以 `GET /api/session/{id}` 的明确 404 确认后，才取消并
  移出 DSH Agent、detach 原生 Session、移除工作区/归档/缓存/ACP 记录/映射，并发送
  `api-session/removed`。网络错误与 5xx 不会删除任何数据。
- SSE 重连、插件启动和每分钟对账补发现事件流断开期间遗漏的新建与删除。

## 不变量

- OpenCode 持久数据与 API 是会话内容、状态、删除的权威来源。
- DSH 原生日志是派生镜像，不由用户手工改写；清理只针对已确认删除的派生数据。
- DSH 辅助请求（标题、时间线、压缩）由 DSH 侧本地响应，不消耗 OpenCode 上下文。
- 卸载只移除插件代码与配置，不删除 OpenCode 原数据。
