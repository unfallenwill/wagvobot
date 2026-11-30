/**
 * The scrubbing of a recorded trajectory before it is kept (design S-7).
 *
 * A trajectory recorded on a machine carries that machine in it: the user
 * name in the output of a directory listing, the home directory, the
 * temporary paths of the run. A fixture kept in the repository must not. The
 * scrubbing replaces every such literal with a placeholder. It works on the
 * text and never changes the structure of the events.
 *
 * @file The scrubbing of a recorded trajectory before it is kept.
 */
import { homedir, userInfo } from "node:os";

/**
 * What each literal of a machine is replaced with.
 */
export type ScrubReplacements = Readonly<Record<string, string>>;

/**
 * The name of the account the code runs under, when it can be read.
 *
 * @returns The user name, or an empty string when the system does not know
 *   it.
 */
function userName(): string {
  try {
    return userInfo().username;
  } catch {
    return "";
  }
}

/**
 * The replacements for the machine the code runs on.
 *
 * The home directory becomes `~` and the user name becomes `user`. A home
 * directory of `/` is left out: replacing it would break every path.
 *
 * @returns The replacements of this machine.
 */
export function machineReplacements(): ScrubReplacements {
  const home = homedir();
  const user = userName();
  return {
    ...(home.length > 1 ? { [home]: "~" } : {}),
    ...(user.length > 0 ? { [user]: "user" } : {}),
  };
}

/**
 * The literals to replace, the longest first.
 *
 * @param replacements - What each literal becomes.
 * @returns The literals that are not empty, longest first.
 */
function literalsOf(replacements: ScrubReplacements): string[] {
  return Object.keys(replacements)
    .filter((literal) => literal.length > 0)
    .sort((left, right) => right.length - left.length);
}

/**
 * Replaces every literal of the machine with its placeholder.
 *
 * The longest literal goes first, so that a path is not cut short by a
 * shorter literal it contains.
 *
 * @param text - The trajectory as JSON Lines.
 * @param replacements - What each literal becomes.
 * @returns The trajectory without those literals.
 */
export function scrubTrajectory(
  text: string,
  replacements: ScrubReplacements,
): string {
  let scrubbed = text;
  for (const literal of literalsOf(replacements)) {
    const placeholder = replacements[literal] ?? literal;
    scrubbed = scrubbed.split(literal).join(placeholder);
  }
  return scrubbed;
}

/**
 * The literals of the machine that a trajectory still carries.
 *
 * @param text - The trajectory as JSON Lines.
 * @param replacements - The literals looked for.
 * @returns The literals found, the longest first.
 */
export function carriedLiterals(
  text: string,
  replacements: ScrubReplacements,
): string[] {
  return literalsOf(replacements).filter((literal) => text.includes(literal));
}
