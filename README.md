# WagvobBot

WagvobBot is an early-stage project that explores an **Agent Team with no Main Agent and no fixed roles**: you talk to the team as a whole, not to any single agent.

> **Current status: the direction is set, the implementation is not.**
> The repository holds only a working scaffold (an MCP server plus a demo MCP App)
> and nothing of the agent team itself.

## The idea

In a centralized agent team, a Main Agent decomposes the goal, assigns tasks, aggregates results and makes the final decisions. That is controllable and keeps responsibility easy to trace, but that agent's context capacity, reasoning ability and decision quality become the bottleneck of the whole team.

WagvobBot explores a different route: moving coordination out of any single agent and into the Harness (the runtime environment and rules around the agents) and the collaboration protocol. Only when the goal is clear enough, the environment gives reliable feedback and the protocol is mature enough can the Main Agent be dropped. Whether that route works is what this project sets out to find out.

## Key points of the direction

These are current leanings, not decisions.

- **No fixed roles.** Every agent runs on the same base instructions and collaboration protocol, and every one of them can write code, test, review, analyze requirements and find problems.
- **Work around a shared task environment.** Task state, code, CI, test results, evidence and constraints live in one environment. Agents find what they can do, claim tasks, do the work, then write results and evidence back.
- **Order comes from mechanisms.** Task claiming, concurrency control, verification gates, conflict resolution, resource budgets and termination conditions, rather than one agent watching the others.
- **The user faces the team.** The user does not need to pick which agent to talk to.

## What is in the repository

Only a scaffold, built to confirm two things: the service can run as a background process, and other MCP hosts can reach it over HTTP.

- **An MCP server** that runs as a background daemon and serves one demo tool, `wagvobot-demo`, and its UI resource over Streamable HTTP.
- **A demo MCP App**: a page written with React + Tailwind CSS v4 + shadcn/ui, bundled into a single HTML file.

Not here yet: business features, and any agent-team code.

## Running the scaffold

Requires Node.js 20 or later.

```bash
npm install
npm run build      # typecheck + compile the server + bundle the UI
npm run daemon     # start in the background at http://127.0.0.1:3001/mcp
npm run verify     # run initialize → tools/list → tools/call → resources/read with a standalone client
npm run stop       # stop the background service
```

The server listens on the loopback address only by default. To connect an MCP host, add this to its configuration:

```json
{
  "mcpServers": {
    "wagvobot": { "type": "http", "url": "http://127.0.0.1:3001/mcp" }
  }
}
```

## Open questions

How to build it has not been decided. Questions on the table include:

- How the team is organized: decentralized negotiation, blackboard, swarm, or a mix.
- What runs the agents, and what the shared task environment actually is.
- How the collaboration protocol is designed, especially task claiming, concurrency control, resource budgets, conflicts and termination.
- Which layer WagvobBot is in the overall system: the team runtime itself, or the conversation entry point.
- Whether the current MCP App stays in the final shape of the project.

## Quality gates

The repository ships with automated quality gates: formatting, lint and comment
style, documentation comments, complexity limits, dependency direction, types,
unit tests with a coverage threshold of 90 %, and the build.

```bash
npm run gate   # run every gate
npm test       # run the unit tests only
```

`npm install` also installs a `pre-commit` hook in your clone (with
[husky](https://typicode.github.io/husky/)), so a commit that breaks a gate is
rejected before it reaches the history. See the
[quality gates guide](docs/quality-gates.md) for the rules, the thresholds and
how to bypass the hook.

## More documentation

- [Scaffold guide](docs/scaffold.md) (in Chinese): build, daemon, configuration, connecting MCP hosts, adding tools or resources.
- [Quality gates](docs/quality-gates.md): the gates, the rule sets and the thresholds.
