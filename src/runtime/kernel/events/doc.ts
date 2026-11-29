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
  ];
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
