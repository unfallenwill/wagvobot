/**
 * The tokens of the agents (FR-G-2).
 *
 * Every agent process receives a random token when it starts. The runtime
 * keeps the mapping from the token to the session and the canonical path, and
 * the endpoint on `/agent` takes the caller's identity from the token alone:
 * a tool argument can never change it.
 *
 * The token lives in memory only. It is never written to a log, to an event or
 * to a file, and it is invalidated when the agent closes (FR-G-2, NFR-8).
 *
 * @file The tokens of the agents.
 */
import { systemRandom } from "./port-defaults/index.js";
import type { RandomSource } from "./ports/random.js";

/**
 * Who a token belongs to.
 */
export interface TokenIdentity {
  /** The session the agent belongs to. */
  readonly sessionId: string;
  /** The canonical path of the agent. */
  readonly agentPath: string;
}

/**
 * The store of the tokens.
 */
export class TokenStore {
  /** The tokens that are in force, by their token. */
  readonly #tokens = new Map<string, TokenIdentity>();
  /** The source of the random bytes of a token. */
  readonly #random: RandomSource;

  /**
   * Builds the store.
   *
   * @param random - The source of the random bytes of a token.
   */
  constructor(random: RandomSource = systemRandom) {
    this.#random = random;
  }

  /**
   * Gives an agent a token.
   *
   * @param sessionId - The session the agent belongs to.
   * @param agentPath - The canonical path of the agent.
   * @returns The token. It is handed to the agent in an HTTP header or in an
   *   environment variable, never on the command line.
   */
  issue(sessionId: string, agentPath: string): string {
    const token = Buffer.from(this.#random.bytes(32)).toString("hex");
    this.#tokens.set(token, { sessionId, agentPath });
    return token;
  }

  /**
   * Finds out who a token belongs to.
   *
   * @param token - The token the caller presented.
   * @returns The identity, or null when the token is not in force.
   */
  resolve(token: string | undefined): TokenIdentity | null {
    if (!token) return null;
    return this.#tokens.get(token) ?? null;
  }

  /**
   * Makes a token void.
   *
   * @param token - The token to invalidate.
   */
  revoke(token: string): void {
    this.#tokens.delete(token);
  }

  /**
   * Makes the tokens of an agent void.
   *
   * @param agentPath - The canonical path of the agent.
   * @returns How many tokens were invalidated.
   */
  revokeAgent(agentPath: string): number {
    let count = 0;
    for (const [token, identity] of this.#tokens) {
      if (identity.agentPath !== agentPath) continue;
      this.#tokens.delete(token);
      count += 1;
    }
    return count;
  }

  /**
   * How many tokens are in force.
   *
   * @returns The number of tokens in the store.
   */
  get size(): number {
    return this.#tokens.size;
  }
}
