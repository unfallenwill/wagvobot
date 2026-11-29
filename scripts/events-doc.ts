/**
 * Writes `docs/events.md` from the event registry (FR-K-9).
 *
 * The renderer lives in the kernel, where a test pins its output; this entry
 * only writes that output to the file. Run it with `npm run events:md`.
 *
 * @file Writes the generated event reference.
 */
import { writeFileSync } from "node:fs";
import path from "node:path";
import { renderEventsDoc } from "../src/runtime/kernel/events/doc.js";

const target = path.join(process.cwd(), "docs", "events.md");
writeFileSync(target, renderEventsDoc());
