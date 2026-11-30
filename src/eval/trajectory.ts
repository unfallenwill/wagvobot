/**
 * The trajectory of one evaluation run (design S-4, FR-E-1, FR-K-9).
 *
 * The trajectory is the event log of the session, written as JSON Lines into
 * the evidence directory before the temporary state is removed. Keeping the
 * log itself, rather than a rendered form, is what makes the unattended
 * decisions and their decider readable afterwards.
 *
 * @file The trajectory of an evaluation run.
 */
import { writeFileSync } from "node:fs";
import type { EventRecord } from "../runtime/events.js";

/**
 * Writes the events of a session as JSON Lines.
 *
 * @param file - The file to write.
 * @param events - The events of the session, in order.
 */
export function writeTrajectory(
  file: string,
  events: readonly EventRecord[],
): void {
  const lines = events.map((event) => JSON.stringify(event));
  writeFileSync(file, lines.length === 0 ? "" : `${lines.join("\n")}\n`);
}
