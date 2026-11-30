/**
 * Fails when the runtime reads the system time, sets a timer or takes random
 * numbers without going through its ports (design S-3).
 *
 * The scan covers the kernel and the runtime's production code. The default
 * implementations of the ports live in `src/runtime/port-defaults/` and are
 * the one directory excluded besides the categories that are not the
 * runtime's production decision code: the test files, the probe subsystem
 * (out of scope for the refactor, design section 2) and the test-only helpers
 * under `src/runtime/testing/`.
 *
 * Run it with `npm run check:system-apis`; it is part of `npm run gate`.
 *
 * @file The direct system-time, timer and random check.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");

/** The directory the scan starts from. */
const SCANNED_ROOT = "src/runtime";

/** The categories that are not the runtime's production decision code. */
const EXCLUDED = [
  /\.test\.ts$/,
  /^src\/runtime\/probe\//,
  /^src\/runtime\/testing\//,
  /^src\/runtime\/port-defaults\//,
];

/** The patterns that must not appear in the scanned set. */
const PATTERNS = [
  "new Date(",
  "Date.now(",
  "setTimeout(",
  "setInterval(",
  "randomUUID(",
  "randomBytes(",
];

/**
 * Whether a path belongs to the scanned set.
 *
 * @param relative - The path of the file, relative to the repository root.
 * @returns Whether the file is scanned.
 */
function included(relative) {
  if (!relative.endsWith(".ts")) return false;
  return !EXCLUDED.some((pattern) => pattern.test(relative));
}

/**
 * Lists the files of a directory, deepest first.
 *
 * @param directory - The directory to walk.
 * @returns The paths, relative to the repository root.
 */
function walk(directory) {
  const found = [];
  for (const entry of readdirSync(path.join(ROOT, directory), {
    withFileTypes: true,
  })) {
    const relative = path.posix.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...walk(relative));
    else found.push(relative);
  }
  return found;
}

const files = walk(SCANNED_ROOT).filter(included).sort();
const hits = [];
for (const file of files) {
  const lines = readFileSync(path.join(ROOT, file), "utf-8").split("\n");
  lines.forEach((line, index) => {
    for (const pattern of PATTERNS) {
      if (line.includes(pattern)) {
        hits.push(`${file}:${index + 1}: ${pattern}`);
      }
    }
  });
}

if (hits.length > 0) {
  console.error(
    "The runtime must reach the system through its ports (design S-3):",
  );
  for (const hit of hits) console.error(`  ${hit}`);
  console.error(`Checked ${files.length} file(s); ${hits.length} hit(s).`);
  process.exit(1);
}

console.log(
  `Checked ${files.length} runtime file(s); no direct system time, timer or random use.`,
);
