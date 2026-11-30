/**
 * The generated reference of the event registry (FR-K-9).
 *
 * The reference is rendered from {@link EVENT_SCHEMAS}: the name, the
 * description and the fields of every event come from the registry itself, so
 * that the document cannot drift from the schemas. `npm run events:md` writes
 * it to `docs/events.md`, and a test pins the file to this renderer.
 *
 * @file The generated reference of the event registry.
 */
import { EVENT_SCHEMAS } from "./registry.js";

/**
 * The events renamed once in S-12 (A-40), with why the old name fell short.
 *
 * The test is Main's: a name says what happened and is not confusable with
 * another event. The reference renders this table, so the mapping cannot
 * drift from the registry either.
 */
export const EVENT_RENAMES: readonly {
  /** The name the event had before S-12. */
  readonly old: string;
  /** The name the event has now. */
  readonly now: string;
  /** Why the old name failed the test. */
  readonly why: string;
}[] = [
  {
    old: "session.state",
    now: "session.state_changed",
    why: "It records a change of the session state; the old name was the state itself.",
  },
  {
    old: "session.limits",
    now: "session.limits_changed",
    why: "It records a change of the session limits; the old name was the object itself.",
  },
  {
    old: "agent.status",
    now: "agent.status_changed",
    why: "It records every change of an agent's state; the old name was the state itself.",
  },
  {
    old: "agent.worktree",
    now: "agent.worktree_changed",
    why: "One event covers created, kept and removed; the `action` field says which, so the name says the worktree changed.",
  },
  {
    old: "agent.ask_first",
    now: "agent.ask_first_applied",
    why: "It records that the ask-before-executing mode was applied; the old name was the mode itself.",
  },
  {
    old: "tool.called",
    now: "runtime.tool_called",
    why: "It is the runtime's collaboration tool call; the old name was confusable with the agent's own tool call (`agent.tool_call`), the distinction the evaluation depends on.",
  },
  {
    old: "tool.returned",
    now: "runtime.tool_returned",
    why: "It is the return that pairs with `runtime.tool_called`; the old name hid the same distinction from `agent.tool_call`.",
  },
];

/**
 * The events an earlier version wrote and this one no longer does.
 *
 * The reference names them so that the registry, which no longer has them,
 * still explains what a log that holds one means.
 */
export const EARLIER_RECORDS: readonly {
  /** The name the earlier version wrote. */
  readonly name: string;
  /** Why this version does not write it, and what such a log is. */
  readonly why: string;
}[] = [
  {
    name: "mailbox.unread",
    why: "This version does not write it; unread mail is the posted mail minus the delivered mail (`mail.posted`, `mail.delivered`, FR-C-3). A log that holds it was written by an earlier version and is not opened (A-41).",
  },
];

/**
 * The part of a schema the reference reads.
 */
interface DescribedSchema {
  /** What the schema records. */
  readonly description: string;
  /** The fields of an object schema. */
  readonly shape?: Record<string, FieldSchema>;
}

/**
 * The part of a field schema the reference reads.
 */
interface FieldSchema {
  /**
   * Whether a missing value is accepted.
   *
   * @param value - The value to check.
   * @returns Whether the schema accepts the value.
   */
  safeParse(value: unknown): { readonly success: boolean };
}

/**
 * Renders `docs/events.md` from the registry.
 *
 * @returns The Markdown text of the reference.
 */
export function renderEventsDoc(): string {
  const lines: string[] = [
    "# The event registry",
    "",
    "<!-- Generated from src/runtime/kernel/events/registry.ts by",
    "npm run events:md. Do not edit by hand. -->",
    "",
    "Every event of a session log is one of the names below. Each name has a",
    "zod schema; the type of the event data is inferred from it, and",
    "`EventLog.append` accepts only these names.",
    "",
    "## Renamed in S-12",
    "",
    "The names below were settled once, in S-12 (A-40): a name says what",
    "happened and is not confusable with another event. The event set and the",
    "payloads did not change.",
    "",
  ];
  for (const rename of EVENT_RENAMES) {
    lines.push(`- \`${rename.old}\` → \`${rename.now}\`: ${rename.why}`);
  }
  lines.push("");
  lines.push("## No longer written", "");
  for (const record of EARLIER_RECORDS) {
    lines.push(`- \`${record.name}\`: ${record.why}`);
  }
  lines.push("");
  for (const [name, schema] of Object.entries(EVENT_SCHEMAS)) {
    lines.push(`## \`${name}\``, "");
    const described = schema as DescribedSchema;
    lines.push(described.description, "");
    const fields = fieldsOf(described);
    if (fields.length === 0) {
      lines.push(
        "The payload is a record of the fields the event carries.",
        "",
      );
    } else {
      lines.push("Fields:", "");
      for (const field of fields) lines.push(`- \`${field}\``);
      lines.push("");
    }
  }
  return lines.join("\n");
}

/**
 * The fields of an object schema, marking the ones a missing value satisfies.
 *
 * @param schema - The schema of one event.
 * @returns The names of the fields, each marked when it is optional.
 */
function fieldsOf(schema: DescribedSchema): string[] {
  const shape = schema.shape;
  if (!shape) return [];
  return Object.entries(shape).map(([name, field]) =>
    field.safeParse(undefined).success ? `${name} (optional)` : name,
  );
}
