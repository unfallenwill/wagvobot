/**
 * Runtime configuration for the wagvobot scaffold.
 *
 * Every value can be overridden by an environment variable or by a CLI flag.
 * The defaults are deliberately conservative: the server binds to the loopback
 * interface only, and the runtime state (pid file / log file) lives inside the
 * project directory.
 */
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Loopback only. Exposure on other interfaces is not authorised by default. */
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 3001;
export const DEFAULT_PATH = "/mcp";
/** Runtime state directory, relative to the project root. */
export const DEFAULT_STATE_DIR_NAME = ".wagvobot";

export interface WagvobotConfig {
  /** Interface the HTTP server binds to. */
  host: string;
  /** TCP port of the HTTP server. */
  port: number;
  /** HTTP path of the MCP Streamable HTTP endpoint. */
  path: string;
  /** Directory holding the pid file and the log file. */
  stateDir: string;
  /** Full URL of the MCP endpoint. */
  url: string;
}

export interface ConfigOverrides {
  host?: string;
  port?: string | number;
  path?: string;
  stateDir?: string;
}

/**
 * Absolute path of the project root.
 *
 * Works both when the TypeScript sources are executed through `tsx`
 * (`<root>/src/config.ts`) and when they are compiled to JavaScript
 * (`<root>/dist/config.js`): in both cases the module lives one level below
 * the project root.
 */
export function projectRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

/** Default runtime state directory: `<project root>/.wagvobot`. */
export function defaultStateDir(): string {
  return path.join(projectRoot(), DEFAULT_STATE_DIR_NAME);
}

/** Builds the public URL of the MCP endpoint. */
export function endpointUrl(host: string, port: number, urlPath: string): string {
  const displayHost = host.includes(":") ? `[${host}]` : host;
  return `http://${displayHost}:${port}${urlPath}`;
}

/**
 * Resolves the effective configuration.
 *
 * Precedence: CLI flag > environment variable > built-in default.
 */
export function resolveConfig(overrides: ConfigOverrides = {}): WagvobotConfig {
  const host = overrides.host ?? process.env.WAGVOBOT_HOST ?? DEFAULT_HOST;
  const rawPort = overrides.port ?? process.env.WAGVOBOT_PORT ?? DEFAULT_PORT;
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port: ${String(rawPort)} (expected an integer between 1 and 65535)`);
  }
  const urlPath = overrides.path ?? process.env.WAGVOBOT_PATH ?? DEFAULT_PATH;
  if (!urlPath.startsWith("/")) {
    throw new Error(`Invalid path: ${urlPath} (must start with "/")`);
  }
  const stateDir = overrides.stateDir ?? process.env.WAGVOBOT_STATE_DIR ?? defaultStateDir();

  return {
    host,
    port,
    path: urlPath,
    stateDir: path.resolve(stateDir),
    url: endpointUrl(host, port, urlPath),
  };
}

/**
 * True when the given module URL is the process entry point.
 *
 * Used to let `src/main.ts` be both a library (imported by the CLI) and a
 * runnable entry point (`tsx src/main.ts`).
 */
export function isEntryModule(metaUrl: string): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return path.resolve(entry) === fileURLToPath(metaUrl);
  } catch {
    return false;
  }
}

/** Temporary directory of the current OS, used as a fallback log location. */
export function osTempDir(): string {
  return os.tmpdir();
}
