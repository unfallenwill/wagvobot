/**
 * The lookup of an executable on the PATH.
 *
 * The runtime never runs a login command and never reads the sign-in state of
 * an agent; the only thing it looks for is the executable of the launch
 * command, so that it can tell the user which agents are installed.
 *
 * @file The lookup of an executable on the PATH.
 */
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";

/**
 * Whether a path is a file that can be executed.
 *
 * @param path - The path to look at.
 * @param platform - The platform the check runs on.
 * @returns Whether the path is an executable file.
 */
export function isExecutableFile(
  path: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  try {
    if (!statSync(path).isFile()) return false;
    if (platform !== "win32") accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * The extensions Windows uses for executables.
 *
 * @param env - The environment to read PATHEXT from.
 * @param platform - The platform the lookup runs on.
 * @returns The extensions, with the leading dot.
 */
export function executableExtensions(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== "win32") return [""];
  const declared = env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM";
  return declared
    .split(";")
    .filter(Boolean)
    .map((extension) =>
      extension.startsWith(".") ? extension : `.${extension}`,
    );
}

/**
 * Finds an executable on the PATH.
 *
 * A name that carries a path separator is looked up as a path, not on the
 * PATH, so that a launch command may point at a file of its own.
 *
 * @param name - The name of the executable to look for.
 * @param env - The environment that holds the PATH to search.
 * @param platform - The platform the lookup runs on.
 * @returns The absolute path of the executable, or null when it is not found.
 */
export function findExecutable(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (!name) return null;
  if (name.includes("/") || name.includes("\\")) {
    return findByPath(name, platform);
  }
  return findOnPath(name, env, platform);
}

/**
 * Looks a name that carries a separator up as a path.
 *
 * @param name - The name to look up.
 * @param platform - The platform the lookup runs on.
 * @returns The absolute path of the executable, or null when it is not found.
 */
function findByPath(name: string, platform: NodeJS.Platform): string | null {
  const direct = resolve(name);
  return isExecutableFile(direct, platform) ? direct : null;
}

/**
 * Looks a name up in the directories of the PATH.
 *
 * @param name - The name to look up.
 * @param env - The environment that holds the PATH to search.
 * @param platform - The platform the lookup runs on.
 * @returns The absolute path of the executable, or null when it is not found.
 */
function findOnPath(
  name: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): string | null {
  const directories = String(env.PATH ?? "")
    .split(delimiter)
    .filter(Boolean);
  const extensions = executableExtensions(env, platform);
  for (const directory of directories) {
    for (const extension of extensions) {
      const candidate = join(directory, name + extension);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}
