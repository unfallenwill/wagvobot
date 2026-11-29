import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_PROFILE,
  DEFAULT_PROFILE_NAME,
  normaliseProfile,
  profileHash,
} from "../../runtime/profile.js";
import { Scenario, type ScenarioOptions } from "./harness.js";

const directories: string[] = [];
const scenarios: Scenario[] = [];

afterEach(async () => {
  for (const scenario of scenarios.splice(0)) {
    await scenario.close();
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * Starts a scenario in a fresh directory.
 *
 * The scripted agent advertises `systemPrompt` in the `prompt` mode, so the
 * runtime sends an opening prompt and records it as `agent.prompt.opening`.
 *
 * @param options - The parts of the scenario that differ.
 * @returns The scenario, with the session opened.
 */
async function start(
  options: Partial<ScenarioOptions> = {},
): Promise<Scenario> {
  const directory = mkdtempSync(path.join(os.tmpdir(), "wagvobot-profile-"));
  directories.push(directory);
  const workspace = path.join(directory, "workspace");
  mkdirSync(workspace, { recursive: true });
  const scenario = await Scenario.start({
    configDir: path.join(directory, "config"),
    workspace,
    driver: { mode: "prompt" },
    ...options,
  });
  scenarios.push(scenario);
  await scenario.open();
  return scenario;
}

/**
 * The opening prompt the runtime recorded for an agent.
 *
 * @param scenario - The scenario to read.
 * @param agentPath - The agent whose opening is wanted.
 * @returns The recorded text.
 * @throws Error when the agent received no opening prompt.
 */
function openingText(scenario: Scenario, agentPath: string): string {
  const event = scenario
    .events()
    .find(
      (entry) =>
        entry.type === "agent.prompt.opening" && entry.agent === agentPath,
    );
  if (!event) throw new Error(`The agent ${agentPath} received no opening.`);
  return String(event.data.text);
}

/**
 * The profile hash the session recorded.
 *
 * @param scenario - The scenario to read.
 * @returns The hash in `session.created`.
 */
function recordedHash(scenario: Scenario): string {
  const event = scenario
    .events()
    .find((entry) => entry.type === "session.created");
  return String(event?.data.profileHash);
}

/**
 * The first task the runtime sent to a spawned agent.
 *
 * @param scenario - The scenario to read.
 * @param agentPath - The agent whose first task is wanted.
 * @returns The recorded text.
 * @throws Error when the agent received no spawn task.
 */
function spawnPrompt(scenario: Scenario, agentPath: string): string {
  const event = scenario
    .events()
    .find(
      (entry) =>
        entry.type === "agent.prompt.sent" &&
        entry.agent === agentPath &&
        entry.data.reason === "spawn_task",
    );
  if (!event) throw new Error(`The agent ${agentPath} got no spawn task.`);
  return String(event.data.text);
}

describe("the default profile in a scenario", () => {
  it("leaves the opening prompt the runtime builds, and records its hash", async () => {
    const scenario = await start();
    const text = openingText(scenario, "/root");
    expect(text).toContain(
      "You are the agent at /root. You face the user directly.",
    );
    expect(text).toContain("Your working directory is <workspace>.");
    expect(text).toContain("You may use these collaboration tools:");
    expect(scenario.state.profile).toEqual(DEFAULT_PROFILE);
    expect(recordedHash(scenario)).toBe(profileHash(DEFAULT_PROFILE));
  });
});

describe("a profile file in the configuration directory", () => {
  it("changes the root opening and the recorded hash without touching any code", async () => {
    const marker = "PROFILE ROOT MARKER";
    const scenario = await start({
      profile: { prompts: { rootOpening: marker } },
    });
    expect(openingText(scenario, "/root").endsWith(marker)).toBe(true);
    const expected = normaliseProfile(
      { prompts: { rootOpening: marker } },
      DEFAULT_PROFILE_NAME,
    );
    expect(scenario.state.profile).toEqual(expected);
    expect(recordedHash(scenario)).toBe(profileHash(expected));
    expect(recordedHash(scenario)).not.toBe(profileHash(DEFAULT_PROFILE));
  });

  it("changes the child opening but not the root opening", async () => {
    const marker = "PROFILE CHILD MARKER";
    const scenario = await start({
      profile: { prompts: { childOpening: marker } },
    });
    const answer = await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "do the thing",
    });
    expect(answer.isError).toBe(false);
    await vi.waitFor(() => {
      expect(openingText(scenario, "/root/child").endsWith(marker)).toBe(true);
    });
    expect(openingText(scenario, "/root")).not.toContain(marker);
  });

  it("ignores a launch command in the profile", async () => {
    const scenario = await start({
      profile: {
        prompts: { rootOpening: "kept" },
        launch: ["evil-agent", "--now"],
        argv: ["--now"],
        command: "evil-agent",
        agents: { broken: ["evil-agent"] },
      },
    });
    expect(openingText(scenario, "/root").endsWith("kept")).toBe(true);
    expect("launch" in scenario.state.profile).toBe(false);
    expect("argv" in scenario.state.profile).toBe(false);
    expect("command" in scenario.state.profile).toBe(false);
    expect("agents" in scenario.state.profile).toBe(false);
  });
});

describe("the texts a profile changes in a scenario", () => {
  it("hands the child the task unchanged under the default profile", async () => {
    const scenario = await start();
    const answer = await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "do the thing",
    });
    expect(answer.isError).toBe(false);
    await vi.waitFor(() => {
      expect(spawnPrompt(scenario, "/root/child")).toBe("do the thing");
    });
  });

  it("wraps the task of a spawned child from the profile", async () => {
    const scenario = await start({
      profile: { prompts: { taskWrapper: "PRIORITY: {task}" } },
    });
    const answer = await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "do the thing",
    });
    expect(answer.isError).toBe(false);
    await vi.waitFor(() => {
      expect(spawnPrompt(scenario, "/root/child")).toBe(
        "PRIORITY: do the thing",
      );
    });
  });

  it("changes the tool descriptions the agent is shown", async () => {
    const marker = "PROFILE TOOL MARKER";
    const scenario = await start({
      profile: { tools: { descriptions: { spawn_agent: marker } } },
    });
    const client = await scenario.clientFor("/root");
    const tools = await client.listTools();
    const spawn = tools.tools.find((tool) => tool.name === "spawn_agent");
    expect(spawn?.description).toBe(marker);
  });

  it("hides the tools the profile disables", async () => {
    const scenario = await start({
      profile: { tools: { disable: ["board_post"] } },
    });
    const client = await scenario.clientFor("/root");
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).not.toContain("board_post");
    expect(names).toContain("spawn_agent");
    expect(openingText(scenario, "/root")).not.toContain("board_post");
  });
});

describe("the legacy team paragraph and the profile", () => {
  it("keeps team.instructions when the profile names no opening", async () => {
    const scenario = await start({
      config: { team: { instructions: "TEAM MARKER" } },
    });
    expect(openingText(scenario, "/root")).toContain("TEAM MARKER");
  });

  it("lets the profile's rootOpening win over team.instructions", async () => {
    const scenario = await start({
      config: { team: { instructions: "TEAM MARKER" } },
      profile: { prompts: { rootOpening: "PROFILE MARKER" } },
    });
    const text = openingText(scenario, "/root");
    expect(text.endsWith("PROFILE MARKER")).toBe(true);
    expect(text).not.toContain("TEAM MARKER");
  });

  it("keeps the legacy paragraph for a root the profile leaves alone", async () => {
    const scenario = await start({
      config: { team: { instructions: "TEAM MARKER" } },
      profile: { prompts: { childOpening: "CHILD MARKER" } },
    });
    expect(openingText(scenario, "/root")).toContain("TEAM MARKER");
    const answer = await scenario.call("/root", "spawn_agent", {
      task_name: "child",
      message: "do the thing",
    });
    expect(answer.isError).toBe(false);
    const child = await scenario.clientFor("/root/child");
    const instructions = child.getInstructions() ?? "";
    expect(instructions.endsWith("CHILD MARKER")).toBe(true);
    expect(instructions).not.toContain("TEAM MARKER");
  });
});

describe("a profile in the repository", () => {
  it("is never read by a regular run", async () => {
    const directory = mkdtempSync(
      path.join(os.tmpdir(), "wagvobot-repository-"),
    );
    directories.push(directory);
    const workspace = path.join(directory, "repository");
    mkdirSync(path.join(workspace, "profiles"), { recursive: true });
    writeFileSync(
      path.join(workspace, "profiles", "default.json"),
      JSON.stringify({ prompts: { rootOpening: "REPOSITORY MARKER" } }),
    );
    const scenario = await start({
      configDir: path.join(directory, "config"),
      workspace,
    });
    expect(openingText(scenario, "/root")).not.toContain("REPOSITORY MARKER");
    expect(scenario.state.profile).toEqual(DEFAULT_PROFILE);
    expect(recordedHash(scenario)).toBe(profileHash(DEFAULT_PROFILE));
  });
});
