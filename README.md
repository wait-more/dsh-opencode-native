# OpenCode 原生会话

[English](README.en.md)

**dsh-opencode-native** 把已有的 OpenCode 会话接管为 DeepSeek Harness（DSH）的原生 Session，同时让 OpenCode 继续做唯一的会话所有者和执行引擎。

> OpenCode 负责运行；DSH 负责原生发现、展示、集成与实时镜像。

详细目录、数据流与所有权边界见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。历史讨论稿已归档到 [docs/archive](docs/archive/acp-main-window-design.md)，不代表当前实现。

更新日志：[CHANGELOG.md](./CHANGELOG.md)

## 功能

- **接管已有会话**：发现本机 OpenCode 根会话，保留原 `ses_*` ID，为每个会话建立稳定的 DSH 原生 Session；不创建空白副本。
- **原生可发现**：DSH 中拥有真正的工作区归属、原始标题、历史、搜索、投影和事件，其他插件可像普通会话一样发现。侧栏只用专用青紫双卡片图标标识，不改标题文字。
- **DSH → OpenCode**：DSH 发出的用户消息直接进入同一个 OpenCode 会话，由 OpenCode 的模型、工具、权限、上下文与压缩执行；模型切换也发回原会话。
- **OpenCode → DSH**：TUI/手机端产生的新回合会实时镜像为 DSH 原生 turn/step。长回合开始时即展示，assistant 文本、推理和工具步骤持续追加，不重复也不提前结束。
- **思考强度双向同步**：OpenCode 目录中声明了思考档位（variants）的模型，在 DSH 模型选择器中以推理强度选项呈现，两侧实时双向同步——DSH 选择的强度作为 variant 写回同一 OpenCode 会话，OpenCode 侧的档位变更即时投影到 DSH；只有目录真实声明的档位才有效，未声明的模型不显示强度选项。已导入的存量会话在重连对账时自动回填当前档位。
- **原生后台任务**：OpenCode 后台 shell 按各会话工作目录通过 `/api/shell` 发现，并以插件自己的 **OpenCode 后台任务** 面板仅显示在所属 DSH 会话中，不会出现在其它会话，也不会注册成全局 unowned DSH job。支持用户停止转发到 OpenCode。后台完成后父会话的自动唤醒续写仍会镜像；后台 `subagent` 仍按其原生子智能体/自动续写链路处理。
- **原生子智能体**：OpenCode 的 `parentID` 子会话会物化为 DSH 原生一次性子智能体（`origin: "subagent"` + 父会话的 `subagent/catalog`）。在父会话右侧“子智能体”面板展开后，可点击查看每个子会话自己的消息、工具步骤与结果；只读，不从 DSH 给子智能体追加消息。目录只写入**已打开**的父会话：冷父会话先记 `catalogPending`，打开时一次批量追加，避免反复发布/销毁父会话导致侧栏闪烁。
- **OpenCode 提问（Form / Questions）**：识别 OpenCode 2.6 的 pending form，按会话工作目录对账并订阅 `form.created/replied/cancelled`。普通文本/选项/多选/自定义/布尔/数字问题优先映射为 **DSH 原生 `userQuestions` 问答卡**，通过目标 DSH 会话的 live Agent 展示，桌面与手机官方客户端共用同一通道；原生通道无法表达的 `when` 条件字段或 OpenCode 外部组件表单，在桌面端用插件 overlay 模态框兜底。回答通过原服务 `POST .../form/{id}/reply` 回传，原生“跳过”或桌面取消会取消原 form。
- **实时生命周期**：订阅 OpenCode 原生事件，自动导入新建根会话，同步删除已删会话，无需重启 DSH。
- **从 DSH 新建 OpenCode 会话**：空白新 DSH 会话的**工作区、模式所在行**右侧插件选项区有紧凑的 `OpenCode 会话` 选项。选中只记录创建意图并切到 OpenCode 模型；发送第一条消息时才在原服务创建真正的 OpenCode 根会话，并绑定到当前 DSH 草稿。
- **失败提示一致**：OpenCode 返回的模型额度、认证、上游服务等 provider 错误，与 TUI 一样作为可见的 assistant 提示展示，不再把模型侧错误误报成 DSH 协议失败 `ACP_PROMPT_FAILED`。
- **安全避让**：DSH 原生 Agent 正在运行或 ACP 回合进行中时，镜像层不并发写原生日志；网络等待后写入前会再次检查，避免 turn 编号冲突。

## 安装

从 npm 安装最新版本：

```sh
npm install dsh-opencode-native@latest
```

仓库根目录包含插件市场 `index.json`。用户也可以把以下 Git 源加入插件市场后在 Discover 中安装：

```text
git+https://github.com/wait-more/dsh-opencode-native.git
```

### 环境要求

- **OpenCode 2.6.x**：镜像事件流基于 EventV2，交互提问基于 Form API（已在 2.6.7 验证）；不支持 GlobalEvent v1。
- **DeepSeek Harness 0.3.0-rc.5 或 0.4.x**（`engines.dsh: >=0.3.0-rc.5 <0.5.0-0`，已在 0.4.0-rc.1 验证）。
- **Node.js ≥ 22**。

## 临时禁用与卸载

> **卸载提醒**
>
> 卸载本插件会清理 DSH 中由插件生成的全部 OpenCode 镜像会话，以及相关的记录、缓存、插件自己的智能体注册与整个插件状态目录；这些会话将不再显示在 DSH 中。
>
> 此操作**不会删除 OpenCode 中原有的会话或消息**，你仍可在 OpenCode 中继续使用这些会话。
>
> 如果只是暂时不用，建议先使用“停用”，不要卸载。

- **临时禁用插件**：不会删除 DSH 原生日志、映射或 ACP 记录。插件会取消并释放活跃的 DSH Agent/Session，只归档并隐藏**之前未归档**的对应 DSH 会话；用户原本已归档的会话不会被标记为插件隐藏，也不会在重新启用时被取消归档。重新启用后仅恢复由插件临时隐藏的会话。
- **卸载插件**：会清空所有由本插件派生的 DSH 原生镜像会话、映射、工作区归档成员、projection cache、ACP 续接记录和新建草稿状态，从共享 ACP 配置移除插件自己的 `opencode` 智能体注册（悬空 `defaultAgent` 自动回退），并整体删除 `$DSH_HOME/opencode-native` 状态目录（映射、journal、trace、错误日志、临时文件），卸载后不留任何残留；持久化 `pending-uninstall` 标记使被宿主退出打断的清理仍可追查。
- 两种操作都**不会删除 OpenCode 原始会话**；OpenCode 仍是唯一源数据。
- 如果只是临时禁用、但又希望保留显示和映射（不归档隐藏），可在启动 DSH 前设置 `DSH_OPENCODE_NATIVE_KEEP_MIRRORS=1`。

## 运行方式

插件以 MIT 许可的 `dsh-acp-agents` 为基础，保留 ACP 模型路由和原生外壳；但 OpenCode 会话的实际执行不走独立 ACP 子进程的 prompt。

1. 启动时先通过 OpenCode 原服务的 HTTP API 快速枚举根会话，把尚未物化的会话记为 `hydrating` 并立即在“正在导入 OpenCode”浮动面板中列出标题与工作区；后台队列再逐个拉取完整历史并物化，完成后移除待导入行并转为 DSH 原生会话。
2. 点击待导入会话会将其提升到队列最前，并尽量中止当前仍在拉取历史的任务；加载完成后自动打开对应原生会话。历史本身仍按单个会话完整拉取，因为 DSH 原生日志是追加式时间线，不能用假的占位 turn 污染。
3. 把历史翻译成规范的 DSH 原生事件并物化；持久保存 `ses_*` ↔ DSH Session UUID ↔ ACP 会话记录。根会话全部完成懒导入后，worker 通过 `listSessions` 发现 OpenCode 子会话并低优先级逐个物化为 DSH 一次性子 Session，向父原生日志追加 `subagent/catalog`，同时推送父/子摘要更新客户端投影。
4. DSH 发消息时，`src/opencode/execution.js` 向 TUI 正在使用的原服务发送 prompt；如需切模型，先更新同一个 OpenCode 会话的模型。随后轮询消息并把增量转成流式更新给 DSH。
5. OpenCode 外部消息由 `src/opencode/mirror-worker.js` 每约 1.5 秒按持久游标读取；只在完整回合边界提交，长回合则实时打开并逐步写入 DSH 原生 turn。
6. 全局 SSE `/api/event` 订阅 `session.created`、`session.deleted`；启动、重连及每 60 秒还会对账，弥补事件流断线期间可能遗漏的事件。

DSH 的标题、时间线、压缩等辅助请求在 DSH 本地处理，不消耗 OpenCode 上下文，也不触发对 OpenCode 会话的本地压缩。

## 实时导入与删除

### 新建会话

- **DSH 侧发起**：与工作区、模式同一行的 `OpenCode 会话` 默认关闭，只对尚未发送消息且未绑定的空白 DSH 草稿显示。工作区、草稿和正常新建流程照旧，不会立即产生空 OpenCode 会话。开启后默认使用 OpenCode 最近/默认模型；新会话开关会强制刷新一次模型目录，若目录只有合成 `default`，会自动执行 ACP probe（`testAgent('opencode')`）发现模型后再选择，不需要单独进设置页测试连接。模型选择器读取 ACP 模型目录时，缓存超过 5 分钟会在**后台异步**重新 probe（读取立即返回当前缓存，绝不阻塞 DSH 模型解析/Agent turn），完成后发布 `models-updated`；刷新失败保留旧目录用于可用模型选择，30 秒后才再重试，避免频繁拉起子进程。仍可用原模型选择器切换其他 OpenCode 模型；关闭会恢复此前的 DSH 模型。首条消息发送时，Host 调原服务 `POST /api/session`，由 **OpenCode 自己生成正规 `ses_*` ID**（不传自定义 id；OpenCode 虽接受自定义 id，但其 provider/免费额度运行时会拒绝）。每次创建在持久化状态中生成一次性 `creationId`，并写入 OpenCode 会话 `metadata.dshOpencodeNative`；响应丢失时用 `creationId` 对账恢复同一根，重试不会重复创建。绑定 `ses_*` 与当前 DSH Session、cwd、ACP 续接记录后直接把该消息发给原服务。早期错误格式 `ses_dsh…` 的映射会在下次使用时自动重建并清理坏根。
- 新根会话创建事件进入待导入队列。OpenCode 子会话不会作为侧栏顶层 DSH 会话导入，而是挂到所属父会话的原生子智能体目录，可只读打开查看。
- 空会话或首轮仍在生成时暂缓，并约每 2 秒重试；首个完整 turn 出现后自动物化、挂到对应工作区、写入 ACP 续接记录并发布为原生会话（通常数秒内）。
- 无需重启 DSH。SSE 重连、启动和每分钟全量对账也能发现遗漏的新根会话。

### 删除会话

- 收到 OpenCode 权威 `session.deleted` 事件后，再以 `GET /api/session/{ses_*}` 返回 **404** 作为二次确认；网络错误、超时、5xx 或空响应都不会触发删除。
- 确认后取消并移出 DSH Agent，flush 并 detach 原生 Session，移除工作区/归档成员、原生日志目录、projection cache、ACP 记录与映射，并发送 `api-session/removed` 让桌面/手机列表同步移除。
- 这是单向派生数据清理：OpenCode 原数据已经先被删除，插件不会因为 DSH 侧操作而删除 OpenCode 会话。

## 数据位置

| 数据 | 位置 |
|---|---|
| 映射、游标、后台任务跟踪状态 | `$DSH_HOME/opencode-native/sessions.json` |
| 新建草稿的 OpenCode 意图、原 DSH 模型、幂等创建认领 | `$DSH_HOME/opencode-native/new-sessions.json` |
| ACP 配置与续接记录 | `$DSH_HOME/acp-agents/` |
| DSH 原生镜像日志 | `$DSH_HOME/sessions/.../<dshSessionId>/session.v4.jsonl.zstd` |
| DSH projection cache | `$DSH_HOME/storages/session_projcache/sessions/<dshSessionId>.json` |
| 镜像错误诊断 | `$DSH_HOME/opencode-native/mirror-errors.log` |

原始 OpenCode 数据不会被本插件重写；发送消息仍遵循 OpenCode 自己的权限与模型额度规则。模型目录与账号认证由本机 OpenCode 原服务负责，本插件不保存凭据。

## 界面

浏览器客户端 `client.js` 注册三处界面：侧栏会话行尾部的小徽标（为 OpenCode 原生会话显示专用图标）、New Session 行 `conversation.hero.options` 官方列表中由宿主统一右对齐的 `OpenCode 会话` 创建选项，以及 `shell.overlay` 中的“正在导入 OpenCode 会话”待导入面板。DSH 侧栏没有向原生工作区列表插入占位行的官方槽位，因此待导入行使用独立浮层而不是伪造原生会话；面板按 OpenCode 最近更新时间排序，默认只显示最近 5 条，更多时通过“展开全部”在固定高度内滚动。点击待导入行会调用同源 `/plugin/dsh-opencode-native/import-priority`，优先完成后通过 `uiWorkspace.openSession` 打开会话。待导入面板与徽标读取同源 `/plugin/dsh-opencode-native/sessions`；新建选项调用同源 `/plugin/dsh-opencode-native/new-session-intent`。当前版本不提供独立设置页或输入框模型选择器，也不添加 `OC · ` 标题前缀。OpenCode 子会话复用 DSH 自带右侧“子智能体”活动面板，不需要自定义客户端界面；展开列表后点击条目会打开 DSH 原生只读子会话。

## 可选环境变量

| 变量 | 作用 |
|---|---|
| `DSH_OPENCODE_COMMAND` | 指定 OpenCode 可执行文件路径（用于 ACP 模型目录/外壳发现） |
| `DSH_OPENCODE_NATIVE_EAGER` | 设为 `1` 时禁用懒加载，恢复启动后串行物化全部 OpenCode 根会话 |
| `DSH_OPENCODE_NATIVE_ONLY` | 逗号分隔的 `ses_*` 列表，启动首轮只物化指定会话；后续 SSE 仍会发现新根会话 |
| `DSH_OPENCODE_NATIVE_BOOTSTRAP_LIMIT` | 限制启动首轮最多物化数量；`0` 或不设为不限制 |
| `DSH_OPENCODE_NATIVE_KEEP_MIRRORS` | 设为 `1` 时临时禁用插件不隐藏/归档 OpenCode 镜像行 |
| `DSH_OPENCODE_NATIVE_IMPORT_CONCURRENCY` | 显式覆盖导入并发数（1–16）。默认按可用逻辑核心与当前可用内存自适应：保留约一半核心及 1.5GB/15% 内存余量；根会话按较重任务估算、子会话按较轻任务估算，各自最多 4 路，内存不足时自动降到 1 |

## 代码结构

```text
index.js         DSH Host 薄入口 -> src/index.js
client.js        浏览器侧栏徽标入口
src/acp/         继承的 ACP 路由、模型目录与原生外壳底座
src/opencode/    OpenCode 原服务协议、导入、实时镜像、后台提示与生命周期同步
test/opencode/   新增模块测试
test/            继承 ACP 测试与辅助
docs/ARCHITECTURE.md  现行架构与数据流
docs/archive/    仅保存的历史设计与上游讨论稿
```

## 开发与测试

```sh
npm test              # 本项目新增模块测试
npm run test:upstream # 继承的 ACP 路由/管理/客户端测试
```

修改代码后，profile 使用 `file:` 安装副本，需要重装 bundle 才会使新代码生效。运行数据属于用户环境，不要用测试替换真实 `$DSH_HOME`。

## 许可

MIT。基于 `lilinfangrelax/dsh-acp-agents`（MIT）的 ACP 路由与会话客户端实现。
