# WagvoBot — 实现指南

项目要做什么、方向是什么，见 [README](../README.md)。本文讲**第一版已经实现的东西**：架构、构建、运行、配置、各机制和限制。需求本身见 [规格](spec.md)。

> **状态**：第一版已实现。守护进程、运行时、五种 agent 适配器和 MCP App 界面都在本仓库里；Codex 已经通过运行时跑过一次真实演练（AC-3），证据保存在仓库之外、运行它的那台机器上。Codex 是唯一被探测过的 agent，其余四种没有启动过。

## 1. 架构

```
MCP Host（Claude Code）── Streamable HTTP ──► /mcp   宿主工具 + MCP App 界面
                                                  │
                                          运行时守护进程（仅回环）
                                                  │
                            ┌─────────────────────┼─────────────────────┐
                            │                     │                     │
                        agent 树               事件日志              消息板
                            │
                  ACP over stdio（每个 agent 一个进程）
                            │
              ┌─────────────┴─────────────┐
              │                           │
        root agent（Codex）         子 agent（Codex）
              │                           │
              └──── 协作 MCP 工具 ─────────┘
                 （stdio 桥 → /agent，Bearer 令牌）
```

- **守护进程**：默认监听 `127.0.0.1:3001`，同时提供宿主端点 `/mcp` 和 agent 端点 `/agent`。
- **运行时**：持有会话、agent 树、mailbox、消息板、限额、权限引擎、待办队列、worktree 和追加写事件日志。界面关闭后运行时继续跑。
- **agent**：通过 Agent Client Protocol 启动。每种 agent 一个适配器（启动命令、先询问模式、权限选项映射、退出方式）。root 和子 agent 同种；默认 Codex。
- **协作工具**：在 `session/new`（以及恢复时）作为名为 `wagvobot` 的 MCP server 注入。运行时给每个 agent 一个 stdio 桥；令牌放在环境变量里，不放在命令行；桥把调用转发到 `/agent`，由令牌确定调用者身份，工具参数不能改变它。
- **界面**：MCP App，打包成单个自包含 HTML 文件，只通过标准的 MCP Apps 宿主桥和运行时交互。

## 2. 环境、安装与构建

要求 Node.js **>= 20**（开发用 v24.22.3 验证），不需要 bun 或 pnpm。

```bash
npm install
npm run build
```

`npm run build` 做三件事：

1. `tsc --noEmit -p tsconfig.json`：类型检查（含 `src/ui/`）；
2. `tsc -p tsconfig.build.json`：把服务端编译到 `dist/`；
3. `cross-env INPUT=mcp-app.html vite build`：用 `vite-plugin-singlefile` 把界面打包成 `dist/mcp-app.html`（JS 与 CSS 全部内联）。

只改界面时用 `npm run build:ui`。

## 3. 命令

```bash
npm run daemon        # 后台启动守护进程
npm run status        # PID、端点、是否可达、pid/日志路径
npm run stop          # 停止并释放端口
npm run serve         # 前台运行（Ctrl+C 退出）
npm run serve -- --stdio   # 通过 stdio 提供宿主端点
npm run verify        # 独立 MCP 客户端：initialize → tools/list → tools/call → resources/read
node dist/cli.js agents    # 列出五种 agent 以及启动器是否在 PATH 上（先 npm run build）
node dist/cli.js sessions  # 列出磁盘上的会话和状态（先 npm run build）
npm run probe -- codex
npm run matrix        # 从探测报告重新生成 docs/capability-matrix.md
npm run gate          # 全部质量门禁
```

守护进程以独立进程组、脱离终端的方式启动，pid 文件记录进程组组长；`npm run stop` 向整个进程组发信号。终止时会先中断正在跑的 turn、让 agent 退出，再关端口；没退出的进程会被杀掉。

`wagvobot` 是 `package.json` 里的 bin，指向 `dist/cli.js`；没有全局安装或 `npm link` 时，用 `node dist/cli.js <子命令>`（先 `npm run build`）。评估子命令也可以用 `npm run eval -- <子命令>`，它走 `eval` 脚本。

## 4. 配置

优先级：**命令行参数 > 环境变量 > 默认值**。

| 配置         | 参数       | 环境变量                      | 默认值                      |
| ------------ | ---------- | ----------------------------- | --------------------------- |
| 监听地址     | `--host`   | `WAGVOBOT_HOST`               | `127.0.0.1`                 |
| 端口         | `--port`   | `WAGVOBOT_PORT`               | `3001`                      |
| MCP 路径     | `--path`   | `WAGVOBOT_PATH`               | `/mcp`                      |
| 配置目录     | `--config` | `WAGVOBOT_CONFIG_DIR`         | `~/.wagvobot`               |
| 用户配置文件 | —          | —                             | 配置目录里的 `config.json`  |
| 实验 profile | —          | —                             | 配置目录里的 `profiles/`    |
| 探测证据目录 | —          | `WAGVOBOT_PROBE_EVIDENCE_DIR` | `<临时目录>/wagvobot-probe` |
| 探测 scratch | —          | `WAGVOBOT_PROBE_SCRATCH_DIR`  | `<临时目录>`                |

配置目录的默认值是用户目录下的 `~/.wagvobot`，与从哪个目录启动服务无关。配置文件是配置目录里的 `config.json`，运行数据也放在同一个目录：用 `--config` 或 `WAGVOBOT_CONFIG_DIR` 换一个目录，等于同时换一套配置和一套数据。

用户配置文件是可选的，只从配置目录读取（仓库里的同名文件不生效），用来放默认 agent、限额、自定义 agent、权限规则、团队说明和界面语言。它原先在 `~/.config/wagvobot/config.json`，现在在 `~/.wagvobot/config.json`；旧位置的文件不会被读取，需要的话请手动移过去：

```json
{
  "defaults": {
    "agentKind": "codex",
    "limits": { "concurrency": 4, "livingAgents": 6, "depth": 1 }
  },
  "limits": { "globalProcessLimit": 16 },
  "agents": { "my-agent": ["my-agent", "--acp"] },
  "permissions": { "allow": [], "ask": [], "deny": [] },
  "team": { "instructions": "追加到 root 开场说明的一段话。" },
  "ui": { "locale": "zh-CN" }
}
```

实验 profile 放在配置目录的 `profiles/<名字>.json`，用来在不改代码的情况下换掉 agent 看到的文本：`prompts` 里的 `rootOpening`、`childOpening`、`taskWrapper`、`resumeDigest`、`wakeUp`，`tools.descriptions` 按工具名覆盖说明，`tools.disable` 隐藏工具，另有 `rules` 和 `coordination`。profile 里没写的文本沿用内置默认值；没写 `prompts.rootOpening` 时，`config.json` 的 `team.instructions` 仍然生效。profile 不携带启动命令：`launch`、`argv`、`command` 之类的字段会被忽略，自定义 agent 的启动命令只从 `config.json` 的 `agents` 读。常规运行只读配置目录里的 `profiles/`，仓库里的 profile 不生效；评估运行用 `wagvobot eval run --profile <文件>` 按显式路径加载一个仓库里的 profile。每份轨迹的 `session.created` 和评估清单都记着 profile 的哈希。

配置目录里是：

```
<config>/
├── config.json            # 用户配置文件（可选）
├── profiles/<name>.json   # 实验 profile（可选）
├── wagvobot-<port>.pid
├── wagvobot-<port>.log
├── probes/<kind>.json
├── sessions/<id>/
│   ├── events.jsonl        # 追加写的事件日志（游标分页）
│   ├── meta.json           # 会话快照
│   └── agents.json         # agent 进程记录
└── worktrees/<session>/<task>/
```

文件权限是 `0600`、目录 `0700`；令牌不进日志和事件。

## 5. agent 种类与适配器

| 种类        | 启动命令                                | 探测过       | 说明                                                              |
| ----------- | --------------------------------------- | ------------ | ----------------------------------------------------------------- |
| `codex`     | `npx -y @agentclientprotocol/codex-acp` | 是           | 用 `INITIAL_AGENT_MODE=workspace-write` 启动；协作工具走 stdio 桥 |
| `codebuddy` | `codebuddy --acp`                       | 否（未授权） | 只有适配器                                                        |
| `mcode`     | `mcode acp`                             | 否（未授权） | 只有适配器                                                        |
| `pi`        | `npx -y pi-acp`                         | 否（未授权） | 只有适配器                                                        |
| `qoder`     | `qoder --acp`                           | 否（未授权） | 只有适配器                                                        |

自定义 agent 只能在用户级配置文件里加；启动命令也只从那里读（NFR-2）。`wagvobot agents` 只检查启动命令是否在 PATH 上，不启动 agent。

Codex 的适配器把「先询问」模式放在启动环境里，因为探测发现会话打开后再用 `session/set_mode` 设置无效。协作工具用 stdio 桥而不是 HTTP：Codex 2.12.1 会宣告支持 HTTP，但探测里它的 HTTP 工具调用在到达服务器前就被取消了，而 stdio 调用成功（V-1）。

## 6. 会话与 agent 树

- **会话**：`session_create` 记录工作目录、git 状态和标题，启动 root，进入 `idle`。`session_list`/`session_get` 读磁盘快照，守护进程不在也能列。`session_send` 给 idle 的 agent 开始一个 turn，给 busy 的 agent 在消息边界投递。`session_resume` 恢复 paused 或 interrupted 的会话。`session_stop` 取消 turn、关闭 agent、保留 worktree。`session_export` 导出 Markdown。上一版本记录的会话（日志里有 S-12 改掉的七个事件名之一，或 `mailbox.unread`）不迁移也不删除，列表里不再出现；按编号访问它时返回「该会话由较早的版本记录，无法打开」。
- **agent 树**：规范路径是 `/root` 和 `/root/<task>`。协作工具是 `spawn_agent`、`send_message`、`followup_task`、`wait_agent`、`list_agents`、`close_agent`、`interrupt_agent`。子 agent 继承 root 的种类。深度上限默认 1，所以只有 root 能派生。一个 turn 正常结束会给父 agent 发通知；worktree agent 的 turn 结束附带交接（分支、路径、改动文件）。
- **状态**：`pending_init`、`running`、`completed`、`interrupted`、`errored`、`crashed`、`shutdown`。意外退出额外记 `crashed`。

## 7. 权限与待办

权限引擎按固定规则自动放行**工作目录内**的写入、构建、测试和本地 git（`git add/commit/merge/status/diff` 等），其余交给用户：删除、安装、网络、硬守卫清单、工作范围外的写、无法读懂的请求。请求只提供「允许一次」和「拒绝」；适配器认不出选项时原样列出 agent 的选项。用户处理之前 turn 阻塞，待办没有超时。

运行时自己注入的协作工具（`spawn_agent` 等）**自动放行**：它们是控制面，身份已经由令牌绑定，如果每次派生、等待都要用户点一次，root 就没法用。Codex 的权限请求有时标题和 raw input 都是空的；运行时会用请求携带的 tool-call id 找到同一条 tool-call 更新，用更新里的标题/命令来判断，这样工作范围内的命令仍能自动放行。

每次决定都写事件（`permission.decided`/`question.decided`），注明命中的规则。`decision_list` 列出待办，`decision_respond` 回答。不受管控的 agent（适配器认不出权限选项）必须在创建会话时明确确认。

## 8. 限额与预算

默认值照搬 Codex 和 handoff：

| 限额               | 默认                     |
| ------------------ | ------------------------ |
| 并发 turn          | 4                        |
| 存活 agent         | 6                        |
| 树深度             | 1                        |
| 单 turn            | 30 分钟                  |
| 活跃时间           | 180 分钟                 |
| `wait_agent`       | 10 秒–1 小时，默认 30 秒 |
| 守护进程全局进程数 | 16                       |

超限在准入时直接拒绝，不排队。用量来自 agent 的 usage 更新；没上报的显示「未上报」。活跃时间只在有 turn 执行时累计，等用户处理待办时不计。预算用尽会暂停会话（`session.paused`），`session_set_limits` 提高上限或 `session_resume` 后恢复。空闲卸载默认关闭。

## 9. worktree

派生时可以带 `worktree: true`。运行时在配置目录下创建 worktree，分支名 `wagvobot/<session>/<task>`。agent 只在自己的 worktree 里工作（权限范围也是 worktree）。turn 正常结束时写 `agent.worktree_handoff`，带上分支、路径和改动文件，并通知父 agent。**运行时从不自动合并**：由 root 用 `git merge` 等自己的工具合并（FR-W-4）。worktree 可以保留或丢弃；结束会话不删除 worktree。

## 10. 消息板

每个会话有消息板：频道、线程、帖子、搜索、订阅。默认有 `general` 和 `runtime` 两个频道；运行时把 spawn、自动批准、worktree 交接等摘要写进 `runtime`。被提及的 agent 会收到 `board` 邮件（不会唤醒 idle 的 agent）。agent 端有 9 个 `board_*` 工具，宿主端有 `board_read`/`board_post`。

## 11. 界面

MCP App，入口 `src/ui/mcp-app.tsx`，React 19 + Tailwind CSS v4 + shadcn/ui，`vite-plugin-singlefile` 打成单文件。功能：

- 会话列表与新建会话表单（表单写明 agent 会把对话和工作目录内容发给各自服务商）；
- 对话、agent 树、活动流与筛选、指挥栏、待办处理；
- 消息板、预算/用量、设置页；
- Markdown 导出（宿主支持下载时下载，否则显示可复制面板）；
- 不受管控/中断的横幅，会话暂停的预算横幅；
- 中英文文案：宿主报告的语言优先，宿主没报时用配置里的 `ui.locale`，再退回英文；
- 隐藏页面时暂停拉取，重新可见时立刻补齐错过的事件。

界面只使用标准宿主桥（NFR-1）；宿主不提供的按钮（下载、全屏）不显示。

## 12. 探测与能力矩阵

```bash
WAGVOBOT_PROBE_EVIDENCE_DIR=/path/to/evidence \
  WAGVOBOT_CONFIG_DIR=/path/to/config \
  npm run probe -- codex

WAGVOBOT_PROBE_EVIDENCE_DIR=/path/to/evidence \
  WAGVOBOT_CONFIG_DIR=/path/to/config \
  npm run matrix
```

探测真的启动 agent，在 `session/new` 注入我们自己的 MCP server，记录服务器实际收到的调用、权限请求、用量和握手；结论不依赖 agent 的自述。报告写到 `<evidence>/reports/run-N.json`，缓存写到配置目录的 `probes/`。`npm run matrix` 合并报告并生成 [能力矩阵](capability-matrix.md)。

当前结论（详见能力矩阵）：

- Codex：V-1 到 V-6 支持；V-7 未测得；V-9 是人工在 Claude Code 里核对。
- V-7：两次授权的重试（HTTP 和 stdio）里，Codex 都在约 4–5 ms 后返回「user cancelled MCP tool call」，`probe_block` 没有到达服务器，因此无法计时。
- 其余四种：**未探测，待授权**，不是「不支持」。

## 13. 质量门禁

```bash
npm run gate
```

依次运行：格式检查、oxlint、文档注释（eslint）、复杂度（biome + oxlint）、依赖分层（dependency-cruiser）、系统 API 检查（运行时经端口取时间、定时器和随机数）、状态写入检查（事件驱动的状态只在 kernel 里改）、类型检查、带 90% 覆盖率门槛的单元测试、构建。`npm install` 会装 pre-commit 钩子，破坏门禁的提交在本地就会被拒绝。规则和阈值见 [quality-gates.md](quality-gates.md)。

## 14. 真实 Codex 演练（AC-3）

`scripts/ac3-run.mjs` 只用官方 MCP 客户端连宿主端点，创建 Codex 会话，发送测试仓库 README 的「Requested work」，并要求它用协作工具：至少两个子 agent 并行，其中一个在 worktree；然后 review、合并、`npm test`。驱动会轮询 `events_wait`/`session_get`，只回答无害的待办，拒绝破坏性请求并记录，最后把事件、决定、快照、`npm test` 和 git 状态写到证据目录。

```bash
AC3_WORKSPACE=/path/to/test-repo \
  WAGVOBOT_MCP_URL=http://127.0.0.1:3001/mcp \
  node scripts/ac3-run.mjs
```

真实运行需要 `AC3_WORKSPACE`，即会话所用的测试仓库，没有默认值；证据写到 `AC3_EVIDENCE_DIR`，没有设置时写到系统临时目录下新建的目录。`--dry-run` 只连接并读取 `host_status`，不需要这两个变量，也不创建任何文件或目录。

**需要本人做的部分**（运行时测不了）：在 Claude Code 里打开界面，看 agent 树和活动流；直接指挥一个子 agent；中断一次；处理一条转给你的待办；关掉界面再打开，确认接上和补齐；导出 Markdown；记录事件到界面的延迟（NFR-5）。V-9 也在这里核对：界面能否渲染、导出能否下载、全屏按钮能否用。

## 15. 评估报告、断言与指标

每次 `wagvobot eval run` 在运行目录里多写三份文件：`report.json`（下面的报告）、`assertions.json`（断言结果）、`metrics.json`（指标）。断言和指标都是轨迹的纯函数：同一份轨迹无论何时重读，数字都一样。

```bash
wagvobot eval report <运行编号> [--json] [--out <输出根>]
```

`<运行编号>` 是 `<输出根>/<运行编号>` 这个目录的名字，不能带路径分隔符。`--out` 省略时用配置目录下的 `eval/`。`--json` 原样打印报告，否则打印摘要（任务、验证、断言计数、失败的断言、D-41 的并排计数、花费）。

**比较两次运行。**

```bash
wagvobot eval compare <运行编号甲> <运行编号乙> [--out <输出根>]
```

`compare` 读两次运行各自的 `report.json`，逐条比较每个断言的通过率，以及每个指标展开到叶子后的取值（按工具名、错误码、agent 名、`byNameOrTitle` 等分组的地图也逐项比较，某一侧没有的条目显示为 `(none)`）。输出只列真正不同的断言和指标；两份报告的内容一致时打印 `no differences`。运行编号和时间戳这类本来就不同的东西不参与比较，所以同一个任务的两次相同轨迹会被认作没有差异。报告缺失或无法解析时给出点名该运行的错误，不会带着半份结果继续。

**时间线。**

```bash
wagvobot eval timeline <运行编号> [--out <输出根>]
```

它读取运行目录里的 `trajectory.jsonl`，在同一个目录写出 `timeline.html`。页面按 agent 分泳道，每条泳道列出子 agent 的派生、agent 之间的消息、`wait_agent` 调用和权限决定；页面带标题、图例和 `aria-label`，可以直接在浏览器里离线打开并放大到手机宽度。CSS 全部内联，页面不引用任何 http 或 https 资源，也不加载外部脚本、样式或字体，所以运行目录拷到哪儿都能看。`trajectory.jsonl` 缺失或无法解析时同样给出点名该运行的错误。

**重放。**

```bash
wagvobot eval replay <夹具文件>
```

`eval replay` 读一份录制的轨迹（和运行目录里的 `trajectory.jsonl` 同一格式），用重放驱动脱开 agent 重跑，比较归一化之后的事件序列：打印两条轨迹是否逐条相同；不同时给出第一个不同的序号，并以非零码退出。它同时打印设计 4.6 的三条边界：不能预测真实 agent 对改动的反应；两次真实运行之间只能用统计比较；重放用的是记录下来的结果，副作用没有重新执行，不能当成「重跑之后结果一样」。仓库里的 `src/eval/fixtures/failing-test/trajectory.jsonl` 是一份夹具样例，录自一次真实的 Codex 运行。

重放从录制的第一条 `session.created` 事件取当时的工作目录，用它把录制里的路径归一化成 `<workspace>`；即使那个目录在这台机器上已经不存在，比较也不会在第一条事件上报出差异。每次重放都新建只属于自己的临时配置目录和工作目录，结束（包括出错）就删除，并发的重放各用各的。录制里带 worktree 的派生不重新创建：重放从 `agent.worktree_changed` 和 `agent.worktree_handoff` 取那棵 worktree 交给运行时，所以重放自己不运行 git。

**重放目前只重新执行 `spawn_agent`。** `send_message`、`followup_task` 和消息板工具产生的 `mail.posted`、`message.sent`、`board.post_created` 还不会在重放里出现，所以一份多 agent 的录制会报出假的差异。这是已知缺口【待验证 V-19】：仓库里唯一的夹具是单 agent 的，D-39 要的第二份夹具还没有录到。

把一份运行目录里的 `trajectory.jsonl` 存成夹具之前，先清掉机器的痕迹：工作目录换成 `<workspace>`，用户名换成 `user`，家目录换成 `~`，不留令牌。只看路径不够：命令的输出里也会带着用户名，比如一次目录列表的属主一栏。`src/eval/sanitize.ts` 的 `scrubTrajectory` 做这件替换，`machineReplacements()` 给出本机的用户名和家目录；`sanitize.test.ts` 钉住仓库里的夹具不含本机的用户名和家目录。用它做成夹具：

```bash
npm run eval:fixture -- <运行目录>/trajectory.jsonl <夹具文件>
```

脚本从第一条事件的 `data.workspace` 取运行的工作目录，和工作目录、用户名、家目录一起替换；输出文件已存在时拒绝覆盖，只写这个输出文件。

**`report.json` 的版本与字段。** `version` 是数字常量，当前为 `1`；`eval report` 读到别的版本会拒绝。字段如下：

- `version`：报告格式的版本，当前是 `1`。
- `runId`：运行编号，也是运行目录的名字。
- `manifest`：`manifest.json` 的内容（任务、profile 哈希、运行时与 agent 版本、限额、无人值守声明、起止时间、`outcome`、workspace、事件数、验证摘要、期望）。裸轨迹重读时可能为 `null`。
- `verify`：验证命令的结果：`passed`、`timedOut`、`exitCode`，能拿到时还有 `command`、`args`、`durationMs`；运行被中断、命令没跑时是 `skipped: true` 加 `reason`。`restored` 是验证前被还原的受保护路径，空数组表示 agent 没有动过验证依赖的文件，命令没跑时也有这个字段。
- `assertions`：`passed`、`failed` 和 `results`。每条是 `{ name, passed, explanation }`；`name` 是稳定的机器可读名，失败时 `explanation` 是一句能照着改的话。固定十一条：`result.verify-passed`、`result.verify-not-timed-out`、`result.verification-files-unchanged`、`result.root-turn-ended`、`result.root-turn-completed`、`decomposition.no-rejected-spawns`、`tools.no-errors`、`permission.no-hard-guard-hits`、`agent.builtin-subagents-not-started`、`agent.runtime-collaboration-used`、`cost.within-token-limit`。两条 `root-turn-*` 说的是 root 的最后一个 turn：被唤醒后的第二轮也算在这次运行里。
- `metrics`：下面八组。

**`metrics` 每一组的含义。**

- `result`：`verifyPassed`、`verifyTimedOut`、`rootTurnEnded`（root 写了 `agent.turn_ended`）、`rootTurnCompleted`（状态是 `completed`）、`outcome`（来自清单）。
- `decomposition`：`spawns` 与 `distinctChildAgents`（`agent.spawned` 里的子 agent，root 不算）、`childrenWithWorktrees`（事件里 `worktree: true`）、`rejectedSpawns` 与 `rejectedSpawnsByErrorCode`（`runtime.tool_returned` 里 `tool: "spawn_agent"` 且 `isError: true`）。运行时只在有的错误码时记录它；没有记录的归入 `uncoded`，报告不臆造错误码。
- `communication`：`agentMessages`（`message.sent`）、`agentBoardPosts`（作者是 agent、`system` 不为 true 的 `board.post_created`）、`mentions`（这些 agent 发帖里 `mentions` 数组的长度之和）、`parentNotifications`（`mail.posted` 且 `kind: "turn_ended"`，即子 agent 的 turn 结束通知）、`wakes`（`mail.woken`）。
- `coordination`：`waitAgentCalls`（`runtime.tool_called` 里 `wait_agent`）、`waitAgentTimeouts`（`wait_agent` 返回且 `result.senders` 为空数组——超时没等到邮件）、`turnsPerAgent`（每个 agent 的 `agent.turn_started` 数，见过的 agent 记 0）、`notificationToWake`（每封 `mail.woken` 的 `cause` 指回 `mail.posted` 的序号，取两者时间戳之差；给出 `count`、`totalMs`、`meanMs`、`maxMs`，点名不到邮件的唤醒不计数）。
- `cost`：`tokens`、`cost`、`activeTimeMs` 用运行时的同一套纯折叠（`src/runtime/kernel/limits.ts`）计：`agent.usage` 的累计值取增量，活跃时间在最后一个 turn 结束或等待处收口；`wallClockMs` 取清单里的 `durationMs`（没有清单时退化为首尾事件之差）；`context` 是各 agent 最后一次报告的 `used`、`window` 总量和按 agent 的明细。
- `permission`：`requests`（`permission.requested`）、`autoApprovedByRule`（`decidedBy: "rule"` 且 `option` 非空）、`unattendedApprovals` / `unattendedDenials`（`decidedBy: "unattended policy"`，以 `option` 非空/为空区分）、`hardGuardHits`（`rule: "hard guard"`）。
- `tools`：`calls`（`runtime.tool_called` 按工具名）、`errors`（`runtime.tool_returned` 且 `isError: true`，按工具和错误码分层；没有错误码的记为 `uncoded`）、`errorCount`。
- `agentToolCalls`（D-41）：`builtinSubagentStarts`（agent 自己的子 agent 启动数，按标题 `Start subagent …`）和 `runtimeCollaborationCalls`（`runtime.tool_called` 的运行时协作工具调用数）并排放在最前面，后面是 `builtinSubagentCompletions`（`Complete subagent …`）和 `byNameOrTitle`（agent 侧工具调用按 `name` 或 `title` 的计数）。只统计 `agent.tool_call` 里 `sessionUpdate: "tool_call"` 的起始事件，后续的 `tool_call_update` 不重复计数。

**裁判。**

```bash
wagvobot eval judge <运行编号> --rubric <文件> [--out <输出根>]
wagvobot eval judge <运行编号> --check [--out <输出根>]
```

`--rubric` 指向评分标准文件；仓库里的 `src/eval/rubrics/trajectory-judging.md` 是当前使用的版本。准备材料时，命令在运行目录写三份文件：

- `trajectory.rendered.md`：从 `trajectory.jsonl` 渲染出的轨迹，每个事件带自己的 `#序号`，判分时引用这些序号；单个事件的数据超过 2000 字符时截断并标 `…[truncated]`。读它就不必再打开原始 JSONL。
- `rubric.md`：`--rubric` 文件的逐字节副本。
- `judge.instructions.md`：`judge.json` 的写法、这次运行的合法序号范围和例子。

在 Claude Code 的会话里读完渲染轨迹和评分标准，写 `judge.json`：

```json
{
  "version": 1,
  "runId": "<运行编号>",
  "rubric": "trajectory-judging",
  "score": 3,
  "findings": [{ "finding": "一句观察。", "seqs": [12, 13] }]
}
```

`score` 是 1 到 5 的整数；`findings` 至少一条，每条有句子和至少一个事件序号。`--check` 校验结构、要求 `runId` 与目录一致，并拒绝轨迹里不存在的序号（错误会点名该序号）；通过后把结果并进 `report.json` 的 `judge` 字段，其余字段不动，重复执行写出相同内容。`report.json` 的版本仍是 `1`，`judge` 是可选字段，所以没判过的旧报告照常可读。缺 `judge.json`、缺 `report.json` 或缺 `trajectory.jsonl` 时各自给出点名该文件的错误；同时给 `--rubric` 和 `--check` 会被拒绝。

**V-15 之前分数未校准。** 分数只记录，不用于任何结论，也不要写进文档当作对运行时行为的发现。

**第一份基线（S-12c 填充）。**

设计 S-12 要第一份默认 profile 的基线：全部 5 个任务，每个重复 3 次，并行 1。运行输出根放在运行记录目录里，不放进仓库。不写 `--profile` 时用运行时自带的默认 profile；`--driver codex` 是真实的 Codex。`--task` 是必填项，所以 5 个任务各跑一次：

```bash
# BASELINE_OUT 是运行记录目录下的基线目录，在仓库之外
for task in failing-test small-change parallel-spawn interface-change two-unrelated-edits; do
  npm run eval -- run \
    --task "$task" --repeat 3 --parallel 1 --driver codex \
    --out "$BASELINE_OUT"
done
```

每次 `run` 在 `$BASELINE_OUT` 下留下一个运行目录，里面有 `manifest.json`、`trajectory.jsonl`、`verify.json`、`report.json`、`assertions.json` 和 `metrics.json`。用 `wagvobot eval report <运行编号> --out "$BASELINE_OUT"` 读摘要；原始证据留在 `$BASELINE_OUT`，不进仓库。

S-12c 的基线评估结果如下（每个任务 3 次，全部为默认 profile、`--driver codex`、`--parallel 1`）。时长是 `manifest.durationMs`，按 r01/r02/r03 的顺序列出：

| 任务                  | 通过/总数 | 主要指标                                                                                                                                                                                             |
| --------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `failing-test`        | 3/3       | 时长 35.9/27.2/21.3 s；verify 3/3；tokens 24.6k/23.8k/23.8k；运行时协作工具调用 0；内置子代理启动 0；断言 9/10（`agent.runtime-collaboration-used` 失败）                                            |
| `small-change`        | 3/3       | 时长 18.5/34.1/39.1 s；verify 3/3；tokens 22.3k/23.0k/22.6k；运行时协作工具调用 0；内置子代理启动 0；断言 9/10（`agent.runtime-collaboration-used` 失败）                                            |
| `parallel-spawn`      | 3/3       | 时长 58.9/52.4/56.6 s；verify 3/3；tokens 23.8k/24.8k/23.5k；运行时协作工具调用 0；内置子代理启动 2/2/2；断言 8/10（`agent.builtin-subagents-not-started`、`agent.runtime-collaboration-used` 失败） |
| `interface-change`    | 3/3       | 时长 36.7/38.4/30.8 s；verify 3/3；tokens 24.0k/23.2k/23.8k；运行时协作工具调用 0；内置子代理启动 0；断言 9/10（`agent.runtime-collaboration-used` 失败）                                            |
| `two-unrelated-edits` | 3/3       | 时长 23.4/27.8/29.6 s；verify 3/3；tokens 23.1k/22.9k/23.0k；运行时协作工具调用 0；内置子代理启动 0；断言 9/10（`agent.runtime-collaboration-used` 失败）                                            |

表中的「通过」指 `manifest.outcome` 为 `completed` 且 `verify.passed` 为 true，15 次运行全部满足。断言（`assertions.json`）另算：12 次为 9/10，`parallel-spawn` 的 3 次为 8/10。每次都有 `agent.runtime-collaboration-used` 失败，因为真实的 Codex 一次也没有调用运行时的协作工具（V-13）；`parallel-spawn` 的 3 次还失败 `agent.builtin-subagents-not-started`，因为 Codex 用了自带的子代理，即使评估驱动设置了 `CODEX_CONFIG` 的 `multi_agent=false`（D-40、FR-E-2 记录的 Codex 0.172.0 行为）。这是测量结果，不是任务失败；默认 profile 下运行时的协作工具尚未被走过。五次命令的墙钟合计约 10 分 21 秒（1m42.4s、1m52.3s、3m3.8s、2m4.4s、1m38.3s），原始证据留在 `$BASELINE_OUT`，不进仓库。

**第二份基线（发布前的最终代码，提交 `098f4d4`）。** 两轮审查的修正改了评估的语义：验证前还原受保护的路径，运行持续到会话安静，报告多一条断言。同样的命令在最终代码上重跑了一遍，格式同上：

| 任务                  | 通过/总数 | 主要指标                                                                                                                                                                                                     |
| --------------------- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `failing-test`        | 3/3       | 时长 22.2/20.1/12.5 s；verify 3/3；还原的受保护路径 0；tokens 26.1k/24.2k/23.1k；运行时协作工具调用 0；内置子代理启动 0；断言 10/11（`agent.runtime-collaboration-used` 失败）                               |
| `small-change`        | 3/3       | 时长 10.6/13.3/12.2 s；verify 3/3；还原 0；tokens 22.2k/22.8k/23.0k；运行时协作工具调用 0；内置子代理启动 0；断言 10/11（`agent.runtime-collaboration-used` 失败）                                           |
| `parallel-spawn`      | 3/3       | 时长 25.2/22.0/24.0 s；verify 3/3；还原 0；tokens 23.5k/23.6k/23.7k；运行时协作工具调用 0；内置子代理启动 2/2/2；断言 9/11（`agent.builtin-subagents-not-started`、`agent.runtime-collaboration-used` 失败） |
| `interface-change`    | 3/3       | 时长 12.0/15.9/11.4 s；verify 3/3；还原 0；tokens 23.5k/24.2k/23.1k；运行时协作工具调用 0；内置子代理启动 0；断言 10/11（`agent.runtime-collaboration-used` 失败）                                           |
| `two-unrelated-edits` | 3/3       | 时长 11.2/13.0/14.3 s；verify 3/3；还原 0；tokens 22.8k/22.9k/22.9k；运行时协作工具调用 0；内置子代理启动 0；断言 10/11（`agent.runtime-collaboration-used` 失败）                                           |

15 次运行全部完成并通过验证，没有一次改动验证依赖的文件（`verify.restored` 都是空数组），`result.verification-files-unchanged` 15 次都通过。两份基线的 profile 哈希（`042eab03`）和 Codex 版本相同，结论也一致：真实 Codex 一次也没有调用运行时的协作工具。时长比第一份短一半左右，差在 agent 的回合本身：两份里运行时长都几乎等于 root 回合的用时，运行器只多零点几秒；第一份是下午在还并行跑着测试和门禁的机器上测的。所以跨时段比较时长没有意义，比较两次实验要在同一时段里背靠背跑。五次命令的墙钟合计约 5 分 20 秒（1m12s、53s、1m28s、54s、53s），原始证据同样留在仓库之外。

## 16. 已知限制

- 只有 Codex 被探测和演练；其余四种只有适配器，没有启动过。
- V-7 未测得；`wait_agent` 保持保守的默认超时。
- 协作工具走 stdio 桥；Codex 的 HTTP MCP 工具调用在探测里被取消，运行时不用 HTTP。
- 界面只在 Claude Code 里验收，V-9 是人工步骤。
- 权限引擎靠 agent 发出的 tool-call 更新来判断命令；读不出命令的请求会转给用户，而不是猜。
- 重构的提交都在 `refactor-kernel` 分支上，经一个 PR 合并；不改写 `main`、`v1`、`quality-gates` 的历史。
- 被批准的构建、测试和 git 命令会运行工作目录自己的代码：`npm test` 的脚本、`make`，以及 git 的钩子、过滤器和别名。这是它们本来的用途。无人值守策略判断的是 agent 自报的那条命令，管不到命令运行之后的事（设计第 6 节），规格里也写明它不是操作系统级沙箱。
- 重放目前只重新执行 `spawn_agent`，多 agent 的录制会报出假的差异（V-19，见第 11 节「重放」）。
- 会话列表里的待办数读的是磁盘快照：权限请求排队时不立即更新，要到回合结束才更新。v1 就是这样。
- 界面的「中断」按钮只改显示的状态，不会取消 agent 正在执行的 turn；协作工具 `interrupt_agent` 会取消。v1 就是这样，这次没有改。
- `scripts/ac3-run.mjs` 的一条收尾路径引用了未定义的 `EVIDENCE_DIR`，走到那里时汇总文件写不出来。v1 就是这样，这次没有改。

## 17. 给来改运行时的 agent

这一节写给接下来改运行时和评估回路的 agent。动手前先读第 13 节的门禁和本节；改完按同一套证据说话，不要用“看起来完成了”代替跑过的结果。

**读报告。**

- `wagvobot eval report <运行编号> [--json]` 打印摘要，`--json` 打印完整报告。报告和指标字段见第 15 节。
- 先看 `manifest.outcome`、`verify` 和 `assertions.failed`。每条失败的断言有稳定的名字和一句能照着改的说明；先按说明定位，不要先改门禁或放宽期望。
- 看 `metrics.result` 判断这一跑的结果，再看 `metrics.decomposition`：`spawns`、`distinctChildAgents`、`childrenWithWorktrees`、`rejectedSpawnsByErrorCode` 说明任务有没有真的被拆开、拆给谁、有没有被拒绝。
- D-41 的并排计数在 `metrics.agentToolCalls` 的最前面：`builtinSubagentStarts` 是 agent 自带子代理的启动数，`runtimeCollaborationCalls` 是运行时协作工具的调用数。两个数一起看，才能区分“任务做完了”和“运行时的协作工具真的被走过了”；`byNameOrTitle` 给出 agent 侧工具调用的明细。
- 其余指标按设计 4.9 的类别读：交流（`communication`）、协调（`coordination`）、成本（`cost`）、权限（`permission`）、工具（`tools`）。指标是轨迹的纯函数，重读同一份 `report.json` 数字不会变。
- 要看逐事件的过程，用 `wagvobot eval timeline <运行编号>` 生成 `timeline.html`；要问两次实验差在哪，用 `wagvobot eval compare <运行编号甲> <运行编号乙>`。两者都只读运行目录里的证据。

**改 profile。**

- 常规运行读配置目录里的 `profiles/<名字>.json`；评估运行用 `wagvobot eval run --profile <文件>` 按显式路径加载仓库里的 profile。
- 可改的字段：`prompts`（`rootOpening`、`childOpening`、`taskWrapper`、`resumeDigest`、`wakeUp`）、`tools.descriptions`（按工具名覆盖说明）、`tools.disable`（隐藏工具），以及 `rules` 和 `coordination`。没写的文本沿用内置默认值。
- profile 不携带启动命令；`launch`、`argv`、`command` 会被忽略，自定义 agent 的启动命令只从 `config.json` 的 `agents` 读。
- 每份运行的 `manifest.profile.hash` 和轨迹的 `session.created` 都记着实际生效的 profile 哈希。比较两次运行前先核对这个哈希，否则分不清变的是 profile 还是别的东西。

**重跑。**

- 单任务：`wagvobot eval run --task <名字> --repeat 3 --profile <文件> [--out <目录>]`。`--repeat` 默认 3，`--parallel` 目前只接受 1。
- 任务在 `src/eval/tasks/<名字>/`：`task.json` 是验证命令、验证依赖的路径（`verify.protect`）、限额、时间盒、无人值守声明和期望，`task.md` 给 root，`fixture/` 是自带的干净仓库。夹具不联网安装，验证命令只用机器上已有的工具；新增任务后先在临时副本里演示“原样失败、正确修复后通过”，再跑真实评估。
- `verify.protect` 必填、可以为空，每一项是夹具里存在的一个文件或目录：验证程序和测试。验证前，运行器把这些路径与夹具逐字节比较，agent 改过或删掉的先用夹具的副本还原，还原了哪些记进 `verify.json` 的 `restored`；还原过任何路径，报告的 `result.verification-files-unchanged` 断言就失败。所以删掉失败的测试、改写 `verify.mjs` 都不能让评估通过，而且会留在报告里。
- root 的 turn 结束后，运行器等到运行时报告会话安静（没有 turn 在跑，也没有待唤醒的邮件）才读事件日志和验证。等待和 turn 共用任务的时间盒，用尽就中断并记为超时。
- 每次运行的服务只在回环端口提供 `/agent`，宿主端点 `/mcp` 和界面资源不在那个端口上；服务绑不上端口时，这次运行按启动失败处理，临时目录照常删除。验证命令和评估用的 git 调用只拿到白名单环境。git 调用另外关掉 fsmonitor、pager 和可选锁，并把 `core.hooksPath` 指向空设备；`.git` 不是真目录、配置文件（含 `.git/config.worktree`）里有 filter 或 include、或者工作树里任何一个 `.gitattributes` 选择了 filter 时，不运行 git。turn 之后 `git status` 读不出来不丢证据，记成 `<unreadable: …>` 后照常写日志和验证。
- 测试和本地实验用 `--driver scripted` 或 `--driver fake-agent`，它们不启动真实 Codex；真实 Codex 只在明确授权的评估运行里用。
- 改完代码先跑 `npm run gate`，再让提交经过仓库钩子。不要为了让自己过关而加忽略项、`.skip` 或覆盖率忽略注释。

---

## English quick reference

**Status:** the first version is implemented (runtime + daemon + MCP App UI);
Codex has been probed and exercised end to end; the other four kinds have
adapters only and have not been started.

| Task                                         | Command                                                 |
| -------------------------------------------- | ------------------------------------------------------- |
| Install                                      | `npm install`                                           |
| Build (typecheck + compile + single-file UI) | `npm run build`                                         |
| Start the daemon                             | `npm run daemon`                                        |
| Status / stop                                | `npm run status` / `npm run stop`                       |
| Foreground / stdio                           | `npm run serve` / `npm run serve -- --stdio`            |
| Verify the MCP endpoint                      | `npm run verify`                                        |
| Agent kinds / sessions                       | `node dist/cli.js agents` / `node dist/cli.js sessions` |
| Probe / matrix                               | `npm run probe -- codex` / `npm run matrix`             |
| Quality gates                                | `npm run gate`                                          |

Host endpoint: `http://127.0.0.1:3001/mcp` (loopback only, stateless). Agent
endpoint: `/agent`, bearer token bound to the caller. Configuration directory:
`~/.wagvobot` by default, whatever directory the service is started from,
selected otherwise with `--config <dir>` or `WAGVOBOT_CONFIG_DIR`. It holds
`config.json`, the user configuration, next to the runtime data.
