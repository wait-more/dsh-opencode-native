# OpenCode 原生会话

[English](README.en.md)

**dsh-opencode-native** 把已有的 OpenCode 会话接管为 DeepSeek Harness（DSH）的原生 Session，同时让 OpenCode 继续做唯一的会话所有者和执行引擎。

> OpenCode 负责运行；DSH 负责原生发现、展示、集成与实时镜像。

详细目录、数据流与所有权边界见 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。历史讨论稿已归档到 [docs/archive](docs/archive/acp-main-window-design.md)，不代表当前实现。

## 功能

- **接管已有会话**：发现本机 OpenCode 根会话，保留原 `ses_*` ID，为每个会话建立稳定的 DSH 原生 Session；不创建空白副本。
- **原生可发现**：DSH 中拥有真正的工作区归属、原始标题、历史、搜索、投影和事件，其他插件可像普通会话一样发现。侧栏只用专用青紫双卡片图标标识，不改标题文字。
- **DSH → OpenCode**：DSH 发出的用户消息直接进入同一个 OpenCode 会话，由 OpenCode 的模型、工具、权限、上下文与压缩执行；模型切换也发回原会话。
- **OpenCode → DSH**：TUI/手机端产生的新回合会实时镜像为 DSH 原生 turn/step。长回合开始时即展示，assistant 文本、推理和工具步骤持续追加，不重复也不提前结束。
- **后台任务提示**：识别 OpenCode 后台 shell 任务的运行与完成 synthetic 消息，在 DSH 中显示运行/完成提示，并继续镜像后台任务自动唤醒的续写。
- **实时生命周期**：订阅 OpenCode 原生事件，自动导入新建根会话，同步删除已删会话，无需重启 DSH。
- **安全避让**：DSH 原生 Agent 正在运行或 ACP 回合进行中时，镜像层不并发写原生日志；网络等待后写入前会再次检查，避免 turn 编号冲突。

## 运行方式

插件以 MIT 许可的 `dsh-acp-agents` 为基础，保留 ACP 模型路由和原生外壳；但 OpenCode 会话的实际执行不走独立 ACP 子进程的 prompt。

1. 通过 OpenCode 原服务的 HTTP API 枚举根会话与历史。
2. 把历史翻译成规范的 DSH 原生事件并物化；持久保存 `ses_*` ↔ DSH Session UUID ↔ ACP 会话记录。
3. DSH 发消息时，`src/opencode/execution.js` 向 TUI 正在使用的原服务发送 prompt；如需切模型，先更新同一个 OpenCode 会话的模型。随后轮询消息并把增量转成流式更新给 DSH。
4. OpenCode 外部消息由 `src/opencode/mirror-worker.js` 每约 1.5 秒按持久游标读取；只在完整回合边界提交，长回合则实时打开并逐步写入 DSH 原生 turn。
5. 全局 SSE `/api/event` 订阅 `session.created`、`session.deleted`；启动、重连及每 60 秒还会对账，弥补事件流断线期间可能遗漏的事件。

DSH 的标题、时间线、压缩等辅助请求在 DSH 本地处理，不消耗 OpenCode 上下文，也不触发对 OpenCode 会话的本地压缩。

## 实时导入与删除

### 新建会话

- 新根会话创建事件进入待导入队列；OpenCode 子会话不会作为顶层 DSH 会话导入。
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
| ACP 配置与续接记录 | `$DSH_HOME/acp-agents/` |
| DSH 原生镜像日志 | `$DSH_HOME/sessions/.../<dshSessionId>/session.v4.jsonl.zstd` |
| DSH projection cache | `$DSH_HOME/storages/session_projcache/sessions/<dshSessionId>.json` |
| 镜像错误诊断 | `$DSH_HOME/opencode-native/mirror-errors.log` |

原始 OpenCode 数据不会被本插件重写；发送消息仍遵循 OpenCode 自己的权限与模型额度规则。模型目录与账号认证由本机 OpenCode 原服务负责，本插件不保存凭据。

## 界面

浏览器客户端 `client.js` 仅注册侧栏会话行尾部的小徽标：同源读取只含 DSH Session ID 的 `/plugin/dsh-opencode-native/sessions`，为 OpenCode 原生会话显示专用图标。当前版本不再提供独立设置页或输入框模型选择器，也不添加 `OC · ` 标题前缀。

## 可选环境变量

| 变量 | 作用 |
|---|---|
| `DSH_OPENCODE_COMMAND` | 指定 OpenCode 可执行文件路径（用于 ACP 模型目录/外壳发现） |
| `DSH_OPENCODE_NATIVE_ONLY` | 逗号分隔的 `ses_*` 列表，启动首轮只物化指定会话；后续 SSE 仍会发现新根会话 |
| `DSH_OPENCODE_NATIVE_BOOTSTRAP_LIMIT` | 限制启动首轮最多物化数量；`0` 或不设为不限制 |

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
