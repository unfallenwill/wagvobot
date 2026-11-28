import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runGit } from "../runtime/git-environment.js";
import { RuntimeFacade } from "../runtime/runtime.js";
import { createRuntimeState, type RuntimeState } from "../runtime/state.js";
import type { Session } from "../runtime/session.js";
import { projectRoot } from "../config.js";
import { HOST_TOOLS, type HostToolDefinition } from "./host-tools.js";
import { matchPermissionOptions } from "../runtime/acp/adapter.js";
import type { AgentAdapter } from "../runtime/types.js";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

/**
 * The adapter of the scripted agent, in the place of a real one.
 *
 * @param tracePath - Where the agent writes the messages it receives.
 * @returns A stand-in for a real agent.
 */
function fakeAdapter(tracePath?: string): AgentAdapter {
  return {
    kind: "codex",
    title: "Fake Agent",
    launch: {
      argv: [
        path.join(projectRoot(), "node_modules", ".bin", "tsx"),
        path.join(projectRoot(), "src", "runtime", "testing", "fake-agent.ts"),
      ],
      ...(tracePath ? { env: { WAGVOBOT_FAKE_AGENT_TRACE: tracePath } } : {}),
    },
    askFirst: { source: "launch_env", modeId: "default" },
    mapPermission: matchPermissionOptions,
    shutdown: { eofGraceMs: 200, termGraceMs: 500, killGraceMs: 1000 },
    isInstalled: () => true,
  };
}

/**
 * A fresh directory for a test.
 *
 * @param prefix - The prefix of the temporary directory.
 * @returns The path of the directory.
 */
function scratch(prefix: string): string {
  const directory = mkdtempSync(path.join(os.tmpdir(), prefix));
  directories.push(directory);
  return directory;
}

/**
 * A git repository with one commit.
 *
 * @param directory - The directory the repository lives in.
 * @returns The path of the repository.
 */
async function gitRepository(directory: string): Promise<string> {
  const workspace = path.join(directory, "workspace");
  mkdirSync(workspace, { recursive: true });
  await runGit(["init", "-q", "-b", "main", workspace]);
  await runGit(["-C", workspace, "config", "user.email", "probe@example.com"]);
  await runGit(["-C", workspace, "config", "user.name", "Probe"]);
  writeFileSync(path.join(workspace, "README.md"), "hello\n");
  await runGit(["-C", workspace, "add", "."]);
  await runGit(["-C", workspace, "commit", "-q", "-m", "first"]);
  return workspace;
}

/**
 * A session with a real git workspace and a scripted agent behind it.
 */
interface Harness {
  /** The git repository the session works in. */
  readonly workspace: string;
  /** The resident state of the runtime. */
  readonly state: RuntimeState;
  /** The operations the host calls. */
  readonly facade: RuntimeFacade;
  /** The session that was created. */
  readonly session: Session;
  /** Where the agent writes the messages it receives. */
  readonly tracePath: string;
}

/**
 * Builds a session with a real git workspace.
 *
 * @param prefix - The prefix of the temporary directory.
 * @param trace - Whether the agent records the messages it receives.
 * @returns The harness of the session.
 */
async function harness(prefix: string, trace = false): Promise<Harness> {
  const directory = scratch(prefix);
  const workspace = await gitRepository(directory);
  const tracePath = path.join(directory, "agent-trace.jsonl");
  const state = createRuntimeState({
    stateDir: path.join(directory, "state"),
    withAgents: true,
    env: { WAGVOBOT_CONFIG: path.join(directory, "missing.json") },
  });
  state.registry.addCustom("codex", fakeAdapter(trace ? tracePath : undefined));
  const session = await state.sessions.create({
    agentKind: "codex",
    workspace,
  });
  return {
    workspace,
    state,
    facade: new RuntimeFacade(state),
    session,
    tracePath,
  };
}

/**
 * Spawns a worktree agent and waits for its first turn to end.
 *
 * @param session - The session to spawn in.
 * @param taskName - The task the new agent works on.
 * @returns The canonical path of the agent and the path of its worktree.
 */
async function spawnWorktree(
  session: Session,
  taskName: string,
): Promise<{ path: string; worktreePath: string }> {
  const child = await session.spawn("/root", taskName, "do it", true);
  if (!("path" in child)) throw new Error("the worktree agent did not start");
  await vi.waitFor(() => {
    expect(session.tree.get(child.path)?.status).toBe("completed");
    // The handoff is written after the state moves to completed, so wait for
    // it too: a test must not race the event it is about.
    const handed = session.log
      .readAll()
      .some(
        (event) =>
          event.type === "agent.worktree_handoff" && event.agent === child.path,
      );
    expect(handed).toBe(true);
  });
  const worktreePath = session.tree.get(child.path)?.worktree?.path ?? "";
  return { path: child.path, worktreePath };
}

/**
 * Every file a worktree agent handed over in its turns.
 *
 * @param session - The session to look at.
 * @param agentPath - The canonical path of the agent.
 * @returns The files of every handoff event, in order.
 */
function handoffFiles(session: Session, agentPath: string): string[] {
  const files: string[] = [];
  for (const event of session.log.readAll()) {
    const isHandoff =
      event.type === "agent.worktree_handoff" && event.agent === agentPath;
    if (isHandoff && Array.isArray(event.data.files)) {
      files.push(...(event.data.files as string[]));
    }
  }
  return files;
}

/**
 * A host tool by its name.
 *
 * @param name - The tool to look up.
 * @returns The tool that was found.
 */
function hostTool(name: string): HostToolDefinition {
  const tool = HOST_TOOLS.find((entry) => entry.name === name);
  if (!tool) throw new Error(`there is no host tool ${name}`);
  return tool;
}

/**
 * Whether a branch exists in a repository.
 *
 * @param workspace - The repository.
 * @param branch - The branch to look for.
 * @returns Whether git lists the branch.
 */
async function branchExists(
  workspace: string,
  branch: string,
): Promise<boolean> {
  const { stdout } = await runGit([
    "-C",
    workspace,
    "branch",
    "--list",
    branch,
  ]);
  return stdout.trim().length > 0;
}

describe("the flow of a worktree (FR-W-2, FR-W-3, FR-W-5, FR-W-6, FR-S-7)", () => {
  it("creates, hands off, keeps, discards, lists on stop and deletes with force", async () => {
    const { workspace, state, facade, session } =
      await harness("wagvobot-wtflow-");

    // FR-W-2: the branch and the worktree live under the state directory.
    const worker = await spawnWorktree(session, "worker");
    expect(session.tree.get(worker.path)?.worktree?.branch).toBe(
      `wagvobot/${session.id}/worker`,
    );
    expect(worker.worktreePath).toBe(
      path.join(state.stateDir, "worktrees", session.id, "worker"),
    );
    expect(session.worktrees.map((tree) => tree.path)).toContain(
      worker.worktreePath,
    );
    expect(existsSync(worker.worktreePath)).toBe(true);

    // FR-W-3: a normal turn end records, posts and tells the parent.
    writeFileSync(path.join(worker.worktreePath, "worker.txt"), "x\n");
    await session.handles.get(worker.path)?.send("again");
    expect(handoffFiles(session, worker.path)).toEqual(["worker.txt"]);
    const parentMail = session
      .mailbox("/root")
      .peek()
      .filter((mail) => mail.kind === "turn_ended");
    expect(JSON.stringify(parentMail)).toContain("worker.txt");
    const runtimePosts = session.board.listThreads("runtime", undefined, 100);
    expect(
      runtimePosts.items.some((thread) =>
        thread.preview.includes("worker.txt"),
      ),
    ).toBe(true);

    // FR-W-5 (keep): nothing is removed.
    const worktreeTool = hostTool("agent_worktree");
    const kept = await worktreeTool.call(
      { session_id: session.id, path: worker.path, action: "keep" },
      facade,
    );
    expect(kept.isError).toBeUndefined();
    expect(existsSync(worker.worktreePath)).toBe(true);

    // FR-W-5 (discard): the worktree and its branch go away.
    const scout = await spawnWorktree(session, "scout");
    writeFileSync(path.join(scout.worktreePath, "scout.txt"), "x\n");
    const discarded = await worktreeTool.call(
      { session_id: session.id, path: scout.path, action: "discard" },
      facade,
    );
    expect(discarded.isError).toBeUndefined();
    expect(discarded.structured.removed).toBe(true);
    expect(existsSync(scout.worktreePath)).toBe(false);
    expect(session.tree.get(scout.path)?.worktree).toBeUndefined();
    expect(await branchExists(workspace, `wagvobot/${session.id}/scout`)).toBe(
      false,
    );

    // FR-W-6: stopping the session keeps the remaining worktree and lists it.
    await state.sessions.stop(session.id);
    expect(existsSync(worker.worktreePath)).toBe(true);
    const snapshot = facade.sessionGet(session.id);
    expect(JSON.stringify(snapshot.structured.agents)).toContain(
      worker.worktreePath,
    );
    const markdown = String(
      facade.sessionExport(session.id).structured.markdown,
    );
    expect(markdown).toContain(worker.worktreePath);
    expect(markdown).toContain(`wagvobot/${session.id}/worker`);

    // FR-S-7: an uncommitted change refuses the delete; force discards it.
    const refused = await facade.sessionDelete(session.id, false);
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("uncommitted changes");
    const forced = await facade.sessionDelete(session.id, true);
    expect(forced.isError).toBeUndefined();
    expect(existsSync(worker.worktreePath)).toBe(false);
  }, 30_000);

  it("cleans up a worktree when its agent is closed (FR-W-5)", async () => {
    const { workspace, state, facade, session } =
      await harness("wagvobot-wtclose-");
    const action = hostTool("agent_action");

    // A clean worktree is removed and its branch kept.
    const clean = await spawnWorktree(session, "clean");
    const closed = await action.call(
      { session_id: session.id, path: clean.path, action: "close" },
      facade,
    );
    expect(closed.isError).toBeUndefined();
    expect(existsSync(clean.worktreePath)).toBe(false);
    expect(session.tree.get(clean.path)?.worktree).toBeUndefined();
    expect(await branchExists(workspace, `wagvobot/${session.id}/clean`)).toBe(
      true,
    );

    // A worktree with changes is kept, and the answer says so.
    const dirty = await spawnWorktree(session, "dirty");
    writeFileSync(path.join(dirty.worktreePath, "dirty.txt"), "x\n");
    const kept = await action.call(
      { session_id: session.id, path: dirty.path, action: "close" },
      facade,
    );
    expect(kept.isError).toBeUndefined();
    expect(kept.text).toContain("uncommitted changes");
    expect(existsSync(dirty.worktreePath)).toBe(true);
    expect(session.tree.get(dirty.path)?.worktree?.path).toBe(
      dirty.worktreePath,
    );
    await state.sessions.shutdownAll({ timeoutMs: 5000 });
  }, 30_000);

  it("hands off from the tree when the record was lost", async () => {
    const { state, session } = await harness("wagvobot-wtlost-");
    const child = await spawnWorktree(session, "worker");
    // A rebuild reads the worktree from the tree, not from the live records.
    session.removeWorktree(child.worktreePath);
    writeFileSync(path.join(child.worktreePath, "handed.txt"), "x\n");
    await session.handles.get(child.path)?.send("again");
    expect(handoffFiles(session, child.path)).toEqual(["handed.txt"]);
    await state.sessions.stop(session.id);
  }, 30_000);

  it("works in the worktree and may only write inside it", async () => {
    const { workspace, state, session, tracePath } = await harness(
      "wagvobot-wtscope-",
      true,
    );
    const child = await spawnWorktree(session, "worker");

    // The agent was opened with the worktree as its working directory.
    const entries = readFileSync(tracePath, "utf-8")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as { method: string; params: unknown });
    const opened = entries.filter((entry) => entry.method === "session/new");
    expect(
      opened.some(
        (entry) =>
          (entry.params as { cwd?: string }).cwd === child.worktreePath,
      ),
    ).toBe(true);

    // A write inside the worktree is approved; one outside it asks the user.
    const handle = session.handles.get(child.path);
    await handle?.send(
      `@permission execute touch ${path.join(child.worktreePath, "inside.txt")}`,
    );
    expect(session.decisions.size).toBe(0);
    const insidePosts = session.board.listThreads("runtime", undefined, 100);
    expect(
      insidePosts.items.some((thread) =>
        thread.preview.includes("approved automatically"),
      ),
    ).toBe(true);

    const running = handle?.send(
      `@permission execute touch ${path.join(workspace, "outside.txt")}`,
    );
    await vi.waitFor(() => {
      expect(session.decisions.size).toBe(1);
    });
    const item = session.decisions.list()[0];
    session.decisions.answer(item.id, { option: "allow_once" });
    await running;
    await state.sessions.stop(session.id);
  }, 30_000);
});
