/**
 * A scripted agent driver that runs in this process.
 *
 * The runtime drives an agent through a connection factory: the default
 * builds an ACP connection over the process the adapter's launch command
 * starts. This module builds the other kind, the one the scenarios use: the
 * scripted agent of {@link FakeAgent} is connected over a pair of in-memory
 * streams, so the handshake, the turns, the permission requests, the
 * questions and the crashes all run without a child process.
 *
 * The connection still speaks the real ACP protocol through the SDK; only
 * the bytes travel through a `PassThrough` pair instead of a pipe. The
 * process-side seam is an object that reports no pid (there is no process)
 * and can report an exit, which is what a crashing scripted agent needs.
 *
 * @file A scripted agent driver that runs in this process.
 */
import { PassThrough, Readable, Writable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import type { AgentConnectionFactory } from "../agents.js";
import {
  AcpConnection,
  type AcpConnectionOptions,
  type AgentProcess,
  type ExitInfo,
} from "../acp/connection.js";
import {
  FakeAgent,
  type FakeAgentOptions,
  type FakeAgentTraceEntry,
} from "./fake-agent.js";

/**
 * How the scripted driver behaves.
 */
export interface ScriptedDriverOptions {
  /** The behaviour of every scripted agent, as in {@link FakeAgent}. */
  readonly mode?: string;
  /**
   * The behaviour of each agent in turn, as in {@link FakeAgent}.
   *
   * The entry at the position of an agent overrides {@link mode} for that
   * agent, so that a scenario can make the root succeed and a child fail.
   */
  readonly modes?: readonly string[];
  /** Called for every message an agent receives, as in {@link FakeAgent}. */
  readonly onTrace?: (entry: FakeAgentTraceEntry) => void;
}

/**
 * One scripted agent and the connection the runtime drives it through.
 */
export interface ScriptedAgent {
  /** The connection the runtime holds. */
  readonly connection: AcpConnection;
  /** The options the connection was built with. */
  readonly options: AcpConnectionOptions;
  /** The messages the agent received, in the order they arrived. */
  readonly trace: readonly FakeAgentTraceEntry[];
  /** Ends the connection and the streams behind it. */
  stop(): Promise<void>;
}

/**
 * The driver the runtime is given, and the agents it started.
 */
export interface ScriptedDriver {
  /** The factory the runtime calls for every agent it starts. */
  readonly factory: AgentConnectionFactory;
  /** The agents that were started, in the order they started. */
  readonly agents: readonly ScriptedAgent[];
  /** Ends every agent that is still running. */
  stopAll(): Promise<void>;
}

/**
 * The process seam of a scripted agent.
 *
 * There is no process: `pid` is undefined, so nothing that records a process
 * id records one. The seam exists so that a scripted crash can still look
 * like an exit, which is what the runtime reads when it decides that a turn
 * ended because the agent died.
 */
class ScriptedAgentProcess implements AgentProcess {
  /** Whether the scripted agent is gone. */
  #exited = false;
  /** What is known about the exit, when it happened. */
  #exitInfo: ExitInfo | undefined;
  /** Settles when the scripted agent is gone. */
  readonly #exit: Promise<ExitInfo>;
  /** Resolves the exit promise. */
  #resolveExit!: (info: ExitInfo) => void;
  /** The stream the agent reads its input from. */
  readonly #input: PassThrough;

  /**
   * Watches a scripted agent.
   *
   * @param input - The stream the client writes into, which is the agent's input.
   */
  constructor(input: PassThrough) {
    this.#input = input;
    this.#exit = new Promise<ExitInfo>((resolve) => {
      this.#resolveExit = resolve;
    });
  }

  /**
   * The process id of the agent.
   *
   * @returns It is always undefined: a scripted agent has no process.
   */
  get pid(): number | undefined {
    return undefined;
  }

  /**
   * Whether the scripted agent is gone.
   *
   * @returns Whether it is gone.
   */
  get exited(): boolean {
    return this.#exited;
  }

  /**
   * What is known about the exit, when it happened.
   *
   * @returns The exit information, or undefined while it runs.
   */
  get exitInfo(): ExitInfo | undefined {
    return this.#exitInfo;
  }

  /**
   * The last of the standard error of the agent.
   *
   * @returns Nothing: a scripted agent writes no standard error.
   */
  get stderrTail(): string {
    return "";
  }

  /**
   * Settles when the scripted agent is gone.
   *
   * @returns The promise of the exit.
   */
  get exitSeen(): Promise<ExitInfo> {
    return this.#exit;
  }

  /**
   * Ends the input of the agent, so that it may leave by itself.
   */
  endInput(): void {
    this.#input.end();
  }

  /**
   * Signals the agent.
   *
   * A scripted agent cannot receive a signal, so any signal ends it, the way
   * a killed process ends.
   *
   * @param signal - The signal that would have been sent.
   */
  signal(signal: NodeJS.Signals): void {
    this.crash({ code: null, signal, stderrTail: "" });
  }

  /**
   * Waits for the scripted agent to be gone.
   *
   * @returns Whether it is gone; the wait does not block.
   */
  async waitForExit(): Promise<boolean> {
    return this.#exited;
  }

  /**
   * Records that the scripted agent died.
   *
   * @param info - What is known about the exit.
   */
  crash(info: ExitInfo): void {
    if (this.#exited) return;
    this.#exited = true;
    this.#exitInfo = info;
    this.#resolveExit(info);
  }
}

/**
 * Builds the scripted agent and the connection to it.
 *
 * @param mode - The behaviour of this agent, when one is named.
 * @param onTrace - Called for every message this agent receives.
 * @param connectionOptions - What the runtime tells the connection.
 * @returns The agent and the streams behind its connection.
 */
function startScriptedAgent(
  mode: string | undefined,
  onTrace: ((entry: FakeAgentTraceEntry) => void) | undefined,
  connectionOptions: AcpConnectionOptions,
): ScriptedAgent {
  const toAgent = new PassThrough();
  const toClient = new PassThrough();
  const agentProcess = new ScriptedAgentProcess(toAgent);
  const trace: FakeAgentTraceEntry[] = [];
  const fakeOptions: FakeAgentOptions = {
    ...(mode === undefined ? {} : { mode }),
    onTrace: (entry) => {
      trace.push(entry);
      onTrace?.(entry);
    },
    // A crash marks the seam as gone and fails the turn, so that the runtime
    // reads the same state a real process crash produces.
    onCrash: () => {
      agentProcess.crash({
        code: 3,
        signal: null,
        stderrTail: "the scripted agent crashed",
      });
      throw new Error("The scripted agent crashed.");
    },
  };
  const fake = new FakeAgent(fakeOptions);
  fake
    .createApp()
    .connect(
      ndJsonStream(
        Writable.toWeb(toClient) as WritableStream<Uint8Array>,
        Readable.toWeb(toAgent) as ReadableStream<Uint8Array>,
      ),
    );
  const connection = new AcpConnection(
    {
      output: Writable.toWeb(toAgent) as WritableStream<Uint8Array>,
      input: Readable.toWeb(toClient) as ReadableStream<Uint8Array>,
    },
    connectionOptions,
    agentProcess,
  );
  return {
    connection,
    options: connectionOptions,
    trace,
    stop: async () => {
      try {
        await connection.close();
      } catch {
        // A connection that is already closed leaves nothing to end.
      }
      toAgent.end();
      toClient.end();
    },
  };
}

/**
 * Builds a driver whose agents run in this process.
 *
 * @param options - How the scripted driver behaves.
 * @returns The driver the runtime is given.
 */
export function createScriptedDriver(
  options: ScriptedDriverOptions = {},
): ScriptedDriver {
  const started: ScriptedAgent[] = [];
  const factory: AgentConnectionFactory = async (connectionOptions) => {
    const mode = options.modes?.[started.length] ?? options.mode;
    const agent = startScriptedAgent(mode, options.onTrace, connectionOptions);
    started.push(agent);
    return agent.connection;
  };
  return {
    factory,
    get agents() {
      return [...started];
    },
    async stopAll() {
      for (const agent of started.splice(0)) {
        await agent.stop();
      }
    },
  };
}
