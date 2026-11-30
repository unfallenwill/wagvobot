/**
 * The system random source, the default implementation of the random port
 * (S-3).
 *
 * This is the only directory of the runtime where the system generator is used
 * directly. The tokens and the session identifiers reach it through the
 * {@link RandomSource} port.
 *
 * @file The system random source.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type { RandomSource } from "../ports/random.js";

/**
 * The random source the daemon and the existing tests use.
 *
 * The bytes come from `crypto.randomBytes` and the identifiers from
 * `crypto.randomUUID`.
 */
export const systemRandom: RandomSource = {
  bytes: (size) => randomBytes(size),
  uuid: () => randomUUID(),
};
