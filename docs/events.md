# The event registry

<!-- Generated from src/runtime/kernel/events/registry.ts by
npm run events:md. Do not edit by hand. -->

Every event of a session log is one of the names below. Each name has a
zod schema; the type of the event data is inferred from it, and
`EventLog.append` accepts only these names.

## Renamed in S-12

The names below were settled once, in S-12 (A-40): a name says what
happened and is not confusable with another event. The event set and the
payloads did not change.

- `session.state` → `session.state_changed`: It records a change of the session state; the old name was the state itself.
- `session.limits` → `session.limits_changed`: It records a change of the session limits; the old name was the object itself.
- `agent.status` → `agent.status_changed`: It records every change of an agent's state; the old name was the state itself.
- `agent.worktree` → `agent.worktree_changed`: One event covers created, kept and removed; the `action` field says which, so the name says the worktree changed.
- `agent.ask_first` → `agent.ask_first_applied`: It records that the ask-before-executing mode was applied; the old name was the mode itself.
- `tool.called` → `runtime.tool_called`: It is the runtime's collaboration tool call; the old name was confusable with the agent's own tool call (`agent.tool_call`), the distinction the evaluation depends on.
- `tool.returned` → `runtime.tool_returned`: It is the return that pairs with `runtime.tool_called`; the old name hid the same distinction from `agent.tool_call`.

## No longer written

- `mailbox.unread`: This version does not write it; unread mail is the posted mail minus the delivered mail (`mail.posted`, `mail.delivered`, FR-C-3). A log that holds it was written by an earlier version and is not opened (A-41).

## `session.created`

A session was created.

Fields:

- `workspace (optional)`
- `agentKind (optional)`
- `title (optional)`
- `gitRepository (optional)`
- `branch (optional)`
- `limits (optional)`
- `unmanaged (optional)`
- `unmanagedReason (optional)`
- `profileHash (optional)`

## `session.state_changed`

The state of the session changed.

Fields:

- `state`
- `error (optional)`
- `reason (optional)`
- `code (optional)`

## `session.limits_changed`

The limits of the session changed.

Fields:

- `limits (optional)`

## `session.paused`

A limit of the session was reached and its turns stopped.

Fields:

- `reason (optional)`
- `summary (optional)`
- `channel (optional)`
- `usage (optional)`
- `limits (optional)`

## `session.resumed`

A paused session went back to idle.

Fields:

- `reason (optional)`

## `agent.spawned`

An agent was admitted to the tree.

Fields:

- `kind (optional)`
- `name (optional)`
- `worktree (optional)`

## `agent.status_changed`

The state of an agent changed.

Fields:

- `status (optional)`
- `reason (optional)`

## `agent.message`

A complete message of an agent, or the update that carried it.

The payload is a record of the fields the event carries.

## `agent.message.delta`

A fragment of an agent's reply.

The payload is a record of the fields the event carries.

## `agent.thought`

A thought of an agent.

The payload is a record of the fields the event carries.

## `agent.tool_call`

A tool call of an agent and its updates.

The payload is a record of the fields the event carries.

## `agent.plan`

The plan of an agent and its updates.

The payload is a record of the fields the event carries.

## `agent.usage`

The usage an agent reported.

The payload is a record of the fields the event carries.

## `agent.inner_subagent`

The sub-tasks of an agent.

The payload is a record of the fields the event carries.

## `agent.other`

An update of the protocol of any other kind.

The payload is a record of the fields the event carries.

## `agent.unmanaged`

An agent cannot be governed by the permission rules.

Fields:

- `reason`

## `agent.started`

A process of an agent completed the handshake.

Fields:

- `protocolVersion (optional)`
- `agentInfo (optional)`
- `authRequired (optional)`
- `resumed (optional)`

## `agent.session_loaded`

An ACP session of an agent was loaded again.

Fields:

- `acpSessionId`

## `agent.worktree_changed`

A worktree of an agent was created, kept or removed.

Fields:

- `action (optional)`
- `branch (optional)`
- `path (optional)`
- `startCommit (optional)`
- `changedFiles (optional)`
- `removed (optional)`
- `reason (optional)`

## `agent.ask_first_applied`

The ask-before-executing mode of an agent was applied.

Fields:

- `asked (optional)`
- `applied (optional)`
- `verified (optional)`
- `reason (optional)`

## `agent.turn_ended`

A turn of an agent ended.

Fields:

- `status`
- `reason (optional)`

## `agent.worktree_handoff`

A worktree agent ended a turn and handed its work over.

Fields:

- `branch`
- `path`
- `files`

## `agent.resumed`

The root of an interrupted session was resumed.

Fields:

- `mode`

## `agent.unloaded`

An idle agent process was unloaded.

Fields:

- `reason`

## `agent.prompt.opening`

The opening prompt given to an agent when its process starts.

Fields:

- `text`

## `agent.prompt.sent`

An input the runtime sent to an agent, with its whole text and the mail it carried.

Fields:

- `text`
- `reason`
- `mail (optional)`
- `cause (optional)`

## `agent.prompt.returned`

Why an input the runtime sent to an agent ended.

Fields:

- `reason`
- `status (optional)`
- `cause (optional)`

## `agent.turn_started`

A turn of an agent started, with the reason it started.

Fields:

- `reason`
- `cause (optional)`

## `agent.exited`

The process of an agent exited, with what is known about it.

Fields:

- `reason`
- `code (optional)`
- `signal (optional)`

## `mail.posted`

A piece of mail was put into a mailbox.

Fields:

- `recipient`
- `kind`
- `id (optional)`
- `payload (optional)`
- `atBoundary`
- `wakes`
- `reason`
- `cause (optional)`

## `mail.delivered`

The mail of a mailbox was taken by its owner.

Fields:

- `recipient`
- `mail`
- `cause (optional)`

## `mail.woken`

An idle agent started a turn because of a piece of mail.

Fields:

- `recipient`
- `reason`
- `kind (optional)`
- `cause (optional)`

## `daemon.started`

The daemon started and read the sessions again.

Fields:

- `pid (optional)`
- `recovered (optional)`

## `daemon.stopped`

The daemon stopped the sessions.

Fields:

- `reason`

## `daemon.leftover_killed`

A process a previous daemon left behind was killed.

Fields:

- `pid (optional)`
- `pgid (optional)`

## `board.channel_created`

A channel was created on the message board.

Fields:

- `name (optional)`
- `createdAt (optional)`
- `default (optional)`

## `board.post_created`

A post was written on the message board.

Fields:

- `post (optional)`
- `channel (optional)`
- `thread (optional)`
- `author (optional)`
- `time (optional)`
- `body (optional)`
- `mentions (optional)`
- `system (optional)`
- `sourceSeq (optional)`

## `board.subscribed`

An agent subscribed to a channel or a thread.

Fields:

- `channel (optional)`
- `thread (optional)`

## `board.unsubscribed`

An agent unsubscribed from a channel or a thread.

Fields:

- `channel (optional)`
- `thread (optional)`

## `runtime.effect_failed`

A side effect failed: which effect, for whom, and why (D-38). The kind is a string, so a fifth effect needs no new event.

Fields:

- `effect`
- `target`
- `reason`

## `runtime.tool_called`

A collaboration tool the runtime owns was called by an agent (S-12; distinct from the agent's own tool call, `agent.tool_call`).

Fields:

- `tool`
- `arguments`

## `runtime.tool_returned`

A collaboration tool the runtime owns returned to its caller (S-12).

Fields:

- `tool`
- `result (optional)`
- `errorCode (optional)`
- `isError`
- `cause (optional)`

## `message.user`

The user sent a message to an agent.

Fields:

- `target`
- `text`
- `from`

## `message.sent`

An agent sent a message or a task to another agent.

Fields:

- `from`
- `to`
- `text`
- `via`

## `permission.requested`

An agent asked for a permission.

Fields:

- `title`
- `kind`
- `toolCallId (optional)`
- `rawInput (optional)`
- `pending (optional)`
- `pendingId (optional)`
- `sessionId (optional)`
- `description (optional)`
- `context (optional)`
- `options (optional)`
- `rule (optional)`
- `cause (optional)`

## `permission.decided`

A permission request was decided.

Fields:

- `requestId (optional)`
- `rule (optional)`
- `option (optional)`
- `answer (optional)`
- `reason (optional)`
- `decidedBy`
- `cause (optional)`

## `question.requested`

An agent asked a question.

Fields:

- `message`
- `mode`
- `requestedSchema (optional)`
- `pending (optional)`
- `pendingId (optional)`
- `sessionId (optional)`
- `title (optional)`
- `description (optional)`
- `context (optional)`
- `fields (optional)`
- `rule (optional)`
- `cause (optional)`

## `question.decided`

A question of an agent was decided.

Fields:

- `requestId (optional)`
- `action`
- `content (optional)`
- `reason (optional)`
- `decidedBy`
- `cause (optional)`
