import { describe, expect, it } from "vitest";
import {
  BUILTIN_ADAPTERS,
  builtinAdapter,
  createRegistry,
  isLaunchCommandInstalled,
} from "./registry.js";
import { createAdapter } from "./adapter.js";
import { createCustomAdapter } from "./adapters/custom.js";

describe("BUILTIN_ADAPTERS", () => {
  it("holds the five agents of the specification", () => {
    expect(BUILTIN_ADAPTERS.map((adapter) => adapter.kind)).toEqual([
      "codex",
      "codebuddy",
      "mcode",
      "pi",
      "qoder",
    ]);
  });

  it("gives every agent a launch command", () => {
    for (const adapter of BUILTIN_ADAPTERS) {
      expect(adapter.launch.argv.length).toBeGreaterThan(0);
      expect(adapter.title).not.toBe("");
    }
  });
});

describe("builtinAdapter", () => {
  it("finds an agent by its kind", () => {
    expect(builtinAdapter("codex")?.title).toBe("Codex");
  });

  it("does not care about the case and the spaces", () => {
    expect(builtinAdapter("  Codex ")?.kind).toBe("codex");
  });

  it("reports a kind that is not built in", () => {
    expect(builtinAdapter("nonsense")).toBeNull();
  });
});

describe("AgentRegistry", () => {
  it("describes the built-in agents", () => {
    const descriptors = createRegistry().describe({ PATH: "/nowhere" });
    expect(descriptors.map((entry) => entry.id)).toEqual([
      "codex",
      "codebuddy",
      "mcode",
      "pi",
      "qoder",
    ]);
  });

  it("says that an agent is not installed when it is not on the PATH", () => {
    const descriptors = createRegistry().describe({ PATH: "/nowhere" });
    expect(descriptors.every((entry) => entry.installed)).toBe(false);
  });

  it("says that an agent is installed when it is on the PATH", () => {
    const registry = createRegistry();
    registry.addCustom("sh", createCustomAdapter({ kind: "sh", argv: ["sh"] }));
    const descriptors = registry.describe({ PATH: "/bin:/usr/bin" });
    const shell = descriptors.find((entry) => entry.id === "sh");
    expect(shell?.installed).toBe(true);
  });

  it("carries the launch command of every agent", () => {
    const descriptors = createRegistry().describe({ PATH: "/nowhere" });
    const codex = descriptors.find((entry) => entry.id === "codex");
    expect(codex?.launch.argv).toEqual([
      "npx",
      "-y",
      "@agentclientprotocol/codex-acp",
    ]);
  });

  it("says which kinds are fetched on their first run", () => {
    const descriptors = createRegistry().describe({ PATH: "/nowhere" });
    const codex = descriptors.find((entry) => entry.id === "codex");
    const qoder = descriptors.find((entry) => entry.id === "qoder");
    expect(codex?.fetched).toBe(true);
    expect(qoder?.fetched).toBe(false);
  });

  it("carries the ask-before-executing setting of every agent", () => {
    const descriptors = createRegistry().describe({ PATH: "/nowhere" });
    const pi = descriptors.find((entry) => entry.id === "pi");
    expect(pi?.askFirst.source).toBe("none");
  });

  it("finds a built-in agent", () => {
    expect(createRegistry().get("qoder")?.title).toBe("Qoder");
  });

  it("finds a custom agent by the name the user gave it", () => {
    const registry = createRegistry();
    registry.addCustom(
      "my-agent",
      createCustomAdapter({ kind: "my-agent", argv: ["my-agent", "acp"] }),
    );
    expect(registry.get("my-agent")?.launch.argv).toEqual(["my-agent", "acp"]);
  });

  it("describes the custom agents after the built-in ones", () => {
    const registry = createRegistry();
    registry.addCustom(
      "my-agent",
      createCustomAdapter({ kind: "my-agent", argv: ["my-agent"] }),
    );
    const descriptors = registry.describe({ PATH: "/nowhere" });
    expect(descriptors).toHaveLength(6);
    expect(descriptors[5]?.id).toBe("my-agent");
  });

  it("reports a kind it does not know", () => {
    expect(createRegistry().get("nonsense")).toBeNull();
  });
});

describe("isLaunchCommandInstalled", () => {
  it("finds the executable of the launch command", () => {
    expect(
      isLaunchCommandInstalled(
        createCustomAdapter({ kind: "sh", argv: ["sh"] }),
        { PATH: "/bin:/usr/bin" },
      ),
    ).toBe(true);
  });

  it("reports a launch command that is not there", () => {
    expect(
      isLaunchCommandInstalled(
        createCustomAdapter({ kind: "x", argv: ["wagvobot-nothing"] }),
        { PATH: "/nowhere" },
      ),
    ).toBe(false);
  });
});

describe("the notes of the agents", () => {
  it("carries no note when the agent has none", () => {
    const registry = createRegistry();
    registry.addCustom(
      "plain",
      createAdapter({
        kind: "custom",
        title: "Plain",
        argv: ["plain"],
        askFirst: { source: "none", reason: "none" },
      }),
    );
    const descriptors = registry.describe({ PATH: "/nowhere" });
    const plain = descriptors.find((entry) => entry.id === "plain");
    expect(plain?.note).toBeUndefined();
  });
});

describe("isLaunchCommandInstalled", () => {
  it("reports an agent without a launch command", () => {
    const adapter = createAdapter({
      kind: "codex",
      title: "Codex",
      argv: [],
      askFirst: { source: "none", reason: "none" },
    });
    expect(isLaunchCommandInstalled(adapter, { PATH: "/bin" })).toBe(false);
  });
});
