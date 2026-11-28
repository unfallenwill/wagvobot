# agent 能力矩阵

本文件由探测结果生成，不要手工改写表格；改写探测结果再重新生成。

探测命令：`npm run probe -- codex`。各次探测的报告：`/var/tmp/wagvobot-v1-20261128/probe/reports`。

## 表格

| 种类        | 名称         | V-1            | V-2            | V-3            | V-4            | V-5            | V-6            | V-7            | V-9    |
| ----------- | ------------ | -------------- | -------------- | -------------- | -------------- | -------------- | -------------- | -------------- | ------ |
| `codex`     | Codex        | 支持           | 支持           | 支持           | 支持           | 支持           | 支持           | 未探测         | 未探测 |
| `codebuddy` | CodeBuddy    | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测 |
| `mcode`     | MiniMax Code | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测 |
| `pi`        | pi           | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测 |
| `qoder`     | Qoder        | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测 |

## 用词说明

- 规格第 9 节把没有测过的格子写作「未测」；本次任务的约定写作「未探测」。
  本文件采用「未探测」，「未测」是规格里的说法。
- 「不支持」只有在探测真的看到 agent 拒绝或失败时才写。
- 「未探测，待授权」表示这个 agent 没有被授权启动，
  因此它的任何能力都没有结论；这不是「不支持」。

## Codex 的探测结果

- 探测时间：2026-11-28T09:40:33.417Z
- 探测结果：ok
- 是否已登录：是
- agent 版本：2.12.1
- 合并的探测次数：run-4

### V-1 — 支持

- 怎么测的：An MCP server of ours was injected at session/new, the agent was asked to call its probe_echo tool, and the server recorded what it received.
- 看到了什么：run-4: The probe server received the call over stdio, http.

### V-2 — 支持

- 怎么测的：The mode workspace-write was set in the environment the agent starts with, and read back after the session opened.
- 看到了什么：run-4: The agent took the mode workspace-write from its environment when it started; the mode it reported when the session opened was workspace-write.

### V-3 — 支持

- 怎么测的：The agent was asked to write a file and to run a deletion; the requests it sent were answered with its own options.
- 看到了什么：run-4: The agent sent 3 permission request(s); 1 were approved and 2 refused.

### V-4 — 支持

- 怎么测的：The usage updates the agent sent during the turns were collected.
- 看到了什么：run-4: The agent sent 8 usage update(s); the fields present were sessionUpdate, used, size.

### V-5 — 支持

- 怎么测的：After a turn, the session was loaded again with session/load and its original identifier.
- 看到了什么：run-4: The agent accepted session/load with the original session id.

### V-6 — 支持

- 怎么测的：The handshake was read, and the methods the agent does not have to answer were asked for one by one.
- 看到了什么：run-4: The agent speaks protocol version 1; the survey of the extension methods is in the raw output.

### V-7 — 未探测

- 怎么测的：A tool of the injected MCP server blocked for 15 seconds while the agent waited, and the turn was timed.
- 看到了什么：run-4: The blocking tool was never called.

### V-9 — 未探测

- 怎么测的：The probe did not reach this capability.
- 看到了什么：run-4: The probe did not run this check.

### 备注

- V-7 在两次授权的重试后仍未测得：run-3（HTTP）与 run-4（stdio）里，Codex 都在约 4–5 ms 后返回「user cancelled MCP tool call」，probe_block 从未到达探测服务器，因此无法计时。V-1 的「支持」来自 stdio 变体真的调用了 probe_echo；run-3/run-4 的 HTTP 变体只完成了 tools/list，其工具调用被 Codex 取消，所以运行时改用 stdio 桥接。

## 其余四种 agent

这四种 agent 没有被授权启动，下面的版本是规格里记录的值，不是这次探测的结果。

| 种类        | 名称         | 启动命令          | 启动器在 PATH 上 | 记录的版本              |
| ----------- | ------------ | ----------------- | ---------------- | ----------------------- |
| `codebuddy` | CodeBuddy    | `codebuddy --acp` | 是               | 2.186.0（记录，未探测） |
| `mcode`     | MiniMax Code | `mcode acp`       | 是               | 0.7.9（记录，未探测）   |
| `pi`        | pi           | `npx -y pi-acp`   | 是               | 1.6.1（记录，未探测）   |
| `qoder`     | Qoder        | `qoder --acp`     | 是               | 1.1.99（记录，未探测）  |

## V-9

V-9 是宿主对 MCP Apps 的支持面，要在 Claude Code 的界面里核对，不是这一层能测的。
需要做的：在 Claude Code 里挂上 WagvobBot 的界面，看它能不能渲染、能不能下载、能不能全屏。

## 怎么复现

```bash
npm install
npm run probe -- codex
```

各次探测的报告写在 `/var/tmp/wagvobot-v1-20261128/probe/reports`，缓存写在状态目录的 `probes/` 下。
