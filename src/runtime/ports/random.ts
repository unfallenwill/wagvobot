/**
 * The random port (design S-3, FR-K-4).
 *
 * The tokens of the agents and the identifiers of the sessions are taken from
 * this port rather than from the system generator, so that a test can fix the
 * sequence and get the same trajectory every time.
 *
 * The interface is free of Node builtins: the default implementation uses the
 * `crypto` module and a test may use a fixed sequence.
 *
 * @file The random port.
 */

/**
 * The source of the random bytes and identifiers of the runtime.
 */
export interface RandomSource {
  /**
   * Takes random bytes.
   *
   * @param size - How many bytes to take.
   * @returns The bytes.
   */
  bytes(size: number): Uint8Array;

  /**
   * Takes a random universally unique identifier.
   *
   * @returns The identifier, in its canonical form.
   */
  uuid(): string;
}
