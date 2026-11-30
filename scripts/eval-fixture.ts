/**
 * Scrubs a recorded trajectory before it is kept as a fixture (design S-7).
 *
 * The script reads a `trajectory.jsonl`, replaces this machine's home
 * directory, user name and the run's workspace with placeholders, and writes
 * the result to the output file the caller names. It refuses to overwrite an
 * existing file. Run it with `npm run eval:fixture -- <input> <output>`.
 *
 * @file Scrub a recorded trajectory into an evaluation fixture.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { machineReplacements, scrubTrajectory } from "../src/eval/sanitize.js";

/**
 * Reads the workspace the run recorded in its first event.
 *
 * @param text - The trajectory as JSON Lines.
 * @returns The workspace of the first event.
 * @throws Error when the first event carries no workspace.
 */
function workspaceOf(text: string): string {
  const line = text.split("\n").find((entry) => entry.trim().length > 0);
  if (line === undefined) throw new Error("The trajectory is empty.");
  const event = JSON.parse(line) as { data?: { workspace?: unknown } };
  const workspace = event.data?.workspace;
  if (typeof workspace !== "string" || workspace.length === 0) {
    throw new Error("The first event carries no workspace.");
  }
  return workspace;
}

const [input, output] = process.argv.slice(2);
if (input === undefined || output === undefined) {
  throw new Error(
    "Usage: npm run eval:fixture -- <trajectory.jsonl> <output.jsonl>",
  );
}
if (existsSync(output)) {
  throw new Error(`Refusing to overwrite the existing file ${output}.`);
}
const text = readFileSync(input, "utf-8");
const workspace = workspaceOf(text);
const scrubbed = scrubTrajectory(text, {
  ...machineReplacements(),
  [workspace]: "<workspace>",
});
writeFileSync(output, scrubbed, { flag: "wx" });
console.log(`[wagvobot] eval fixture written: ${output}`);
