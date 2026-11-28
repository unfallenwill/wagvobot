/**
 * Runtime configuration for the wagvobot scaffold.
 *
 * Every value can be overridden by an environment variable or by a CLI flag.
 * The defaults are deliberately conservative: the server binds to the loopback
 * interface only, and the configuration directory, which holds the
 * configuration file and the runtime state (pid file, sessions, log file),
 * lives inside the home directory of the user, wherever the service is
 * started from.
 *
 * @file Runtime configuration of the wagvobot MCP server.
 */
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Loopback only. Exposure on other interfaces is not authorised by default. */
export const DEFAULT_HOST = "127.0.0.1";

/** Default TCP port of the MCP endpoint. */
export const DEFAULT_PORT = 3001;

/** Default HTTP path of the MCP endpoint. */
export const DEFAULT_PATH = "/mcp";

/** Name of the default configuration directory, inside the home directory of the user. */
export const DEFAULT_CONFIG_DIR_NAME = ".wagvobot";

/** Effective runtime configuration of the wagvobot server. */
export interface WagvobotConfig {
  /** Interface the HTTP server binds to. */
  host: string;
  /** TCP port of the HTTP server. */
  port: number;
  /** HTTP path of the MCP Streamable HTTP endpoint. */
  path: string;
  /** Directory holding the configuration file, the pid file and the log file. */
  configDir: string;
  /** Full URL of the MCP endpoint. */
  url: string;
}

/** Overrides that take precedence over the environment and the defaults. */
export interface ConfigOverrides {
  host?: string;
  port?: string | number;
  path?: string;
  configDir?: string;
}

/**
 * Absolute path of the project root.
 *
 * Works both when the TypeScript sources are executed through `tsx`
 * (`<root>/src/config.ts`) and when they are compiled to JavaScript
 * (`<root>/dist/config.js`): in both cases the module lives one level below
 * the project root.
 *
 * @returns The absolute path of the project root.
 */
export function projectRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
}

/**
 * Default configuration directory: `<home directory>/.wagvobot`.
 *
 * It holds `config.json` next to the runtime state (sessions, logs, the pid
 * file). It depends neither on the project root nor on the working directory
 * the service is started from, so one user has one configuration directory.
 *
 * @returns The absolute path of the default configuration directory.
 */
export function defaultConfigDir(): string {
  return path.join(os.homedir(), DEFAULT_CONFIG_DIR_NAME);
}

/**
 * Builds the public URL of the MCP endpoint.
 *
 * @param host - The interface the server binds to. An IPv6 host is wrapped in
 *   brackets, so that the URL stays valid.
 * @param port - The TCP port of the endpoint.
 * @param urlPath - The HTTP path of the endpoint.
 * @returns The URL of the MCP endpoint.
 */
export function endpointUrl(
  host: string,
  port: number,
  urlPath: string,
): string {
  const displayHost = host.includes(":") ? `[${host}]` : host;
  return `http://${displayHost}:${port}${urlPath}`;
}

/**
 * The first candidate that is defined, or the fallback.
 *
 * The candidates are given in the order of their precedence, so the first one
 * that is defined wins.
 *
 * @param fallback - The value that is used when no candidate is defined.
 * @param candidates - The values, most specific first.
 * @returns The first candidate that is defined, or the fallback.
 * @template T - The type of the value that is picked.
 */
function firstDefined<T>(fallback: T, ...candidates: Array<T | undefined>): T {
  for (const candidate of candidates) {
    if (candidate !== undefined) {
      return candidate;
    }
  }
  return fallback;
}

/**
 * Turns a raw port value into a TCP port number.
 *
 * @param rawPort - The port as it was configured, as a string or a number.
 * @returns The port number.
 * @throws Error when the value is not an integer between 1 and 65535.
 */
function parsePort(rawPort: string | number): number {
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      `Invalid port: ${String(rawPort)} (expected an integer between 1 and 65535)`,
    );
  }
  return port;
}

/**
 * Checks that the HTTP path of the endpoint is usable.
 *
 * @param urlPath - The path the endpoint is served under.
 * @throws Error when the path does not start with a slash.
 */
function assertPath(urlPath: string): void {
  if (!urlPath.startsWith("/")) {
    throw new Error(`Invalid path: ${urlPath} (must start with "/")`);
  }
}

/**
 * Resolves the effective configuration.
 *
 * The precedence is CLI flag, then environment variable, then built-in
 * default.
 *
 * @param overrides - The values that come from the command line.
 * @returns The configuration the server and the daemon work with.
 * @throws Error when the port is not an integer between 1 and 65535, or when
 *   the HTTP path does not start with a slash.
 */
export function resolveConfig(overrides: ConfigOverrides = {}): WagvobotConfig {
  const host = firstDefined(
    DEFAULT_HOST,
    overrides.host,
    process.env.WAGVOBOT_HOST,
  );
  const rawPort = firstDefined<string | number>(
    DEFAULT_PORT,
    overrides.port,
    process.env.WAGVOBOT_PORT,
  );
  const port = parsePort(rawPort);
  const urlPath = firstDefined(
    DEFAULT_PATH,
    overrides.path,
    process.env.WAGVOBOT_PATH,
  );
  assertPath(urlPath);
  const configDir = firstDefined(
    defaultConfigDir(),
    overrides.configDir,
    process.env.WAGVOBOT_CONFIG_DIR,
  );

  return {
    host,
    port,
    path: urlPath,
    configDir: path.resolve(configDir),
    url: endpointUrl(host, port, urlPath),
  };
}

/**
 * True when the given module URL is the process entry point.
 *
 * Used to let `src/main.ts` be both a library (imported by the CLI) and a
 * runnable entry point (`tsx src/main.ts`).
 *
 * @param metaUrl - The module URL of the caller, usually `import.meta.url`.
 * @returns Whether the module is the one the process was started with.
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

/**
 * Temporary directory of the current OS, used as a fallback log location.
 *
 * @returns The path of the temporary directory.
 */
export function osTempDir(): string {
  return os.tmpdir();
}
