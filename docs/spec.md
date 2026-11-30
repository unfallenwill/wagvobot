# WagvoBot 第一版需求规格

> **状态**：草案，待评审。
> **日期**：2026-11-28。
> **修订**：10（2026-11-30）。修订 1 为初版；修订 2 加入指向重构设计
> `docs/refactor.md` 的说明和受影响条目的清单（1.1）；修订 3 按设计 S-2
> 补全 FR-L-2 的事件表和 NFR-8 的轨迹完整性规则；修订 4 按设计 S-4 加入
> 无人值守模式（FR-P-3、FR-P-8、FR-P-9）、`eval` 子命令（FR-X-2）、
> NFR-2 的边界说明，以及评估运行的 FR-E-1 到 FR-E-3 和 FR-E-7；修订 5 按
> 设计 S-5 写明状态是事件日志的折叠、快照是缓存的投影（FR-L-3）、恢复就是
> 折叠日志（FR-L-8、FR-L-9），以及邮件逐封记录、强杀之后未读仍在（FR-C-3）；
> 修订 6 按设计 S-8 加入实验 profile：配置目录里的 `profiles/`、profile 的
> 字段、开场说明和工具说明可由 profile 决定，以及 profile 不携带启动命令
> （FR-X-1、FR-G-6）；本修订按设计 D-40 写明评估运行默认关掉 agent 自带的
> 多代理功能，对 Codex 是 `multi_agent` 和 `multi_agent_v2`，并把这项设置
> 记进运行的清单（FR-E-2），日常运行不关；本修订按设计 S-9 补全邮件投递
> 和唤醒（FR-C-2、FR-T-7、FR-T-11、FR-T-13）：`wait_agent` 返回内容，空闲
> 的父 agent 被唤醒，唤醒的输入带原因和未送达的邮件；修订 9 按设计 S-11
> 加入 `eval judge` 子命令（FR-X-2）和裁判接口（FR-E-6）：运行目录写渲染
> 轨迹、评分标准和 `judge.json` 的写法，`--check` 校验引用的事件序号并把
> 结果并进 `report.json`；修订 10 按设计 S-12 与设定 A-40 把事件名一次定稿：
> 7 个事件改名，FR-L-2 的事件表随之更新，旧名到新名的映射见
> `docs/events.md`。
> **来源**：同日的需求访谈，共五轮、19 个问题；另有实现提交后的一条指示（D-20）。每条决定出自哪一问，见附录 A。

## English summary

WagvoBot v1 is a local agent-team runtime plus an MCP App UI, for one user,
rendered by any host that supports MCP Apps. A session is a tree of agents: a
root agent (Codex by default, chosen when the session starts) decomposes the
work and spawns children of the same kind, by default in one shared working
directory or, per spawn, in a git worktree. The runtime borrows three groups of
mechanisms from OpenAI's Codex: the agent tree with its lifecycle tools
(spawn, message, follow up, wait, list, close, interrupt), communication
(per-agent mailboxes and a message board), and resource limits (concurrency
slots, depth, time, optional token and cost budgets). Agents are reached over
the Agent Client Protocol, and the runtime hands each agent its collaboration
tools as an MCP server. Permission requests are approved by deterministic
runtime rules while they stay inside the workspace (read, write, build, test)
and go to the user otherwise. The daemon keeps running when the UI is closed,
and every session can be reopened and continued. v1 also includes the message
board, multiple sessions with history, usage and budget caps, and Markdown
export. Acceptance is the repository's quality gate, end-to-end tests against
a scripted agent, and one real run with Codex observed in Claude Code.

## 1. 这份文档怎么读

这份 spec 定义 WagvoBot **第一版**要做什么，不定义代码怎么写。

全文用三种标注区分三类内容，评审时请区别对待：

| 标注           | 含义                                    | 评审时怎么看                   |
| -------------- | --------------------------------------- | ------------------------------ |
| 【决定 D-n】   | 你在访谈里明确选的                      | 认为选错了才需要动             |
| 【设定 A-n】   | 你没有表态、由我定下的                  | **请逐条过一遍**，汇总在附录 B |
| 【待验证 V-n】 | 取决于外部 agent 的能力，目前没有验证过 | 看第 9 节的验证方法和退路      |

- 需求编号是 `FR-<领域>-<序号>`，验收编号是 `AC-n`。第 10 节的每条验收标准都注明它覆盖哪些需求。
- 没写进来的内容（模块怎么划分、JSON Schema 的完整字段）留给实现，但第 7
  节的工程约束必须遵守。
- 第 11 节是需要你拍板的问题。

### 1.1 运行时重构

运行时的下一次重构见 [refactor.md](refactor.md)。该文档定义重构后的结构、
分步计划和每一步的完成条件，是这项工作的依据；本规格仍然定义第一版要
做什么。下面这些条目会随重构调整，细节和落地步骤以该文档第 9 节为准，
这里只列条目，不重复它的内容。

| 规格条目                                 | 影响（摘要）                                                                                          | 哪一步                 |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------- | ---------------------- |
| NFR-6                                    | 四层变成七层                                                                                          | S-0 记下，加一层改一次 |
| FR-L-2                                   | 事件表加入 `mail.*`、`runtime.tool_*`、`message.sent`、`permission.requested`；事件名在 S-12 一次定稿 | S-2、S-12              |
| NFR-8                                    | 轨迹完整的四条规则                                                                                    | S-2                    |
| FR-L-3                                   | 快照变成缓存的投影，不再是活跃时间唯一的存放处                                                        | S-5                    |
| FR-L-8、FR-L-9、FR-C-3                   | 恢复就是折叠日志；邮件逐封记录，强杀之后也在                                                          | S-5                    |
| FR-P-3 到 FR-P-9                         | 多一种无人值守的模式；决定里写明是谁定的                                                              | S-4                    |
| FR-X-2、NFR-2                            | 命令行多 `eval` 子命令；写明无人值守提供什么、不提供什么                                              | S-4                    |
| FR-X-1、FR-G-6                           | 配置目录里多 `profiles/`；开场说明由 profile 决定                                                     | S-8                    |
| FR-T-3、FR-T-10、FR-T-11、FR-G-4         | 协调规则收进接口，行为不变                                                                            | S-9                    |
| AC-2                                     | 「用脚本化的假 agent」落实为场景台                                                                    | S-1                    |
| AC-3                                     | 真实的演练由评估运行器承担                                                                            | S-4、S-12              |
| FR-C-2、FR-T-7、FR-T-11、FR-T-13         | 邮件投递和唤醒（FR-K-10）：`wait_agent` 返回内容，空闲的父 agent 被唤醒                               | S-9                    |
| 新增 FR-K-1 到 FR-K-10、FR-E-1 到 FR-E-7 | 重构设计自己的需求                                                                                    | refactor.md            |

## 2. 背景与目标

### 2.1 背景

README 把 WagvoBot 定为「没有 Main Agent、没有固定角色」的 Agent Team，并写明方向已定、实现未定。仓库里现在只有一个脚手架：一个无状态的 MCP server、一个演示用的 MCP
App 界面，没有任何团队相关的代码。

第一版**保留一个 root agent**，由它拆解任务、派生子 agent、汇总结果【决定
D-6】。这是阶段性选择，README 的方向不变。理由是：要去掉 Main
Agent，先得有机制把协调工作从单个 agent 的脑子里搬出来。第一版就把这些机制做出来，并且全部放在运行时里，不放在任何 agent
里：

- agent 树与生命周期管理；
- agent 之间的通信（mailbox 和消息板）；
- 资源约束（并发、深度、时间、预算）；
- 权限规则。

这些机制借鉴 OpenAI Codex 管理多 agent 的做法【决定 D-2】，对照表在第 8 节。

### 2.2 第一版要达到的目标

1. **一个入口面对整个团队。** 你在 WagvoBot 的界面里说话，由团队里的 agent
   回答，默认是 root；不需要挑选跟哪个模型说话【决定 D-1、D-7】。
2. **换宿主不换体验。** 界面在任意支持 MCP Apps 的宿主里渲染，对话不依赖宿主自己的模型【决定
   D-4、D-7】。
3. **团队在后台跑。** 关掉界面，团队继续干活；重新打开能接上【决定 D-12】。
4. **看得见、管得住。** 你能看到每个 agent 在做什么，能直接指挥其中任何一个；权限由运行时按规则把关【决定
   D-11、D-14】。
5. **机制可复用。** 团队机制不依赖某一种 agent：成员是所有支持 ACP
   协议的 coding agent，每种一个适配器【决定 D-8】。

### 2.3 第一版不做的事

| 不做的事                    | 说明                                                                                |
| --------------------------- | ----------------------------------------------------------------------------------- |
| 去掉 root agent、无角色团队 | README 的长期方向；第一版的机制是为它铺路，但不在本 spec 范围内                     |
| codex 的「授权与委派纪律」  | 包括分派需要显式授权的档位、角色与权限削减、Guardian 审查、委派规则文本【决定 D-5】 |
| 混合团队                    | root 和子 agent 默认是同一种 agent【决定 D-9】；由 root 挑选子 agent 的种类也不做   |
| 非 ACP 的接入方式           | 各家自己的 SDK、app-server 协议                                                     |
| 远端执行者                  | 通过 MCP 或 HTTP 接入的远端 agent                                                   |
| 宿主模型驱动团队            | 宿主自己的模型在技术上能调用 WagvoBot 的工具，但第一版不为它设计，也不验收          |
| WagvoBot 自己调用模型       | 运行时没有自己的对话循环                                                            |
| 多用户、分发、安装向导      | 只给你自己在本机用【决定 D-4】                                                      |
| 重新打开已关闭的 agent      | codex 的 `resume_agent`                                                             |
| 消息板的访问控制            | codex 的频道级权限                                                                  |
| 界面之外的提醒              | 系统通知、邮件、IM 消息                                                             |

## 3. 术语

| 术语     | 含义                                                                                      |
| -------- | ----------------------------------------------------------------------------------------- |
| 守护进程 | 常驻后台的 `wagvobot` 进程，持有全部运行时状态，通过 HTTP 提供 MCP 端点                   |
| 运行时   | 守护进程里管理团队的那部分代码：会话、agent 树、mailbox、消息板、限额、权限规则、事件日志 |
| 宿主     | 渲染 MCP App 并连接 MCP server 的程序，例如 Claude Code                                   |
| 界面     | WagvoBot 的 MCP App，一个打包成单文件的 HTML 页面                                         |
| 会话     | 一次完整的团队协作：一棵 agent 树、一个消息板、一组限额、一份事件日志                     |
| ACP 会话 | ACP 协议里 agent 进程的那一层会话。一个 agent 进程对应一个 ACP 会话                       |
| agent    | 团队的一个成员，是一个通过 ACP 协议通信的独立进程                                         |
| root     | 树顶端的 agent，规范路径是 `/root`，直接面对你                                            |
| 子 agent | root 派生的 agent。子 agent 还能继续派生，受深度上限约束                                  |
| turn     | agent 处理一条输入的一次执行，从开始到给出最后一条消息                                    |
| 规范路径 | agent 在树里的唯一名字，例如 `/root/auth_module`                                          |
| mailbox  | 每个 agent 一个的消息队列                                                                 |
| 消息板   | 会话内的共享讨论区：频道里有线程，线程里是主贴和回复                                      |
| 预算     | 一个会话最多能消耗的时间、token 或费用                                                    |
| 权限请求 | agent 在执行命令或改文件之前发出的批准请求（ACP 协议）                                    |
| 待办     | 等你处理的事项：一个权限请求，或者 agent 的一个提问                                       |
| worktree | `git worktree` 创建的独立工作目录，带自己的分支                                           |
| 事件     | 运行时记录的一件事，按序号追加到会话的事件日志                                            |
| 游标     | 你已经读到的事件序号，用来接着读后面的事件                                                |

## 4. 使用场景

**4.1 新建会话。** 你打开界面，点「新建会话」，选 agent 的种类（默认
Codex），填工作目录。运行时检查这种 agent 装没装、登录没登录、能不能设成「先询问再执行」，然后启动
root。界面上出现一个只有 `/root` 的 agent 树。

**4.2 对话与派生。** 你发一句话。root 拆解任务，派生出几个子 agent，树上多出几个节点。你看着它们的状态从
`pending_init` 变成 `running`，点开一个能看到它在读什么、跑什么命令。子 agent
陆续完成，root 汇总后回答你。

**4.3 审批与提问。** 一个子 agent 要执行一条不在自动批准范围内的命令，比如删除文件。界面顶部出现一条待办，写着它想做什么。你批准或拒绝，它接着干。agent
向你提问时走同一条路。

**4.4 直接指挥。** 你在树上选中一个子 agent，直接给它发一句补充要求，或者中断它、关闭它。这些对话
root 都能看到，但不会被它打断。

**4.5 离开再回来。** 你关掉界面，甚至退出宿主。团队照常干活。你重新打开，会话列表里它还在运行，点进去，错过的事件按顺序补上，对话可以接着聊。

**4.6 用 worktree 隔离。** root 派生时给某个子 agent 指定了 worktree。那个子
agent 在自己的分支上改，不影响别人。它完成后，root
审查改动并合并回主目录。

**4.7 看消息板。** 你打开「消息板」标签，看 agent 们在频道和线程里讨论了什么，自己也可以发帖。

**4.8 超出预算。** 会话用完了你设的时间或费用上限。运行时停掉所有正在执行的
turn，界面出现横幅。你提高上限让它继续，或者结束会话。

**4.9 守护进程重启。** 机器重启，或者你重启了 `wagvobot`。再打开时，之前的会话都在，标记为「已中断」。你给
root 发一句话，它接上之前的上下文继续。

**4.10 导出。** 你点「导出」，得到一份 Markdown，里面有对话、agent 树、每个 agent
的用量和 worktree 的分支。

## 5. 总体架构

### 5.1 组成

```
宿主（任意支持 MCP Apps 的宿主，例如 Claude Code）
├─ 宿主自己的对话模型        第一版不依赖它
└─ WagvoBot 界面（单文件 HTML）
   └─ 通过宿主桥调用工具
        │ HTTP  /mcp（现有端点）
        ▼
wagvobot 守护进程（Node，常驻后台）
├─ 宿主端 MCP 工具           给界面用
├─ 运行时核心（常驻状态）
│  ├─ 会话管理
│  ├─ agent 树与 mailbox
│  ├─ 消息板
│  ├─ 限额与预算
│  ├─ 权限引擎
│  └─ 事件日志与持久化
├─ ACP 客户端层与 agent 适配器（codex、codebuddy、mcode、qoder、pi、自定义）
└─ agent 端 MCP 端点 /agent  协作工具，每个 agent 一枚令牌
        ▲ ACP（stdio 子进程）和 MCP（协作工具）
        root ── 子 agent ── 孙 agent …（同一工作目录，或各自的 worktree）
```

四部分：

1. **界面**：MCP App，仍然用 React、Tailwind、shadcn
   打包成单文件。只通过 MCP Apps 标准的宿主桥调用工具，不用任何宿主特有的接口。
2. **运行时核心**：守护进程里的常驻状态，也是团队全部机制的所在。
3. **ACP 客户端层与适配器**：把 agent 当子进程拉起来，用 ACP
   协议通信。每种 agent 一个适配器，对上是一层统一的内部接口。
4. **agent 端 MCP 端点**：运行时把协作工具（派生、发消息、等待、消息板）作为
   MCP server 提供给每个 agent。

### 5.2 与现有脚手架的关系

| 部分                                                    | 处理                                                                           |
| ------------------------------------------------------- | ------------------------------------------------------------------------------ |
| 守护进程与命令行（`daemon`、`status`、`stop`、`serve`） | 保留；新增 `agents`、`sessions` 两个子命令                                     |
| 回环监听、`/mcp` 端点                                   | 保留。仍是每个请求新建一个 MCP server 实例，不需要会话 ID                      |
| 常驻状态                                                | 新增。运行时状态放在进程内的共享对象里，每个请求新建的 MCP server 实例都读写它 |
| agent 端点 `/agent`                                     | 新增                                                                           |
| 演示工具 `wagvobot-demo` 与演示界面                     | 被入口工具 `wagvobot` 和新界面取代【设定 A-16】                                |
| 配置目录（原「状态目录」）                              | 从只放 pid 和日志，扩展为还放配置文件、会话记录、worktree、能力探测缓存        |
| 界面技术栈                                              | 保留                                                                           |
| 质量门禁                                                | 保留并扩展，见第 7 节                                                          |

现有的无状态模式不受影响：请求级 MCP server 实例照旧新建，但它们读写的是同一份常驻状态。

### 5.3 与 handoff 的关系

`handoff` 插件（`../skills/plugins/handoff`）**只是集成 agent 的技术参考**【决定
D-3】。它值得参照的地方：

- 用 ACP 官方 SDK 把 agent 当子进程拉起来、开会话、收发消息的写法；
- 开会话时先设「先询问再执行」的模式、再回读确认；
- 几种灾难性命令的硬守卫清单；
- 测试方法：用一个脚本化的假 agent 把整条链路测通，不依赖真实 agent。

不照搬的地方：handoff 的主从关系（Claude Code 当 lead、supervisor agent
盯着对方）。WagvoBot 里没有 supervisor agent，权限由运行时的规则处理。

handoff 的代码不进入本仓库，运行时也不依赖它。ACP 客户端层在本仓库用
TypeScript 重写。

### 5.4 与 codex 的关系

借鉴的是**机制**，不是文本【决定 D-2】。codex 是 Apache-2.0
许可，如果以后要引用它的提示词或代码原文，必须保留它的许可声明和 NOTICE。

本机参照的是 `../codex`（openai/codex 的本地克隆，提交
`ebd0765aaf`）的 `codex-rs`。逐项对照见第 8 节。

## 6. 功能需求

### 6.1 会话

**FR-S-1 创建会话。** 输入是 agent 的种类（默认 `codex`）【决定
D-9】、工作目录的绝对路径（必须存在）、可选的标题和限额。运行时依次做这些事，每一步都记一条事件：

1. 记下工作目录，以及它是不是 git 仓库、当前在哪个分支。
2. 启动 root 进程并完成协议握手。agent 没登录时，创建失败，会话进入
   `error`，错误码是 `needs_auth`。界面告诉你用该 agent 自己的命令登录，登录后可以重试。
3. 把 agent 设成「先询问再执行」的模式并回读确认（见 FR-P-1）。
4. 把协作工具接入这个 agent（见 6.10）。
5. 会话进入 `idle`，可以接收消息。

任何一步失败，会话进入 `error` 并写明原因，事件保留。你可以重试，也可以删除。

**FR-S-2 会话状态。** 每个会话有一个状态，另有一个待办的数量，两者独立：

| 状态       | 含义                                                  |
| ---------- | ----------------------------------------------------- |
| `starting` | 正在创建，root 还没就绪                               |
| `idle`     | 没有 turn 在执行，可以接收消息                        |
| `running`  | 至少一个 agent 正在执行 turn                          |
| `paused`   | 超出预算后被暂停，等你处理（FR-R-5）                  |
| `error`    | 创建失败，原因记在事件里，例如没登录时的 `needs_auth` |
| `ended`    | 已结束                                                |

待办的数量大于零时，界面在会话上显示角标。

**FR-S-3 会话列表与历史。** 列出全部会话，按最近活动排序。每一项显示标题、agent
种类、工作目录的名字、状态、待办的角标。打开旧会话可以接着聊【决定
D-13】。

**FR-S-4 多会话并行。** 每个会话有自己独立的团队和限额，多个会话可以同时运行【决定
D-13】。守护进程另有一个全局的 agent 进程数上限【设定 A-1】。

**FR-S-5 继续旧会话。** 给 root 发消息即可。root 进程不在了（比如守护进程重启之后），按
FR-L-8 处理。

**FR-S-6 结束会话。** 取消所有正在执行的 turn，关闭全部 agent，会话进入
`ended`。记录保留到你删除为止。运行时创建的 worktree
保留，并在界面上列出位置。

**FR-S-7 删除会话记录。** 只能删除已结束的会话。会话的事件日志一并删除。运行时创建的
worktree 里还有未提交的改动时，拒绝删除，除非你明确选了「连同改动一起丢弃」。

**FR-S-8 agent 注册表。** 内置五种，见 6.11。你可以在配置文件里加自定义的
agent【设定 A-8】。自定义 agent 的启动命令是一段会在你机器上执行的命令，所以只从用户级的配置文件读取，不从任何仓库里的文件读取。

**FR-S-9 能力探测。** 每种 agent 能做什么必须探测出来，不能假设。`wagvobot agents` 和新建会话的表单显示每种 agent
是否已安装、版本、第 9 节各项能力的探测结果。探测会真的启动 agent，其中几项还要让 agent 实际跑一小段任务，所以会消耗该
agent 自己账号的额度；`codex` 和 `pi` 的适配器第一次运行还需要联网下载。因此探测只由你手动触发，结果按
agent 的版本缓存。

### 6.2 Agent 树与生命周期

**FR-T-1 树与规范路径。** 一个会话一棵树。root 的路径是
`/root`。子 agent 的路径是「父路径加任务名」，例如
`/root/auth_module`。任务名只能用小写字母、数字和下划线。兄弟之间重名时，运行时自动加上
`_2`、`_3` 后缀，并把最终的规范路径返回给调用方。工具和界面里只用规范路径指代
agent。

**FR-T-2 agent 状态。**

| 状态           | 含义                            | 还能追加任务吗         |
| -------------- | ------------------------------- | ---------------------- |
| `pending_init` | 派生已受理，进程还在启动        | 否                     |
| `running`      | 正在执行一个 turn               | 排队，等这个 turn 结束 |
| `completed`    | turn 正常结束，附带最后一条消息 | 是                     |
| `interrupted`  | turn 被取消                     | 是                     |
| `errored`      | turn 以错误结束                 | 是                     |
| `crashed`      | 进程意外退出                    | 否，只能重新派生       |
| `shutdown`     | 已关闭                          | 否                     |

前五种是存活的，后两种是结束的。关闭的 agent
留在树上，置灰显示，它的消息留在历史里。

**FR-T-3 派生。** root 和所有没到深度上限的 agent 都可以派生子 agent。参数是任务名和任务说明，可选是否使用
worktree【决定 D-10】。子 agent 与父 agent 是同一种【决定 D-9】。运行时依次做：

1. 准入检查：并发槽位、存活 agent 数、深度、全局进程数（见 6.4）。
2. 需要的话创建 worktree（见 6.6）。
3. 启动进程，设「先询问」模式，接入协作工具。到了深度上限的 agent
   拿不到 `spawn_agent`、`close_agent` 和 `interrupt_agent`，因为它不可能有后代。
4. 把任务说明作为第一条输入发给它。
5. 返回它的规范路径和状态。

**FR-T-4 派生失败。** 每种失败返回一个固定的错误码，并记一条事件：
`capacity_exceeded`（并发已满或全局已满）、`agent_limit_reached`（存活数已满）、`depth_exceeded`、`unknown_agent_kind`、`worktree_unavailable`、`needs_auth`、`start_failed`。

**FR-T-5 发消息（`send_message`）。** 给另一个 agent 发一条消息，不触发它开始干活。

**FR-T-6 追加任务（`followup_task`）。** 给另一个 agent 追加一项任务。对方空闲就立即开始；对方正在执行，就在它当前的
turn 里尽快送达。

**FR-T-7 等待（`wait_agent`）。** 阻塞到自己的 mailbox 有更新为止，返回「谁有更新」的摘要和每封邮件的内容：
发件人、种类、内容。超时范围是 10 秒到 1 小时，默认 30 秒。

**FR-T-8 列出 agent（`list_agents`）。** 返回树里所有 agent 的规范路径、状态、深度、是否在
worktree 里。

**FR-T-9 关闭（`close_agent`）。** 只能关闭自己的后代，连带它的后代一起关闭。已经完成的
agent 在关闭之前一直占着存活名额。

**FR-T-10 中断（`interrupt_agent`）。** 只能中断自己的后代。取消它当前的 turn，agent
保持可用。

**FR-T-11 完成通知。** 一个 agent 的 turn 结束（完成、出错、被中断、崩溃）时，运行时通知它的父
agent。父 agent 正在执行，就在下一个消息边界送达；父 agent
空闲，就唤醒它开始一个新的 turn【设定 A-3】。这样 root
不会因为自己先说完话而错过子 agent 的结果。通知带子 agent 的路径、结束状态、worktree 的交接（有的话），
以及 turn 正常结束时的最后一条消息；超过 8 KiB 的按 FR-L-4 截断并标明。父 agent 被唤醒时，这一
turn 的输入里带着唤醒的原因和它尚未送达的全部邮件。

**FR-T-12 你直接指挥子 agent。** 你可以在界面上选中任何一个 agent，跟它单独对话、追加任务、中断、关闭【决定
D-14】。你和子 agent 的每一句直接对话，都会抄送一份到 root 的 mailbox，但不唤醒
root【决定 D-18，设定 A-4】。

**FR-T-13 你给正在执行的 agent 发消息。** 消息排进它的 mailbox，在它当前 turn
的下一个消息边界送达。界面提示「将在当前步骤之后送达」【设定 A-21】。这条消息和别的排队邮件在
agent 下一次 turn 开始时随输入送达；若当前 turn 结束后有唤醒邮件，绑定唤醒的那次输入会带上它。

**FR-T-14 turn 超时。** 一个 turn 的时长超过 `agent_turn_timeout`
时，运行时中断它，状态记为 `interrupted`，原因记为超时，并通知父 agent。

**FR-T-15 崩溃。** agent 进程意外退出时，状态记为 `crashed`，记事件、通知父
agent、在界面上提示。运行时不自动重启它，是否重新派生由 root
决定【设定 A-14】。

**FR-T-16 ACP 原生的子 agent。** agent 自己内部的子任务（ACP 的 `subagent_update`）只在活动流里展示，不纳入树的管理【设定
A-19】。

### 6.3 通信：mailbox 与消息板

#### mailbox

**FR-C-1 每个 agent 一个 mailbox。** 先进先出。里面有三类东西：任务（派生时的任务说明、追加的任务）、消息（`send_message`）和通知（子
agent 的 turn 结束、你和子 agent 直接对话的抄送、消息板的通知、运行时的提醒）。

**FR-C-2 两种投递方式。** 一种是只入队，不唤醒空闲的 agent；另一种是对方空闲就唤醒它开始新的
turn。各种邮件用哪种，规定如下：

| 邮件                        | 对方正在执行   | 对方空闲            |
| --------------------------- | -------------- | ------------------- |
| 任务                        | 下一个消息边界 | 唤醒                |
| `send_message` 的消息       | 下一个消息边界 | 不唤醒，等下次 turn |
| 子 agent 的 turn 结束通知   | 下一个消息边界 | 唤醒【设定 A-3】    |
| 你与子 agent 直接对话的抄送 | 下一个消息边界 | 不唤醒【设定 A-4】  |
| 消息板的通知                | 下一个消息边界 | 不唤醒              |
| 运行时的提醒                | 下一个消息边界 | 不唤醒              |

邮件的内容随输入送到 agent 手里。被唤醒的 turn，输入以 profile 的 `prompts.wakeUp` 开头，带唤醒的
原因和尚未送达的全部邮件（发件人、种类、内容）；不唤醒的邮件在收件人下一次 turn 开始时随输入送达。
`followup_task` 发给空闲 agent 的任务仍是任务本身。唤醒是一个 turn，要占并发槽位，没有空位就等到
有空位；已关闭、已崩溃的 agent 不唤醒；会话暂停或结束时不唤醒；这些情况下邮件都留着。每次唤醒
记 `mail.woken`（带原因），每次送达记 `mail.delivered`。

**FR-C-3 持久化。** 邮件逐封记进事件日志：入队时记 `mail.posted`，被取走时记 `mail.delivered`。没读的邮件因此是日志里已入队、未取走的部分。守护进程重启后，未读的邮件按日志折叠出来，补投给新启动的 agent；进程被 SIGKILL 强杀、来不及做任何正常停止的记录时也一样。

#### 消息板

消息板是会话内的共享讨论区，agent 之间、agent 与你之间都可以在里面发帖【决定
D-13】。

**FR-B-1 结构。** 频道里有线程，线程由一条主贴和若干回复组成。每条帖子有编号、所在频道、所属线程、作者（agent
的规范路径，或者 `user`）、时间和正文。

**FR-B-2 范围与权限。** 每个会话一个消息板。会话里的全部 agent 和你都能读、能写【设定
A-5】。第一版不做访问控制。

**FR-B-3 默认频道。** 会话创建时自带两个频道【设定 A-5】：`general`
用于讨论；`runtime` 由运行时写入，记录派生、关闭、崩溃、预算和自动批准的摘要。

**FR-B-4 订阅。** 可以订阅一个频道（有新线程时收到通知）或一个线程（有新回复时收到通知）。发帖后自动订阅所在的线程。发帖时可以点名若干
agent，让它们收到一次性的通知。

**FR-B-5 读取。** 可以列频道、列线程、读线程、读单条帖子、搜索。列表按游标分页，默认每页
20 条，只返回预览；全文用读单条帖子的工具取【设定 A-22】。

**FR-B-6 界面。** 你可以在界面上看频道和线程、发帖、回复，作者显示为 `user`。

**FR-B-7 持久化。** 频道和帖子都记进事件日志。

### 6.4 资源与约束

| 限额项            | 默认值【设定 A-1】         | 超出时        |
| ----------------- | -------------------------- | ------------- |
| 并发槽位          | 4，含 root                 | 派生被拒绝    |
| 存活 agent 数     | 6，含已完成但没关闭的      | 派生被拒绝    |
| 树深              | 1，不含 root               | 派生被拒绝    |
| 单个 turn 的时长  | 30 分钟                    | 中断这个 turn |
| 会话的活跃时间    | 180 分钟                   | 会话暂停      |
| token 与费用      | 不限，可以自己设           | 会话暂停      |
| `wait_agent` 超时 | 10 秒到 1 小时，默认 30 秒 | 超时返回      |
| 全局 agent 进程数 | 16，整个守护进程           | 派生被拒绝    |

前六项可以按会话调整，调整入口是 `session_set_limits`；全局进程数在配置文件里设。

**FR-R-1 准入。** 每次派生之前检查全部限额。不满足就立即拒绝并返回错误码，不排队【设定
A-2】。

**FR-R-2 执行许可。** 并发槽位在一个 turn 的整个执行期间被这个 agent 占着，turn
结束就释放。一个 agent 同一时刻只执行一个 turn。

**FR-R-3 用量记账。** agent 上报用量时，运行时记下它用了多少 token、上下文多大、花了多少费用，按
agent 和按会话分别累计。agent 没上报时，界面显示「未上报」。各 agent
是否上报见【待验证 V-4】。

**FR-R-4 活跃时间。** 只要会话里有 agent 正在执行 turn，活跃时间就在累计；全部空闲时不累计。agent
在等你处理待办的时间不计入【设定 A-15】。

**FR-R-5 超限暂停。** 活跃时间、token 或费用任何一项达到上限，会话进入 `paused`【决定
D-13】：取消所有正在执行的 turn；拒绝新的消息、追加任务和派生，返回
`budget_exhausted`；在 `runtime` 频道发一条说明。界面出现横幅，提供两个操作：提高上限（会话回到
`idle`，agent 都还在），或结束会话。

**FR-R-6 空闲卸载。** 空闲超过设定时长的 agent，它的进程可以被关掉，状态和没读的邮件保留，下次有任务时再恢复【设定
A-12】。默认关闭，而且只对【待验证 V-5】通过的种类开放。

### 6.5 权限与提问

权限的总原则是：工作目录内的读写、构建、测试由运行时自动批准，其余一律问你【决定
D-11】。规则由运行时执行，不经过任何 agent 的判断。

**FR-P-1 先询问模式。** 每次启动 agent（root 和子 agent 都一样），适配器都要把它设成「先询问再执行」的模式，并回读确认。各
agent 这个设置叫什么名字不一样，写在各自的适配器里，见 6.11。

**FR-P-2 不受管控的标记。** 下面三种情况下，这个 agent 被标记为「不受管控」，会话上一直显示警告：

- 先询问模式没有设置成功；
- 这种 agent 的适配器根本不转发权限请求【待验证 V-3】；
- 适配器不知道该怎么设置。

要创建以不受管控的 agent 为 root 的会话，你必须先在新建表单里明确勾选确认【设定
A-10】。子 agent 继承 root 的这个标记。

**FR-P-3 分流。** 每个权限请求到了运行时，按规则得到两种结果之一：自动批准，或者转给你。自动批准时，运行时替你选择该
agent 提供的「允许一次」选项。评估运行不经过你：它在无人值守模式下由运行时按 6.5 末尾的边界决定，每个决定写进轨迹并注明是谁决定的。

**FR-P-4 规则。** 规则是白名单式的：认不准的一律问你【设定
A-9】。默认规则如下：

| 类别         | 默认处理                          | 例子                                                                                          |
| ------------ | --------------------------------- | --------------------------------------------------------------------------------------------- |
| 读文件       | 批准；凭据和密钥的常见位置除外    | `cat`、`grep`、`rg`、`ls`、不带 `-delete` 和 `-exec` 的 `find`                                |
| 写文件       | 目标在该 agent 的工作范围内就批准 | 新建、修改、覆盖保存                                                                          |
| 删除         | 一律问你                          | 删文件；`git clean`、`git reset --hard`、`git checkout -- <路径>`、`git restore`              |
| 构建与测试   | 在白名单里的命令批准              | `npm test`、`npm run build`、`npm run lint`、`tsc`、`vitest`、`cargo test`、`go test`、`make` |
| 本地 git     | 不丢改动、不联网的操作批准        | `git status`、`git diff`、`git add`、`git commit`、`git merge`                                |
| 安装依赖     | 问你                              | `npm install <包>`、`npx <工具>`                                                              |
| 联网与发布   | 问你                              | `git push`、`npm publish`、部署命令                                                           |
| 工作范围之外 | 问你                              | 改工作目录之外的文件                                                                          |
| 凭据         | 问你                              | 读密钥、设置令牌                                                                              |

补充五条规定：

- **工作范围。** 共享目录的 agent 是会话的工作目录；在 worktree 里的 agent 是它的
  worktree。路径先解析符号链接再判断，防止经链接跳到范围之外。
- **组合命令。** 含 `&&`、`;`、`|` 的命令拆开逐段判断，每一段都要被批准才行。含命令替换（`$(...)`、反引号）的一律问你。输出重定向只允许写到工作范围内的文件。
- **合并。** `git merge` 本身被自动批准，但合并不是整体放行：合并过程中的每一条命令单独按规则判断。解决冲突时用到的 `git checkout -- <路径>`、`git reset --hard` 一类会丢改动的命令，仍然问你。
- **用户规则。** 你可以在配置文件里加放行、强制询问、拒绝三类规则。优先级是拒绝、强制询问、放行、默认规则。
- **硬守卫。** 有一小份清单，清单上的命令一定问你，你的放行规则也不能让它们通过。清单取自
  handoff：`sudo`、格式化磁盘、删除根目录或家目录、关机。

本地 `git commit` 被自动批准，`git push` 要问你，这是【设定
A-9】的一部分。

**FR-P-5 待办。** 转给你的请求排进会话的待办队列。每一条包含：编号、来自哪个
agent、种类（权限请求或提问）、标题、说明、agent
附带的上下文、可选项（权限请求）或要填的字段（提问）、时间。agent
在等你回答期间，它的 turn 是阻塞的。

**FR-P-6 回答。** 对权限请求，界面只提供「允许一次」和「拒绝」两个选择【设定
A-11】。对提问，你填写各字段后提交。适配器认不出「允许一次」和「拒绝」对应哪两个选项时，界面上原样列出 agent 给出的全部选项。每个回答都记一条事件：请求内容、命中的规则、你的选择。

**FR-P-7 提问。** 任何 agent 的提问都直接给你。root 不替别的 agent 回答，别的 agent
也不替 root 回答。

**FR-P-8 审计。** 每个权限请求的处理结果都记进事件日志，无论是自动批准还是你回答的。每次处理都写明决定者：命中的规则、协作工具、你、无人值守策略或运行时；自动批准的要写明命中了哪条规则。

**FR-P-9 等待。** 待处理的请求没有超时，一直等到你回答。等待期间不计入活跃时间【设定
A-15】。无人值守的评估运行没有可等的人：未自动批准的请求与提问由无人值守策略当场拒绝，不等超时。

**无人值守模式（重构 S-4）。** 评估运行没有人在场，运行时按下面的边界处理转来的请求：

- 工作目录内的读、写、删，构建、测试和不联网的本地 git，以及运行时自己的协作工具，自动批准，而且只批准「允许一次」；路径先解析符号链接再判断。
- 工作目录之外的任何读写、联网与发布、认不准的请求、硬守卫清单上的命令，一律拒绝，并记进轨迹；提问一律拒绝。
- 每个决定进轨迹，`decidedBy` 是 `unattended policy`；被拒绝的请求同时记下它命中的规则或原因。
- 评估运行只把白名单里的环境变量传给 agent（暂定 `PATH`、`HOME`、`TMPDIR`、`LANG`、`LC_*` 等），不继承终端里的令牌；Codex 登录凭据怎么传仍见 V-11。
- 它不是操作系统级沙箱。agent 进程以你的用户身份运行，判断依据是它自报的命令和路径，解析一段命令文本不等于拦住它。因此评估运行的夹具不带远端、不依赖联网安装。

### 6.6 工作目录与 worktree

**FR-W-1 默认共享。** 所有 agent 的工作目录都是会话的工作目录，一个 agent
的改动其它 agent 立刻能看到【决定 D-10】。

**FR-W-2 派生时指定 worktree。** 派生的参数里可以指定用 worktree【决定
D-10】。会话的工作目录不是 git 仓库时，派生失败，错误码是
`worktree_unavailable`。运行时从主目录当前的提交创建一个新分支和一个
worktree，这个 agent 的工作目录和可写范围都变成这个
worktree【设定 A-20】。

**FR-W-3 完成时的交接。** 在 worktree 里的 agent 的 turn 正常结束时，运行时记下它相对起点改了哪些文件，写一条事件，通知父
agent，并在 `runtime` 频道发一条。

**FR-W-4 合并。** 改动由 root 审查并合并回主目录【决定 D-17】。root
用它自己的工具执行合并，运行时不替它合并。root
执行合并命令时，同样受 6.5 的权限规则约束。

**FR-W-5 清理。** 关闭一个在 worktree 里的 agent 时，worktree
里没有未提交的改动就删掉 worktree，分支保留；还有改动就都保留，并告诉你。界面上可以对它选「保留」或「丢弃」，丢弃需要你再确认一次。

**FR-W-6 结束会话时。** 结束会话不删除 worktree，界面上列出它们的位置和分支。

### 6.7 持久化与生命周期

**FR-L-1 常驻状态。** 守护进程在内存里持有全部会话的运行时状态。`/mcp`
端点上每个请求新建的 MCP server 实例读写的是这同一份状态。

**FR-L-2 事件日志。** 每个会话有一份只能追加的事件日志。每条事件有一个在会话内递增的序号、时间、类型、相关的
agent 和内容。一个会话的事件只有一个写入者。流式的消息片段合并成批写入，完整的最终消息才是权威记录【设定
A-6】。事件的类型按前缀分组：

| 前缀           | 例子                                                                                                                                                                                                                       | 记录什么                                                  |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `session.*`    | `session.created`、`session.state_changed`、`session.paused`                                                                                                                                                               | 会话的创建、状态变化、暂停                                |
| `agent.*`      | `agent.spawned`、`agent.status_changed`、`agent.turn_started`、`agent.turn_ended`、`agent.prompt.opening`、`agent.prompt.sent`、`agent.prompt.returned`、`agent.exited`、`agent.message`、`agent.tool_call`、`agent.usage` | agent 的生命周期和活动，以及进出 agent 的每一段输入和输出 |
| `message.*`    | `message.user`、`message.sent`                                                                                                                                                                                             | 你发的消息、agent 之间发的消息                            |
| `mail.*`       | `mail.posted`、`mail.delivered`、`mail.woken`                                                                                                                                                                              | 邮件入队、被取走、以及空闲 agent 因邮件开始 turn          |
| `runtime.*`    | `runtime.tool_called`、`runtime.tool_returned`、`runtime.effect_failed`                                                                                                                                                    | 运行时协作工具的调用和返回，以及副作用失败                |
| `permission.*` | `permission.requested`、`permission.decided`                                                                                                                                                                               | 每个权限请求和它的处理结果                                |
| `board.*`      | `board.channel_created`、`board.post_created`、`board.subscribed`、`board.unsubscribed`                                                                                                                                    | 消息板的内容和订阅的变化                                  |
| `daemon.*`     | `daemon.started`、`daemon.stopped`                                                                                                                                                                                         | 守护进程的启停                                            |

`permission.decided` 和 `question.decided` 带一个 `decidedBy` 字段，取值是规则、协作工具、你、无人值守策略、运行时之一。反应性的事件带 `cause`，就是引起它的那个事件的序号【设定 A-39】。

**FR-L-3 元数据快照。** 会话的状态是事件日志的折叠（设计 FR-K-2）：树、消息板、用量与活跃时间、邮箱、待办和元数据都由逐个事件应用得到，运行中的路径和重启后的恢复用同一个折叠。元数据快照是这份状态的一份缓存投影，状态一变就原子地重写，列会话时读它而不重放事件日志；它不再是活跃时间或用量唯一的存放处。

**FR-L-4 按游标读取。** `events_wait` 从指定的序号之后开始返回事件，没有新事件就等待，默认最多等 25 秒【设定
A-23】。每次最多返回 200 条；列表里的长文本截断到 8 KiB 并标明已截断，全文用
`event_get` 取。

**FR-L-5 界面关闭。** 界面关闭或宿主退出，对团队没有任何影响【决定 D-12】。

**FR-L-6 界面重连。** 界面打开时先取一份会话快照，再从上次读到的序号开始补读事件。

**FR-L-7 守护进程正常停止。** `wagvobot stop`
时，运行时先礼貌地让 agent 退出，等一段时间，再依次用 SIGTERM 和 SIGKILL 结束整个进程组。所有会话进入
`idle`，存活的 agent 标记为因守护进程停止而中断。

**FR-L-8 守护进程重启之后。** 守护进程启动时读入所有会话的元数据，打开每个会话的事件日志并折叠成它的状态，把上一次运行留下的待办显式作废并记进日志，清掉上次遗留的 agent 进程，把会话显示为「已中断」。你再给 root 发消息时，运行时【设定
A-13】：

- 这种 agent 支持恢复 ACP 会话【待验证 V-5】时，恢复 root 原来的 ACP 会话；
- 不支持时，启动一个新的 root 进程，把最近的对话、树的状况和消息板的要点作为开场材料交给它。

界面上标明用的是哪一种方式。其它被中断的 agent 不会自动重新启动。

**FR-L-9 崩溃恢复。** 守护进程意外退出（断电、被杀）后，下一次启动按 FR-L-8
处理：恢复就是打开日志、折叠、清理遗留的进程。事件日志是追加写的，之前的事件不受影响；末尾写坏的那一行丢弃。邮件逐封记录，所以强杀之后未读的邮件仍在（FR-C-3）。

**FR-L-10 配置目录。** 配置文件、会话记录、worktree、能力探测缓存和现有的 pid、日志文件都放在同一个配置目录下，原称「状态目录」。配置目录用 `--config <目录>` 或
`WAGVOBOT_CONFIG_DIR` 指定；换一个目录等于同时换一套配置和一套数据。默认值是用户目录下的
`~/.wagvobot`，与服务从哪里启动无关【决定
D-20】，因为会话记录是需要长期保留的数据，不应该跟着某一份仓库克隆走。

**FR-L-11 文件权限。** 配置目录下的目录权限是 `0700`，文件权限是 `0600`。

### 6.8 界面

**FR-U-1 入口。** 界面挂在一个名为 `wagvobot` 的 App 工具上，可选传入一个会话编号来直接打开那个会话。它取代现在的
`wagvobot-demo`【设定 A-16】。不支持界面的宿主调用它时，得到一段文字，列出会话和各自的状态。

**FR-U-2 布局。** 三栏：左边是会话列表和「新建会话」；中间是待办（有则置顶）、与你选中的
agent 的对话、输入框；右边是 agent 树，树下面是四个标签页：活动流、消息板、预算、设置。宽度不够时收成单栏，用顶部标签切换。

**FR-U-3 新建会话。** 表单里选 agent 种类、填工作目录、可填标题和限额。root
不受管控时，表单里出现必须勾选的确认项。提交后显示创建进度。没登录时提示用该
agent 自己的命令登录，并提供重试。

**FR-U-4 对话。** 显示你选中的 agent 的消息，边生成边显示，并标明是哪个 agent 说的。你发的消息和系统的提示也在其中。默认选中的是
root。

**FR-U-5 agent 树。** 按深度缩进。每个节点显示任务名、状态、是否在 worktree 里、有没有待办。点击选中。已关闭的置灰。

**FR-U-6 活动流。** 显示所选 agent 的消息、工具调用（名称和简略参数）、命令输出（截断显示，可展开）、计划和用量。自动滚到最新，可以按类型筛选。

**FR-U-7 指挥。** 选中一个 agent 后，可以给它发消息、追加任务、中断、关闭。关闭一个正在执行的
agent 之前要再确认一次。

**FR-U-8 待办。** 界面顶部列出所有等你处理的权限请求和提问，显示标题、说明、agent
附带的上下文，以及为什么没有自动批准。权限请求只有「允许一次」和「拒绝」。

**FR-U-9 消息板。** 列出频道和线程，可以读线程、发帖、回复。

**FR-U-10 预算。** 列表显示每个 agent 的 token、上下文大小、费用，以及会话的合计、已用的活跃时间和各项上限。会话暂停时出现横幅，提供「提高上限」和「结束会话」。

**FR-U-11 导出。** 「导出」按钮生成一份 Markdown【决定
D-13】，内容包括：会话信息、你和 root 的完整对话、你和其它 agent 的直接对话、agent
树、每个 agent 的状态和用量、worktree 的位置和分支、没处理的待办。宿主支持下载时直接下载；不支持时显示在一个可复制的面板里。只通过界面下载，不在磁盘上另存【设定
A-18】。

**FR-U-12 警告。** 会话里有不受管控的 agent 时，界面上一直显示警告。

**FR-U-13 拉取。** 界面用 `events_wait`
拉事件。出错时逐步拉长重试间隔；页面不可见时暂停拉取。

**FR-U-14 语言。** 界面提供中文和英文两套文案，按宿主报告的语言选择，宿主没报告时用英文【决定
D-19】。agent 输出的内容原样显示。

**FR-U-15 显示模式。** 宿主支持时，可以一键展开成全屏。默认内嵌显示【设定
A-17】。不支持时没有这个按钮。

**FR-U-16 主题。** 跟随宿主的主题，沿用现有的做法。

**FR-U-17 文本兜底。** 每个宿主端工具的结果里都有一段人能读的文字，不依赖界面也能用。

**FR-U-18 可访问性。** 全部操作可以用键盘完成；控件都有文字标签；颜色只用宿主的主题变量。

**FR-U-19 设置页。** 显示会话的基本信息（agent 种类、工作目录、不受管控的警告）、各项限额及其调整、导出按钮和「结束会话」。

### 6.9 宿主端工具

**FR-H-1 工具集。** 宿主端 MCP server 提供下面这些工具，界面只用它们【设定
A-24】。每个工具的结果都带结构化内容和文字兜底。

| 工具                                | 用途                                 | 主要输入                                         |
| ----------------------------------- | ------------------------------------ | ------------------------------------------------ |
| `wagvobot`                          | 界面入口（App 工具）                 | `session_id`，可选                               |
| `host_status`                       | 守护进程的版本、全局限额、agent 种类 | 无                                               |
| `session_create`                    | 新建会话                             | `agent_kind`、`workspace`、`title`、`limits`     |
| `session_list`                      | 会话列表                             | 无                                               |
| `session_get`                       | 会话快照                             | `session_id`                                     |
| `session_send`                      | 给一个 agent 发消息，默认 root       | `session_id`、`target`、`text`                   |
| `session_resume`                    | 暂停或中断之后继续                   | `session_id`                                     |
| `session_stop`                      | 结束会话                             | `session_id`                                     |
| `session_delete`                    | 删除会话记录                         | `session_id`、`force`                            |
| `session_set_limits`                | 调整预算和限额                       | `session_id`、`limits`                           |
| `session_export`                    | 生成 Markdown 导出                   | `session_id`                                     |
| `agent_action`                      | `interrupt` 或 `close`               | `session_id`、`path`、`action`                   |
| `agent_worktree`                    | `keep` 或 `discard`                  | `session_id`、`path`、`action`                   |
| `events_wait`                       | 按游标拉取事件，没有就等待           | `session_id`、`after`、`timeout_ms`、`limit`     |
| `event_get`                         | 读一条完整的事件                     | `session_id`、`seq`                              |
| `decision_list`、`decision_respond` | 列出和回答待办                       | `session_id`、`request_id`、`option` 或 `answer` |
| `board_read`                        | 读频道、线程、帖子，或搜索           | `session_id`，加范围参数                         |
| `board_post`                        | 以你的身份发帖或回复                 | `session_id`、`text`、`channel` 或 `thread_id`   |
| `agents_list`                       | agent 种类和能力矩阵                 | `probe`，可选                                    |

### 6.10 agent 端协作工具

**FR-G-1 提供方式。** 运行时在 `/agent` 上提供一个 MCP
server，开会话时交给 agent 连接【待验证 V-1】。agent 只支持 stdio 方式的 MCP server 时，交给它一个
`wagvobot agent-bridge` 命令，这个命令把 stdio 转接到 `/agent`。

**FR-G-2 身份。** 每个 agent 进程启动时拿到一枚随机令牌，运行时记下令牌对应的会话和规范路径。`/agent`
端点只接受带有效令牌的请求，调用者身份只从令牌得出，工具参数不能改变它。令牌通过 HTTP 头或环境变量交给 agent，不出现在命令行参数里。令牌只存在内存里，不写进日志和事件，agent
关闭后作废。

**FR-G-3 工具集。**

| 工具                                                                | 用途                               | 输入                               |
| ------------------------------------------------------------------- | ---------------------------------- | ---------------------------------- |
| `spawn_agent`                                                       | 派生子 agent                       | `task_name`、`message`、`worktree` |
| `send_message`                                                      | 发消息，不触发 turn                | `target`、`message`                |
| `followup_task`                                                     | 追加任务，空闲则触发 turn          | `target`、`message`                |
| `wait_agent`                                                        | 等自己的 mailbox 有更新            | `timeout_ms`                       |
| `list_agents`                                                       | 列出树里的 agent                   | 无                                 |
| `close_agent`                                                       | 关闭自己的后代                     | `target`                           |
| `interrupt_agent`                                                   | 中断自己的后代                     | `target`                           |
| `board_create_channel`、`board_list_channels`、`board_list_threads` | 消息板：建频道、列频道、列线程     | 频道名、分页参数                   |
| `board_post`、`board_read_thread`、`board_read_post`                | 消息板：发帖或回复、读线程、读单条 | 正文、频道或线程编号、帖子编号     |
| `board_search`、`board_subscribe`、`board_unsubscribe`              | 消息板：搜索、订阅、退订           | 查询词、频道或线程编号             |

**FR-G-4 寻址范围。** 发消息和追加任务可以发给树里任何一个不是 root 的 agent。关闭和中断只能对自己的后代【设定
A-25】。

**FR-G-5 工具说明。** 每个工具的说明要写清楚它返回什么、会出哪些错误、该怎么用。例如派生出来的
agent 完成后会通知调用方，不再需要的 agent 要关闭，调用方发出的最后一条消息会显示给用户。

**FR-G-6 开场说明。** root 启动时，运行时告诉它：它的路径是 `/root`，面对的是用户本人，工作目录是什么，有哪些协作工具，并发槽位和深度上限是多少。开场说明的文本可以由配置目录里的实验 profile 决定（见 FR-X-1），工具说明也可以由它覆盖；profile 没给出 root 的追加段时，`config.json` 的 `team.instructions` 仍追加到 root 的开场说明后面。开场说明只讲它身处什么环境、有什么工具，不规定它该怎么委派【设定
A-26】。

### 6.11 agent 适配器

**FR-D-1 职责。** 每种 agent 一个适配器，对上实现同一层内部接口。每个适配器负责：

- 启动命令，以及协议握手和版本协商【待验证 V-6】；
- 怎么设置「先询问」模式，怎么回读确认【待验证 V-2】；
- 权限请求里的选项怎么对应到「允许一次」和「拒绝」【待验证 V-3】；
- 没登录时怎么识别；
- 怎么正常退出。

**FR-D-2 内置的五种。** 启动命令和「先询问」设置取自 handoff
的文档，本项目还没有独立验证：

| 种类        | 名称         | 启动命令                                | 「先询问」设置                          | 备注                                 |
| ----------- | ------------ | --------------------------------------- | --------------------------------------- | ------------------------------------ |
| `codex`     | Codex        | `npx -y @agentclientprotocol/codex-acp` | `mode: "workspace-write"`               | 官方适配器，第一次运行会下载         |
| `codebuddy` | CodeBuddy    | `codebuddy --acp`                       | `config: { mode: "default" }`           | 它的 `auto` 等模式会批准一切，不能传 |
| `mcode`     | MiniMax Code | `mcode acp`                             | `config: { permissionMode: "default" }` | 据说很多机器上默认就是自动批准       |
| `pi`        | pi           | `npx -y pi-acp`                         | 无                                      | 据说适配器不转发权限请求             |
| `qoder`     | Qoder        | `qoder --acp`                           | `mode: "default"`                       | 停止它需要几秒钟                     |

本机在 2026-11-28 装着的版本是：Codex 0.172.0、CodeBuddy 2.186.0、MiniMax Code
0.7.9、pi 1.6.1、Qoder 1.1.99。

**FR-D-3 进程管理。** 每个 agent 是守护进程的子进程，用 stdio 上的 JSON-RPC
通信。标准错误写进日志。启动要等适配器下载，最多等 3 分钟。退出的流程见 FR-L-7。

**FR-D-4 事件映射。** ACP 的会话更新按下面的方式变成事件：

| ACP 的更新                         | 事件                                   |
| ---------------------------------- | -------------------------------------- |
| 回复的片段和完整的回复             | `agent.message.delta`、`agent.message` |
| 思考内容                           | `agent.thought`                        |
| 工具调用的创建与更新               | `agent.tool_call`                      |
| 计划的更新与移除                   | `agent.plan`                           |
| 用量更新（已用、上下文大小、费用） | `agent.usage`                          |
| agent 自己内部的子任务             | `agent.inner_subagent`                 |
| 其余更新                           | 记录，界面不展示                       |

**FR-D-5 自定义 agent。** 配置文件里的自定义 agent 是「名称到启动命令」的映射，命令必须把
agent 作为 ACP server 启动在 stdio 上【设定 A-8】。

### 6.12 配置与命令行

**FR-X-1 配置文件。** 配置目录里的 `config.json`，默认是 `~/.wagvobot/config.json`【决定
D-20】。它是用户级的，只从配置目录读取，不从任何仓库里的文件读取：

| 键                    | 含义                             | 默认    |
| --------------------- | -------------------------------- | ------- |
| `defaults.agent_kind` | 新会话默认的 agent 种类          | `codex` |
| `defaults.limits`     | 每个会话的默认限额               | 见 6.4  |
| `agents`              | 自定义 agent 的启动命令          | 无      |
| `permissions.allow`   | 放行规则                         | 无      |
| `permissions.ask`     | 强制询问的规则                   | 无      |
| `permissions.deny`    | 拒绝规则                         | 无      |
| `team.instructions`   | 追加到 root 开场说明后面的一段话 | 空      |
| `ui.locale`           | 宿主没报告语言时用的语言         | `en-US` |

现有的环境变量 `WAGVOBOT_HOST`、`WAGVOBOT_PORT`、`WAGVOBOT_PATH` 和对应的命令行参数都保留，优先级不变。配置目录的开关是 `--config <目录>`，环境变量是 `WAGVOBOT_CONFIG_DIR`，取代了脚手架原有的 `--state-dir` 和 `WAGVOBOT_STATE_DIR`；原来单独指定配置文件路径的 `WAGVOBOT_CONFIG` 不再存在。

配置目录里还可以有 `profiles/`，放实验 profile（`profiles/<名字>.json`）。profile 是可以不改代码就换的那部分：`prompts` 里的 `rootOpening`、`childOpening`、`taskWrapper`、`resumeDigest`、`wakeUp`，`tools.descriptions`（按工具名覆盖说明），`tools.disable`（隐藏工具），`rules`，以及 `coordination`。不写 `prompts.rootOpening` 时，`team.instructions` 仍是 root 开场说明的追加段；不写的其他文本沿用运行时内置的默认值。profile 是数据，不携带启动命令：自定义 agent 的启动命令只从 `config.json` 的 `agents` 读，profile 里的 `launch`、`argv`、`command` 等字段一律忽略【设定 A-33】。常规运行只读配置目录里的 `profiles/`，不读仓库里的 profile；评估运行可以用 `--profile <文件>` 按显式路径加载仓库里的 profile。profile 内容的哈希记在 `session.created` 和评估清单里，用来回答「这份轨迹出自哪一版配置」。

**FR-X-2 命令行。** 现有的 `daemon`、`status`、`stop`、`serve` 保留。新增：

- `wagvobot agents`：列出 agent 种类、是否安装和缓存的能力探测结果；带 `probe` 时执行探测。
- `wagvobot sessions`：列出会话和状态。
- `wagvobot eval run`：无人值守地跑一个评估任务并留下证据。选项是 `--task`、`--repeat`、`--parallel`、`--out`、`--driver` 和 `--profile`；`--driver` 默认是真实的 Codex，`scripted` 与 `fake-agent` 只是测试用的驱动缝；`--profile` 按显式路径加载一个实验 profile，常规运行不使用它。
- `wagvobot eval judge`：`<运行编号> --rubric <文件>` 把渲染好的轨迹、评分标准和 `judge.json` 的写法放进运行目录；`<运行编号> --check` 校验 `judge.json`，拒绝轨迹里不存在的事件序号，并把结果并进 `report.json` 的 `judge` 字段。详见 FR-E-6。

另有 `wagvobot agent-bridge`，供运行时内部使用（见 FR-G-1），你不需要直接调用。

### 6.13 评估运行（重构 S-4）

评估运行是让真实 agent 在无人值守的情况下跑一个任务、留下证据的回路。它按设计文档第 4.9 节和第 6 节实现。

**FR-E-1 任务。** 一个任务是一个目录，包含：给 root 的任务说明、一个自带测试的小仓库（夹具）、一条验证命令、限额和时间盒、对无人值守的声明，以及期望。夹具不依赖联网安装，验证命令只用这台机器上已有的工具。每次运行都用夹具的一份干净副本，并在同一个提交上开始。

**FR-E-2 隔离的运行。** 运行器在自己的进程里起一份服务，用临时的配置目录和回环地址上的临时端口，不经过日常用的守护进程。会话、事件日志和 worktree 都在那个临时目录里，跑完就删。证据另外写到持久目录，默认是用户配置目录下的 `eval/`，可以用 `--out` 改。并行数从 1 开始；上限见 V-14。评估运行默认关掉 agent 自带的多代理功能：对 Codex，启动环境里的 `CODEX_CONFIG` 把 `features.multi_agent` 和 `features.multi_agent_v2` 都设为 `false`，并把这项设置和它的取值记进运行的清单【决定 D-40】。这只影响评估运行，日常运行不设置它。

**FR-E-3 无人值守。** 评估运行没有人守着界面，转给用户的请求由运行时按 6.5 末尾的边界处理：范围内的自动批准一次，范围外的拒绝，每个决定进轨迹并写明是无人值守策略决定的。

**FR-E-6 裁判。** 裁判是一个接口：读渲染之后的轨迹和一份评分标准，给出结构化的评分，每条评分引用轨迹里的事件序号【设定 A-38】。第一种实现是 Claude Code 的会话【决定 D-33】。`wagvobot eval judge <运行编号> --rubric <文件>` 在运行目录写三份文件：`trajectory.rendered.md`（带事件序号、可直接读的渲染轨迹）、`rubric.md`（评分标准的逐字节副本）和 `judge.instructions.md`（`judge.json` 的写法）。`judge.json` 是结构化的：`score` 是 1 到 5 的整数，`findings` 每条有一句观察和至少一个事件序号；`wagvobot eval judge <运行编号> --check` 校验结构，拒绝轨迹里不存在的序号并点名它，通过后把结果并进 `report.json` 的 `judge` 字段，其余字段不变。在按 V-15 校准之前，分数不写进任何结论。

**FR-E-7 规模。** 评估只用 Codex；一天可以跑几十次。每个任务默认重复 3 次，先测出一次运行的用时和波动再往上加。

一次运行的目录里至少留下 `manifest.json`（任务、限额、运行时和 agent 的版本、起止时间、agent 自带多代理功能的设置）、`trajectory.jsonl` 和 `verify.json`；断言、指标、报告、对比和时间线的产物、裁判材料与 `judge.json` 的合并结果也写在这个目录里。真实的演练（AC-3）由评估运行器承担，第一次真实运行需要用户在场（设计文档的 A-47）。

## 7. 非功能需求

| 编号  | 要求                                                                                                                                                                                                                                                                                                                                                              |
| ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| NFR-1 | **宿主无关。** 界面只用 MCP Apps 标准的宿主桥，不用宿主特有的接口。宿主桥的哪些能力可用要先探测，不可用时降级。第一版只在 Claude Code 里验收【决定 D-15】                                                                                                                                                                                                         |
| NFR-2 | **安全。** 只监听回环地址。`/agent` 端点必须带令牌。自定义 agent 的启动命令只从用户级配置读取。路径先解析符号链接再判断是否在工作范围内。令牌不进日志和事件。评估运行只用临时配置目录和回环地址上的临时端口，不经过日常守护进程，并且只把白名单里的环境变量传给 agent；无人值守模式不是操作系统级沙箱，agent 进程以你的用户身份运行，判断依据是它自报的命令和路径 |
| NFR-3 | **隐私。** 会话记录只存在本机。agent 会对话内容和工作目录的内容发给各自的服务商，这是它们固有的行为，新建会话的表单里要写明这一点                                                                                                                                                                                                                                 |
| NFR-4 | **可靠性。** 事件日志追加写，守护进程崩溃不损坏之前的事件。遗留的 agent 进程在下次启动时清理                                                                                                                                                                                                                                                                      |
| NFR-5 | **响应。** 事件产生后 2 秒内出现在可见的界面上                                                                                                                                                                                                                                                                                                                    |
| NFR-6 | **可维护。** 沿用现有的质量门禁：覆盖率 90%、复杂度上限、注释规范。新增的运行时文件和界面文件都要进覆盖率的分母清单。依赖分层规则要覆盖新增的文件：建议在 core 和 server 之间加一层 runtime，runtime 可以引用 core 和 runtime，server 可以引用 core 和 runtime，ui 不变                                                                                           |
| NFR-7 | **用标准工具。** ACP 用官方的 `@agentclientprotocol/sdk`，MCP 用官方的 `@modelcontextprotocol/*`。不手写协议实现，也不为已有的工具再写一个替代品                                                                                                                                                                                                                  |
| NFR-8 | **可观测。** 每个会话的事件日志同时是审计记录。轨迹完整的四条规则：每个状态变化是一个事件；进出 agent 的每个输入和输出是一个事件；运行时的每个决定写明依据（命中的规则、是谁批准的、为什么唤醒）；每种事件在登记册里有一个 zod 校验，类型由校验推导，追加事件只能用登记册里的名字，`docs/events.md` 由登记册生成并有测试钉住。日志里不出现令牌                    |
| NFR-9 | **许可。** 借鉴 codex 的机制时不复制它的文本；确实要引用时，保留它的 Apache-2.0 许可声明和 NOTICE                                                                                                                                                                                                                                                                 |

## 8. 借鉴 codex 的对照

codex 里这一套在它的代码里叫多 agent（`multi_agent_v2`）。下表左边是我在 codex
源码里读到的机制和出处，中间是 WagvoBot 第一版对应的做法。

| codex 的机制                                                 | 出处（`codex-rs/` 下）                                                                 | WagvoBot 第一版                       | 差异                               |
| ------------------------------------------------------------ | -------------------------------------------------------------------------------------- | ------------------------------------- | ---------------------------------- |
| agent 树与规范任务路径                                       | `core/src/tools/handlers/multi_agents_spec.rs`                                         | 采纳（FR-T-1）                        | 无                                 |
| 生命周期工具：派生、发消息、追加任务、等待、列出、关闭、中断 | 同上                                                                                   | 采纳七个（6.10）                      | `resume_agent` 不做                |
| agent 状态机                                                 | `core/src/agent/status.rs`                                                             | 采纳（FR-T-2）                        | 多一个 `crashed`，区分进程意外退出 |
| 父子关系的持久化                                             | `agent-graph-store/`                                                                   | 采纳，写进事件日志                    | 不单独建图存储                     |
| 每个 agent 一个 mailbox，两种投递                            | `core/src/agent/control/mailbox.rs`、`core/src/agent/types.rs`                         | 采纳（6.3）                           | 投递规则见 FR-C-2                  |
| 消息板：频道、线程、订阅、通知                               | `message-board/`                                                                       | 采纳，简化（6.3）                     | 不做访问控制                       |
| 并发槽位、线程数、深度上限                                   | `core/src/config/mod.rs`                                                               | 采纳（6.4）                           | 默认值照搬 codex                   |
| 执行许可在一个 turn 期间持有                                 | `core/src/agent/types.rs`                                                              | 采纳（FR-R-2）                        | 无                                 |
| 整棵树共享的预算记账与提醒                                   | `core/src/agent/control/budget.rs`                                                     | 采纳（FR-R-3 到 FR-R-5）              | 加了活跃时间；超出后暂停           |
| `wait_agent` 的超时范围                                      | `core/src/config/mod.rs`                                                               | 采纳（FR-T-7）                        | 无                                 |
| 空闲的运行时可以卸载，之后再恢复                             | `core/src/agent/control/residency.rs`、`resume.rs`                                     | 保留入口，默认关闭（FR-R-6）          | 取决于 agent 能否恢复会话          |
| 通过 MCP server 把协作开放给非原生的 agent                   | `message-board-mcp/`                                                                   | 采纳，所有 agent 都走这条路（FR-G-1） | codex 只用它接入外部 agent         |
| 调用者身份由宿主绑定，工具参数不能改变                       | `message-board-mcp/README.md`                                                          | 采纳（FR-G-2）                        | 无                                 |
| 分派档位、角色与权限削减、Guardian 审查、委派规则            | `prompts/src/multi_agent_instructions.rs`、`core/src/agent/role.rs`、`core/templates/` | 不借鉴【决定 D-5】                    |                                    |

codex 的几个默认值，供对照：并发 4、线程数 6、深度 1、`wait_agent` 超时 10 秒到 1 小时且默认
30 秒。

## 9. 待验证的 agent 能力

下面每一项都取决于外部 agent 的实现，目前没有验证过。它们是第一项要做的工作（里程碑
M0）：探测的结果会决定具体走哪条路，但不改变需求本身。探测要真的启动 agent，有几项还要让它跑一小段任务，会消耗各
agent 自己账号的额度。

| 编号 | 待验证的能力                    | 影响的需求        | 怎么验证                                                             | 不支持时的退路                                                                   |
| ---- | ------------------------------- | ----------------- | -------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| V-1  | 开 ACP 会话时注入 MCP server    | FR-T-3、6.10 全部 | 开会话时传入一个测试用的 MCP server，看 agent 能否列出并调用它的工具 | 这种 agent 只能当拿不到协作工具的叶子，也不能当 root。已知的情况见本表后面的说明 |
| V-2  | 设置「先询问」模式并回读        | FR-P-1            | 设置后回读配置选项，再让它做一件需要批准的事                         | 标记为不受管控（A-10）                                                           |
| V-3  | 转发权限请求                    | FR-P-3 到 FR-P-9  | 让它执行一条需要批准的命令，看请求有没有到达运行时                   | 标记为不受管控（A-10）                                                           |
| V-4  | 上报用量与费用                  | FR-R-3 到 FR-R-5  | 跑一个 turn，看有没有用量更新，带不带费用                            | 预算只按时间和并发执行；界面显示「未上报」                                       |
| V-5  | 恢复 ACP 会话                   | FR-L-8、FR-R-6    | 进程退出后用原来的会话标识重新打开，看能不能接上上下文               | 重启后开新进程并带上摘要（A-13）；空闲卸载保持关闭                               |
| V-6  | 协议版本与各方法的差异          | 6.11              | 握手时看协商出的版本，逐个核对用到的方法和字段                       | 适配器按版本分别处理                                                             |
| V-7  | agent 调用 MCP 工具时愿意等多久 | FR-T-7            | 在注入的 server 上放一个会阻塞的工具，测各 agent 的最长等待          | 调低 `wait_agent` 的默认超时                                                     |
| V-8  | root 能不能用好协作工具         | FR-T-3 到 FR-T-11 | 真实演练（AC-3）                                                     | 改进工具说明和开场说明，反复演练                                                 |
| V-9  | 宿主对 MCP Apps 的支持面        | FR-U-11、FR-U-15  | 在 Claude Code 里核对下载和切换显示模式的能力                        | 先探测能力，不支持时不显示对应按钮                                               |

M0 的产出是一张按 agent 排的能力矩阵，V-1 到 V-5 各一列，值是「支持」「不支持」「未测」。
handoff 的 README 写明，它还没有让真实 agent 通过插件跑过真实任务，所以这张矩阵现在只能全部填「未测」。

关于 V-1 已经知道的一点：handoff 的依赖缓存里有 codex-acp 2.11.0，从它的代码看，它会处理 ACP 会话里传入的 MCP server。但它支持 stdio 还是 HTTP、实际是否生效，都没有验证。

## 10. 里程碑与验收

### 10.1 里程碑

| 里程碑 | 内容                                                                                      |
| ------ | ----------------------------------------------------------------------------------------- |
| M0     | 技术验证：探测第 9 节的各项能力，产出能力矩阵                                             |
| M1     | 运行时闭环：会话、agent 树、适配器、agent 端点、限额、权限引擎、事件日志，用假 agent 测通 |
| M2     | 界面：会话、对话、agent 树、活动流、指挥、待办、重连                                      |
| M3     | 扩展：消息板、多会话列表与历史、用量与预算、导出、worktree 流程                           |
| M4     | 真实演练与收尾：Codex 演练、在 Claude Code 里走查、更新 README 和脚手架文档               |

M0 最先做，M1 到 M4 依次进行。M0
的结论可以调整后面的做法，但不改变需求；如果某个结论让某项需求做不了，先停下来找你确认。

### 10.2 验收标准

验收方式是自动化加真实演练【决定 D-15】。

| 编号 | 验收标准                                                                                         | 对应需求              |
| ---- | ------------------------------------------------------------------------------------------------ | --------------------- |
| AC-1 | `npm run gate` 全部通过，覆盖率门槛保持 90%，新增的文件都在分母里；评审确认没有复制 codex 的文本 | NFR-6、NFR-7、NFR-9   |
| AC-2 | 用脚本化的假 agent 把下面的链路各测一遍                                                          | 见下                  |
| AC-3 | 用 Codex 做一次真实演练，在 Claude Code 里操作界面                                               | 见下                  |
| AC-4 | 安全检查全部通过                                                                                 | NFR-2、FR-G-2、FR-P-4 |
| AC-5 | 能力矩阵完成：V-1 到 V-7 在五种内置 agent 上都测过并记下结果，V-9 在 Claude Code 里核对过        | 第 9 节、FR-S-9       |
| AC-6 | 现有的 `daemon`、`status`、`stop`、`serve` 和 `verify` 行为不回退                                | 5.2                   |

AC-5 是里程碑 M0 的产出。每一格都要有结果；确实测不了的，写明原因，不能留成「未测」。

AC-2 要测的链路。运行时部分对着假 agent 测，界面部分用组件测试对着模拟的宿主桥测。下面按第 6 节的顺序列出，括号里是每一项覆盖的需求：

- **会话（FR-S-1 到 FR-S-9）**：创建的每一步，以及失败后的重试和删除；状态流转；两个会话并行且互不干扰，列表和历史正确；继续和结束旧会话；从配置文件加载自定义 agent；能力探测的结果被缓存。
- **agent 树（FR-T-1 到 FR-T-16）**：root 派生两个子 agent，路径、状态和消息投递都正确；每种派生失败都返回对应的错误码；你直接给子 agent 发的消息抄送到 root，且不唤醒它；中断、关闭、turn 超时和崩溃都被记录，并通知父 agent。
- **通信（FR-C-1 到 FR-C-3、FR-B-1 到 FR-B-7）**：六类邮件各自按规定的投递方式处理；没读的内容在守护进程重启后保留；消息板的建频道、发帖、回复、订阅通知和分页。
- **资源（FR-R-1 到 FR-R-6）**：并发、存活数、深度三种上限各自触发时返回对应的错误码，且不排队；一个 agent 同一时刻只执行一个 turn；上报了用量的记账正确，没上报的显示「未上报」；活跃时间只在有 turn 执行时累计，等你处理待办时不累计；超限后会话暂停，提高上限后恢复；空闲卸载默认关闭。
- **权限（FR-P-1 到 FR-P-9）**：启动时设置「先询问」模式并回读；不受管控的 agent 被标记，没有你的确认开不了会话；一条工作范围内的写操作被自动批准，一条删除命令和一条工作范围外的写操作被转给你；权限请求只有「允许一次」和「拒绝」；提问直接给你；每次处理都写进事件日志，并注明命中的规则；待办没有超时。
- **worktree（FR-W-1 到 FR-W-6）**：默认所有 agent 共享工作目录；创建、完成时的交接、清理和丢弃；结束会话不删除 worktree。由 root 合并（FR-W-4）放到 AC-3 里用真实 agent 验证。
- **持久化（FR-L-1 到 FR-L-11）**：事件按游标分页读取，长文本截断并标明；界面关闭再打开，补齐错过的事件；守护进程停止再启动，会话记录完整并可续接；守护进程被强行杀掉后，事件日志不损坏，遗留的 agent 进程在下次启动时被清理（NFR-4）；配置目录可以用 `WAGVOBOT_CONFIG_DIR` 指定；文件权限正确。
- **界面（FR-U-1 到 FR-U-19）**：会话列表与新建、对话、agent 树、活动流、指挥、待办、消息板、预算、导出、警告、设置页、文本兜底，中英文文案随宿主报告的语言切换，以及新建表单里写明「agent 会把对话内容和工作目录的内容发给各自的服务商」的提示（NFR-3）。
- **工具与适配器（FR-H-1、FR-G-1、FR-G-3 到 FR-G-6、FR-D-1 到 FR-D-5、FR-X-1、FR-X-2）**：每个工具都有输入校验、结构化结果和文字兜底；寻址范围的限制生效；协作工具经令牌绑定身份，在假 agent 上走通；适配器的协议握手、权限选项映射、未登录识别和退出流程；配置文件与环境变量的优先级不变。

AC-3 的演练步骤。它验证的是只有真实 agent 才能验证的部分：协作工具能不能注入进去、root 能不能用好（V-1、V-8），由 root 合并 worktree 的改动（FR-W-4），以及事件产生后 2 秒内出现在界面上（NFR-5）。界面只用了标准的宿主桥（NFR-1），这一点在评审界面代码时确认：

1. 在本机、在 Claude Code 里新建会话：root 用 Codex，工作目录是一个小的测试仓库。
2. 提出一个要改动多个文件的小需求。root 至少派生两个子 agent 并行完成，其中至少一个在
   worktree 里。
3. 过程中在界面上看 agent 树和活动流，至少直接指挥一个子 agent 一次、中断一次，并处理至少一条转给你的待办。
4. worktree 里的改动由 root 合并回主目录，改动通过该仓库声明的验证命令。
5. 关掉界面再打开，会话接上。导出一份 Markdown。

AC-4 要检查的项：

- `/agent` 端点在没有令牌或令牌错误时拒绝请求（FR-G-2）；
- 工具参数里伪造的 agent 路径不改变调用者的身份（FR-G-2）；
- 经符号链接跳到工作范围之外的路径不会被自动批准（FR-P-4）；
- 硬守卫清单上的命令，即使命中了放行规则，也会转给你（FR-P-4）；
- 日志和事件里不出现令牌（NFR-8）；
- 配置目录下的文件权限是 `0600`、目录是 `0700`（FR-L-11）；
- 自定义 agent 的启动命令只从用户级配置文件读取，仓库里的同名文件不生效（FR-S-8、NFR-2）。

## 11. 待确认

前三条是【设定】，需要你拍板。第四条是 M0 的探测范围：M0 只对 Codex 做了，另外四种等你授权。原来的第二条（状态目录的默认值）和第四条（配置文件的位置）已经定了，见 D-20。

1. **限额的默认值**（A-1）：并发 4、存活 6、深度 1、单个 turn 30 分钟、活跃时间 180
   分钟、全局进程数 16。并发、存活数、深度和等待范围照搬 codex；180
   分钟沿用 handoff 的时间预算。深度 1 意味着只有 root 能派生，树是一层。
2. **本地提交是否自动批准**（A-9）：现在定的是 `git commit`
   和 `git merge` 自动批准、`git push` 要问你；合并过程中的每条命令单独判断。
3. **无法受管控的 agent**（A-10）：现在定的是必须你明确确认才能用。
4. **能力探测的范围**：AC-5 要求五种 agent 都探测，会消耗各自账号的少量额度，`codex` 和 `pi`
   第一次还要联网下载适配器。五种都测，还是先只测默认的 Codex？

## 附录 A：访谈决定一览

| 编号 | 决定                                                                                                                                              | 出自                        |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| D-1  | 后台运行时和宿主内的界面都要                                                                                                                      | 第 1 轮 · bot 的形态        |
| D-2  | 团队组织借鉴 `../codex` 的 agent team 管理                                                                                                        | 第 1 轮 · 团队怎么组织      |
| D-3  | handoff 只是集成 agent 的技术参考；能力在本仓库重写                                                                                               | 第 1 轮 · 和 handoff 的关系 |
| D-4  | 只给你自己用，但要能在任意支持 MCP Apps 的宿主里打开                                                                                              | 第 1 轮 · 给谁用、在哪用    |
| D-5  | 借鉴结构与控制面、通信机制、资源与约束；不借鉴授权与委派纪律                                                                                      | 第 2 轮 · 借鉴哪些          |
| D-6  | 保留 root agent                                                                                                                                   | 第 2 轮 · 谁当协调者        |
| D-7  | 界面里的话交给团队里的 agent 回答                                                                                                                 | 第 2 轮 · 谁在对话          |
| D-8  | 成员以 ACP 类 agent 为主，每种一个适配器                                                                                                          | 第 2 轮 · 接入哪些 agent    |
| D-9  | 默认同一种 agent；开会话时选 root 的种类，默认 Codex                                                                                              | 第 3 轮 · 团队怎么组成      |
| D-10 | 默认共享工作目录，派生时可选 worktree                                                                                                             | 第 3 轮 · 在哪干活          |
| D-11 | 运行时按规则自动批，其余一律问你                                                                                                                  | 第 3 轮 · 权限谁来批        |
| D-12 | 后台常驻、可续接                                                                                                                                  | 第 3 轮 · 关掉界面之后      |
| D-13 | 第一版包含最小闭环、消息板、多会话与历史、用量与费用上限、会话导出                                                                                | 第 4 轮 · 第一版范围        |
| D-14 | 界面做到能直接指挥子 agent，含过程细节                                                                                                            | 第 4 轮 · 界面深度          |
| D-15 | 验收是自动化加真实演练                                                                                                                            | 第 4 轮 · 怎么验收          |
| D-16 | spec 中文为主                                                                                                                                     | 第 4 轮 · spec 语言         |
| D-17 | worktree 的改动由 root 合并                                                                                                                       | 第 5 轮 · worktree 合并     |
| D-18 | 你和子 agent 的直接对话 root 可见                                                                                                                 | 第 5 轮 · root 是否可见     |
| D-19 | 界面中英双语，跟随宿主语言                                                                                                                        | 第 5 轮 · 界面语言          |
| D-20 | 配置文件和运行数据合并到一个配置目录里，默认是用户目录下的 `~/.wagvobot`，与服务从哪里启动无关；原「状态目录」改称「配置目录」，开关是 `--config` | 实现提交后的指示            |

## 附录 B：设定一览

这些是我替你定下的。哪一条不合意，直接说，我改。

| 编号 | 设定                                                                                                                                   | 理由                                                               |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| A-1  | 限额默认值：并发 4、存活 6、深度 1、单个 turn 30 分钟、活跃时间 180 分钟、全局进程数 16                                                | 前三项和等待范围照搬 codex；180 分钟沿用 handoff；其余是保守的估值 |
| A-2  | 并发已满时拒绝派生，不排队                                                                                                             | 和 codex 一致；立刻失败比悄悄排队更容易让 root 调整计划            |
| A-3  | 子 agent 的 turn 结束时，父 agent 若空闲就被唤醒                                                                                       | 否则 root 先说完话就收不到结果，要等你再戳一下                     |
| A-4  | 你直接给子 agent 发的消息只通知 root，不唤醒它                                                                                         | 你在跟子 agent 说话时，不该让 root 插进来                          |
| A-5  | 消息板按会话隔离，不做访问控制；默认有 `general` 和 `runtime` 两个频道                                                                 | 一个人用，访问控制没有对象                                         |
| A-6  | 状态存储用追加式事件日志加元数据快照，都是 JSON 文件，不用数据库                                                                       | 没有原生依赖；追加写最经得起崩溃；导出和续接都是对事件的投影       |
| A-7  | （已被 D-20 取代）原「状态目录」的默认值曾设为 `~/.local/state/wagvobot`                                                               | 会话记录要长期保留，不该跟着某一份仓库克隆走                       |
| A-8  | （位置已被 D-20 取代）配置文件曾设在 `~/.config/wagvobot/config.json`；自定义 agent 的启动命令只从用户级配置文件读，不从仓库里的文件读 | 启动命令会在你机器上执行，不能来自随仓库带来的文件                 |
| A-9  | 权限规则是白名单，认不准就问；本地 `git commit` 和 `git merge` 自动批准，合并中的每条命令单独判断；安装依赖要问                        | 你选的是「其余一律问你」，白名单才做得到                           |
| A-10 | 不受管控的 agent 必须由你明确确认后才能用                                                                                              | 否则「其余问你」在这类 agent 上落空，而你不知道                    |
| A-11 | 界面对权限请求只提供「允许一次」和「拒绝」                                                                                             | 「始终允许」会让 agent 自己放行，绕过规则引擎                      |
| A-12 | 空闲卸载默认关闭                                                                                                                       | 取决于 agent 能不能恢复会话（V-5）                                 |
| A-13 | 守护进程重启后，能恢复就恢复 root 的 ACP 会话，否则开新进程并带上摘要                                                                  | 恢复的能力未验证，两种情况都要能用                                 |
| A-14 | agent 崩溃后不自动重启                                                                                                                 | 自动重启会重复消耗预算，由 root 决定更稳                           |
| A-15 | 等你处理待办期间，不计入活跃时间                                                                                                       | 等待不是 agent 在干活                                              |
| A-16 | 入口工具 `wagvobot` 取代 `wagvobot-demo`                                                                                               | 演示工具没有业务含义                                               |
| A-17 | 界面默认内嵌显示，一键展开全屏                                                                                                         | 一上来就全屏会打扰宿主里的其它工作                                 |
| A-18 | 导出只通过界面下载，不在磁盘上另存                                                                                                     | 宿主的下载能力已经够用                                             |
| A-19 | ACP 原生的子 agent 只展示，不纳入树管理                                                                                                | 它们由 agent 自己管，运行时接不上手                                |
| A-20 | worktree 的分支和目录由运行时创建，位置在配置目录下，分支名带会话和任务名                                                              | 不污染工作目录；名字能对回是哪个 agent                             |
| A-21 | 你给正在执行的 agent 发消息时，在它当前 turn 的下一个消息边界送达                                                                      | 不打断它手上的步骤，又能尽快送达                                   |
| A-22 | 消息板的列表只返回预览，全文另取；每页 20 条                                                                                           | 沿用 codex 的做法，控制返回给模型的体积                            |
| A-23 | `events_wait` 默认最多等 25 秒，可在 5 到 60 秒之间调                                                                                  | 宿主对工具调用的时长可能有上限                                     |
| A-24 | 宿主端工具按 6.9 的表，共 20 个                                                                                                        | 把操作面收敛到界面需要的最小集合                                   |
| A-25 | 发消息可以给树里任何非 root 的 agent；关闭和中断只能对自己的后代                                                                       | 和 codex 一致；防止 worker 关掉 root 或兄弟                        |
| A-26 | root 的开场说明只讲环境和工具，不规定怎么委派                                                                                          | 你没有选「授权与委派纪律」                                         |
