import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { renderEventsDoc } from "./doc.js";
import { EVENT_SCHEMAS } from "./registry.js";

describe("the generated event reference", () => {
  it("is the renderer's output, so the file cannot drift", () => {
    const file = path.join(process.cwd(), "docs", "events.md");
    expect(readFileSync(file, "utf-8")).toBe(renderEventsDoc());
  });

  it("names every event of the registry", () => {
    const doc = renderEventsDoc();
    for (const name of Object.keys(EVENT_SCHEMAS)) {
      expect(doc).toContain(`## \`${name}\``);
    }
  });

  it("describes every event of the registry", () => {
    for (const [name, schema] of Object.entries(EVENT_SCHEMAS)) {
      expect(
        typeof schema.description === "string" && schema.description.length > 0,
        `${name} has no description`,
      ).toBe(true);
    }
  });
});
