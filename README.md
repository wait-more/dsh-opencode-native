# OpenCode 原生会话

**dsh-opencode-native** 把已有的 OpenCode 会话接管为 DeepSeek Harness 的原生 Session，同时让 OpenCode 继续做唯一的会话所有者和执行引擎。

> OpenCode 负责运行；DSH 负责原生发现、展示和集成。

## 它做什么

- **接管已有 OpenCode 会话**：发现本机 OpenCode 会话，保留原始 `ses_*` ID，不创建空白副本。
- **原生可发现**：每个 OpenCode 会话在 DSH 里有真正的原生 Session、工作区归属、标题、历史、搜索、投影和事件，侧栏与其他插件可以像普通 DSH 会话一样发现它。
- **OpenCode 原生执行**：用户消息、回合、模型调用、工具、权限、模型切换、上下文管理与压缩都由 OpenCode 完成。
- **双向交互**：从 DSH 发消息会进入同一个 OpenCode 会话；在 OpenCode TUI/手机端产生的消息会增量镜像回 DSH 原生日志。
- **模型同步**：在 DSH 里切换模型会通过 ACP 应用到同一个 OpenCode 会话；旧会话里已失效的 mode 或模型别名会自动修正为可用值。
- **辅助请求隔离**：DSH 的标题、时间线摘要、压缩等辅助请求在 DSH 本地处理，不会把 DSH 上下文发给 OpenCode，也不会触发 OpenCode 或 DSH 的本地压缩。

## 实现方式

插件以 MIT 许可的 `dsh-acp-agents` 为基础，使用 OpenCode 原生 ACP 通道（`opencode acp`）：

1. 从 OpenCode 本地服务 API 读取已有根会话；
2. 把 OpenCode 历史物化为规范的 DSH 原生 Session（turn / step / 消息 / 工具调用与结果）；
3. 写入持久映射：OpenCode 会话 ID ↔ DSH Session ID ↔ ACP 会话 ID；
4. ACP `session/load` 续接原 OpenCode 会话，不新建空白会话；
5. 后台镜像 worker 按游标同步 OpenCode 外部新消息。

核心不变量：

- OpenCode 是会话内容与会话状态的唯一真相；
- DSH 原生日志是单向派生的镜像，由该插件写入；
- DSH 不在 OpenCode 会话上运行自己的 Agent 回合或本地压缩。

## 使用

安装后，插件会：

- 自动发现已有 OpenCode 会话并在后台物化；
- 把会话挂回原 `cwd` 对应的 DSH 工作区；
- 在插件的 OpenCode 路由下暴露 OpenCode 当前可用模型；
- 定期（默认每 5 秒）同步 OpenCode TUI/手机端产生的新消息。

在设置页的 **OpenCode 原生会话** 中可以查看 OpenCode ACP agent 的配置与连接状态。

可选环境变量：

| 变量 | 作用 |
|---|---|
| `DSH_OPENCODE_COMMAND` | 指定 OpenCode 可执行文件路径 |
| `DSH_OPENCODE_NATIVE_ONLY` | 逗号分隔的 OpenCode `ses_*` 列表，只处理指定会话 |
| `DSH_OPENCODE_NATIVE_BOOTSTRAP_LIMIT` | 限制本次启动最多物化的会话数，`0` 表示不限制 |

## 数据与安全

- 映射与镜像游标：`$DSH_HOME/opencode-native/sessions.json`
- ACP 续接记录：`$DSH_HOME/acp-agents/sessions.json`
- 原生日志：`$DSH_HOME/sessions/.../<dshSessionId>/session.v4.jsonl.zstd`
- 原始 OpenCode 数据不会被本插件删除或重写；发送消息仍遵循 OpenCode 自己的权限与模型额度规则。

## 开发

```sh
node --test test/opencode-native.test.mjs test/native-materialize.test.mjs test/opencode-bootstrap.test.mjs test/opencode-mirror.test.mjs test/opencode-mirror-worker.test.mjs
```

上游 ACP 基础测试：

```sh
node test/run-tests.mjs
node test/chat-provider-test.mjs
node test/manager-test.mjs
```

架构与所有权边界见 [ARCHITECTURE.md](ARCHITECTURE.md)。

## 许可

MIT。基于 `lilinfangrelax/dsh-acp-agents`（MIT）的 ACP 路由与会话客户端实现。
