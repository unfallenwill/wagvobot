# WagvoBot

WagvoBot is a local **agent-team runtime plus an MCP App UI**. One root agent
coordinates a tree of coding agents in the same working directory, or in git
worktrees. A rule-based permission engine, resource limits, a mailbox, a message
board and an event log live in the runtime, not in any agent.

> **Status: the first version is implemented.** The daemon, the runtime, the
> agent adapters and the MCP App are in this repository. A real Codex session
> has been run end to end through the runtime (AC-3), and its evidence is kept
> outside the repository, on the machine that ran it. Codex is the only
> agent that has been probed; the other four kinds have not been started.

This is a staged step towards the project's direction: an agent team with no
Main Agent and no fixed roles. The first version still keeps a root agent and
moves the team mechanisms into the Harness. Dropping the root is the next
question, not this version's change.

## The idea

In a centralized agent team, a Main Agent decomposes the goal, assigns tasks,
aggregates results and makes the final decisions. That is controllable and keeps
responsibility easy to trace, but that agent's context capacity, reasoning
ability and decision quality become the bottleneck of the whole team.

WagvoBot moves coordination out of any single agent and into the Harness — the
runtime environment and rules around the agents — and the collaboration
protocol. Only when the goal is clear enough, the environment gives reliable
feedback and the protocol is mature enough can the Main Agent be dropped.
Whether that route works is what this project sets out to find out.

## Architecture

```
MCP host (Claude Code) ── Streamable HTTP ──► /mcp   host tools + MCP App UI
                                                │
                                        runtime daemon (loopback only)
                                                │
                          ┌─────────────────────┼─────────────────────┐
                          │                     │                     │
                     agent tree            event log             message board
                          │
                ACP over stdio (one process per agent)
                          │
        ┌─────────────────┴──────────────────┐
        │                                    │
   root agent (Codex)                 child agents (Codex)
        │                                    │
        └──── collaboration MCP tools ───────┘
              (stdio bridge → /agent, bearer token)
```

- **Daemon**: one process on `127.0.0.1:3001` by default. It serves the host
  endpoint `/mcp` and the agent endpoint `/agent`.
- **Runtime**: owns the sessions, the agent tree, the mailboxes, the message
  board, the limits, the permission engine, the prompt queue, worktrees and the
  append-only event log. The runtime is resident and keeps running when the UI
  is closed.
- **Agents**: started through the Agent Client Protocol. Each kind has an
  adapter (launch command, ask-first mode, permission option mapping, shutdown
  plan). Root and children run the same kind; the default is Codex.
- **Collaboration tools**: injected at `session/new` (and on resume) as an MCP
  server named `wagvobot`. The runtime hands every agent a stdio bridge (token
  in its environment, never on the command line); the bridge forwards calls to
  `/agent`, where the token binds the caller's identity. An agent cannot change
  its identity or path through tool arguments.
- **UI**: an MCP App bundled into one self-contained HTML file. It talks to the
  runtime only through the standard MCP Apps host bridge.

## What is implemented

- **Sessions**: create, list, get, send, resume, stop, delete, set limits,
  export. A session records its working directory, git state and metadata; the
  event log is the durable record. Two sessions run independently.
- **Agent tree**: canonical paths (`/root`, `/root/<task>`), spawn, message,
  follow-up, wait, list, close and interrupt. Children inherit the root's kind.
  A turn end notifies the parent; a worktree turn ends with a handoff.
- **Mailbox and message board**: per-agent mailboxes with task/message/direct
  copy/turn-ended/board kinds; board channels, threads, posts, search and
  subscriptions, with a `runtime` channel for runtime summaries.
- **Limits**: concurrency 4, living agents 6, tree depth 1 (only the root
  spawns), turn timeout 30 minutes, active time 180 minutes, `wait_agent`
  10 s–1 h (default 30 s), global process limit 16. Limits are checked when an
  agent is admitted, not queued. A spent budget pauses the session; raising a
  limit resumes it.
- **Permissions**: fixed rules approve work inside the working directory
  (writes, build, test, local git) and take everything else to the user:
  deletions, installs, network, hard guards, writes outside the scope. A
  request offers only "allow once" and "reject" (or the agent's own options
  when they cannot be recognised). The runtime's own collaboration tools are
  approved automatically: they are the control plane, bound to the token. Every
  decision is written to the event log with the rule that produced it.
- **Worktrees**: a spawn may ask for a worktree. The branch is
  `wagvobot/<session>/<task>` and the directory is under the configuration
  directory.
  The runtime never merges; the root reviews the handoff and merges with its
  own git tools. A worktree can be kept or discarded; ending a session does not
  delete it.
- **Persistence and recovery**: append-only events with a cursor, snapshots on
  disk, unread mail kept across a restart. On startup the daemon marks the
  previous run's sessions interrupted and cleans the agent processes it
  recorded. `session_resume` loads the original ACP session when the agent
  accepts `session/load`, otherwise starts a fresh root with a digest.
- **UI**: session list and creation, conversation, agent tree, activity stream,
  command bar, pending items, board, budget/usage, settings, Markdown export,
  unmanaged/interrupted banners, a text fallback, and English/Chinese messages.
  The host's locale wins; the configured `ui.locale` is the fallback.
- **Host tools**: 20 tools (`wagvobot`, `host_status`, `session_*`,
  `agent_action`, `agent_worktree`, `events_wait`, `event_get`, `decision_*`,
  `board_*`, `agents_list`). Every one validates its input, returns structured
  content and carries a text fallback.
- **Probe and capability matrix**: `npm run probe -- codex` starts one agent
  and records observed capabilities; `npm run matrix` regenerates
  [docs/capability-matrix.md](docs/capability-matrix.md) from the JSON reports.

## Agent kinds and adapters

| Kind        | Launch command                          | Probed              | Notes                                                                          |
| ----------- | --------------------------------------- | ------------------- | ------------------------------------------------------------------------------ |
| `codex`     | `npx -y @agentclientprotocol/codex-acp` | yes                 | Ask-first via `INITIAL_AGENT_MODE=workspace-write`; stdio collaboration bridge |
| `codebuddy` | `codebuddy --acp`                       | no (not authorised) | Adapter only                                                                   |
| `mcode`     | `mcode acp`                             | no (not authorised) | Adapter only                                                                   |
| `pi`        | `npx -y pi-acp`                         | no (not authorised) | Adapter only                                                                   |
| `qoder`     | `qoder --acp`                           | no (not authorised) | Adapter only                                                                   |

Custom agents can be added in the user-level configuration file; their launch
command is read from there only, never from a file inside a repository.

## Commands

```bash
npm install
npm run build        # typecheck + compile the server + bundle the UI
npm run daemon       # start the background daemon (loopback)
npm run status       # PID, endpoint, reachability, pid/log paths
npm run stop         # stop the daemon and release the port
npm run serve        # run in the foreground (add -- --stdio for stdio)
npm run verify       # standalone MCP client: initialize → tools/list → call → resource
node dist/cli.js agents    # list agent kinds and whether their launcher is on PATH (after npm run build)
node dist/cli.js sessions  # list persisted sessions and their states (after npm run build)
npm run probe -- codex
npm run matrix       # regenerate docs/capability-matrix.md
npm run gate         # every quality gate (format, lint, docs, complexity, deps, system APIs, state writes, types, tests, build)
```

`npm run daemon` starts the TypeScript server with `tsx`; the compiled
`node dist/cli.js daemon` is equivalent after a build. The daemon is detached
in its own process group, so it survives the shell that started it.

## Configuration

Precedence is **CLI flag > environment variable > default**.

| Setting                 | Flag       | Environment                   | Default                   |
| ----------------------- | ---------- | ----------------------------- | ------------------------- |
| Bind address            | `--host`   | `WAGVOBOT_HOST`               | `127.0.0.1`               |
| Port                    | `--port`   | `WAGVOBOT_PORT`               | `3001`                    |
| MCP path                | `--path`   | `WAGVOBOT_PATH`               | `/mcp`                    |
| Configuration directory | `--config` | `WAGVOBOT_CONFIG_DIR`         | `~/.wagvobot`             |
| User config file        | —          | —                             | `~/.wagvobot/config.json` |
| Probe evidence          | —          | `WAGVOBOT_PROBE_EVIDENCE_DIR` | `<tmp>/wagvobot-probe`    |
| Probe scratch           | —          | `WAGVOBOT_PROBE_SCRATCH_DIR`  | `<tmp>`                   |

The configuration directory is the same whatever directory the service is
started from. It holds the configuration file next to the runtime data, so
pointing `--config` or `WAGVOBOT_CONFIG_DIR` at another directory selects
another configuration and another set of data.

The user-level configuration file is optional:

```json
{
  "defaults": {
    "agentKind": "codex",
    "limits": { "concurrency": 4, "livingAgents": 6, "depth": 1 }
  },
  "limits": { "globalProcessLimit": 16 },
  "agents": { "my-agent": ["my-agent", "--acp"] },
  "permissions": { "allow": [], "ask": [], "deny": [] },
  "team": {
    "instructions": "Optional paragraph appended to the root's opening."
  },
  "ui": { "locale": "zh-CN" }
}
```

The configuration directory holds `config.json`, the pid/log files,
`probes/<kind>.json`, and one directory per session with `events.jsonl`,
snapshots and agent records. Worktrees live under
`<config>/worktrees/<session>/<task>/`.

## Connecting an MCP host

```json
{
  "mcpServers": {
    "wagvobot": { "type": "http", "url": "http://127.0.0.1:3001/mcp" }
  }
}
```

In Claude Code: `claude mcp add --transport http wagvobot http://127.0.0.1:3001/mcp`.
The endpoint is loopback-only; exposing it is not authorised.

## Probing and the capability matrix

The probe starts an agent, injects an MCP server of its own and records what it
observes; the agent's own claims are never the evidence. Only Codex is
authorised in this version. The current matrix:

| Kind       | V-1                                | V-2       | V-3       | V-4       | V-5       | V-6       | V-7          | V-9         |
| ---------- | ---------------------------------- | --------- | --------- | --------- | --------- | --------- | ------------ | ----------- |
| Codex      | supported                          | supported | supported | supported | supported | supported | not measured | human check |
| Other four | not probed, authorisation required |           |           |           |           |           |              |             |

V-7 (how long an agent waits for an MCP tool) could not be measured: Codex
returned "user cancelled MCP tool call" before either a 15-second HTTP or stdio
`probe_block` call reached the server. V-9 (MCP Apps host support: rendering,
download, fullscreen) is checked by a person in Claude Code. See
[docs/capability-matrix.md](docs/capability-matrix.md) for the evidence.

## Real Codex run (AC-3)

`scripts/ac3-run.mjs` drives a real session through the host tools over the
official MCP client: it creates a Codex session in a small git repository,
sends that repository's "Requested work" with an instruction to use the
collaboration tools (two children in parallel, one in a worktree), waits for the
turns, answers pending items conservatively and records the evidence.

```bash
AC3_WORKSPACE=/path/to/test-repo \
  WAGVOBOT_MCP_URL=http://127.0.0.1:3001/mcp \
  node scripts/ac3-run.mjs
```

A real run needs `AC3_WORKSPACE`, the git repository the session works in; it
has no default. The evidence goes to `AC3_EVIDENCE_DIR` when that is set,
otherwise to a new directory under the system temp directory. `--dry-run`
connects and reads `host_status` only, needs neither variable and creates no
file or directory.

The human part of AC-3 (open the UI in Claude Code, watch the tree and activity
stream, command a child, interrupt one, answer a routed item, close and reopen,
export Markdown) is described in the task checklist and has not been performed
by the runtime alone. The runtime-side evidence (two children, one worktree,
permission requests, turn-ended notifications, the root's merge and `npm test`)
is kept outside the repository, on the machine that ran it.

## Quality gates

```bash
npm run gate
```

Formatting, oxlint, documentation comments, complexity limits, dependency
direction, the system-API and state-write checks, typecheck, unit tests with a
90 % coverage threshold, and the build. `npm install` installs a pre-commit
hook, so a commit that breaks a gate is rejected. See
[docs/quality-gates.md](docs/quality-gates.md).

## Limitations

- Only Codex has been probed and exercised. CodeBuddy, MiniMax Code, pi and
  Qoder have adapters but have not been started; their capability cells are
  "not probed, authorisation required", not "unsupported".
- V-7 is not measured (see above); `wait_agent` keeps its conservative default.
- The collaboration server is handed over the stdio bridge. Codex advertises
  HTTP but cancelled the tool calls over it in the probe, so the runtime does
  not use that transport.
- The UI runs only in Claude Code in this version, and V-9 is a human check.
- The permission engine judges a command from the tool-call update the agent
  emits; a request with no readable command is routed to the user rather than
  guessed at.
- The refactor's commits are on the `refactor-kernel` branch and reach `main`
  through one pull request; the history of `main`, `v1` and `quality-gates` is
  not rewritten.

## More documentation

- [First-version specification](docs/spec.md) (Chinese, with an English
  summary): scope, concepts, requirements, acceptance criteria and decisions.
- [Implementation guide](docs/guide.md) (Chinese): the architecture, commands,
  configuration directory, permissions, limits, worktrees, board, UI,
  probe and quality gates as implemented.
- [Capability matrix](docs/capability-matrix.md) (Chinese): the probe evidence
  per agent and capability.
- [Quality gates](docs/quality-gates.md): the gates, rule sets and thresholds.
