import { readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  carriedLiterals,
  machineReplacements,
  scrubTrajectory,
} from "./sanitize.js";

/** The fixture recorded from the real run and kept in the repository. */
const FIXTURE = fileURLToPath(
  new URL("./fixtures/failing-test/trajectory.jsonl", import.meta.url),
);

/**
 * The user name of this machine, or an empty string when it cannot be read.
 *
 * @returns The user name.
 */
function userOfThisMachine(): string {
  try {
    return userInfo().username;
  } catch {
    return "";
  }
}

describe("the scrubbing of a recorded trajectory", () => {
  it("replaces the home directory and the user name on every line", () => {
    const text = [
      '{"seq":1,"type":"session.created","data":{"workspace":"/home/ada/task"}}',
      '{"seq":2,"type":"agent.tool_call","data":{"output":"drwxr-xr-x ada ada task"}}',
    ].join("\n");
    const scrubbed = scrubTrajectory(text, {
      "/home/ada": "~",
      ada: "user",
    });
    expect(scrubbed).toBe(
      '{"seq":1,"type":"session.created","data":{"workspace":"~/task"}}\n' +
        '{"seq":2,"type":"agent.tool_call","data":{"output":"drwxr-xr-x user user task"}}',
    );
    expect(JSON.parse(scrubbed.split("\n")[0] ?? "")).toMatchObject({
      data: { workspace: "~/task" },
    });
  });

  it("replaces the longest literal first", () => {
    const scrubbed = scrubTrajectory("/run/task/file /run/other", {
      "/run": "<run>",
      "/run/task": "<workspace>",
    });
    expect(scrubbed).toBe("<workspace>/file <run>/other");
  });

  it("takes a literal as text, not as a pattern", () => {
    const scrubbed = scrubTrajectory("a.b axb $1 [c]", {
      "a.b": "X",
      $1: "Y",
      "[c]": "Z",
    });
    expect(scrubbed).toBe("X axb Y Z");
  });

  it("leaves the text alone when a literal is empty", () => {
    expect(scrubTrajectory("abc", { "": "X", b: "Y" })).toBe("aYc");
    expect(scrubTrajectory("abc", {})).toBe("abc");
  });

  it("names the literals a trajectory still carries, the longest first", () => {
    const replacements = { "/home/ada": "~", ada: "user", "/tmp": "<tmp>" };
    expect(carriedLiterals("ada /home/ada", replacements)).toEqual([
      "/home/ada",
      "ada",
    ]);
    expect(carriedLiterals("nothing here", replacements)).toEqual([]);
  });

  it("gives this machine a home directory and a user name to look for", () => {
    const replacements = machineReplacements();
    if (homedir().length > 1) {
      expect(replacements[homedir()]).toBe("~");
    }
    const user = userOfThisMachine();
    if (user.length > 0) {
      expect(replacements[user]).toBe("user");
    }
  });

  it("leaves the fixture kept in the repository without the marks of this machine", () => {
    // The root of the agent tree is called /root and the placeholder for a
    // user name is `user`: a machine whose user has either name cannot be
    // looked for by its user name.
    const reserved = ["root", "user"];
    const replacements = machineReplacements();
    const lookedFor = reserved.includes(userOfThisMachine())
      ? Object.fromEntries(
          Object.entries(replacements).filter(
            ([literal]) => literal !== userOfThisMachine(),
          ),
        )
      : replacements;
    expect(carriedLiterals(readFileSync(FIXTURE, "utf-8"), lookedFor)).toEqual(
      [],
    );
  });
});
