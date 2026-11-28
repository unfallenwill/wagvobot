/**
 * The capability matrix of the agents (spec section 9).
 *
 * The matrix is generated from the JSON report of the probe, so that the
 * document and the probe cannot drift apart. The agents that were not
 * authorised are written as 未探测，待授权: "not supported" is a claim only a
 * probe can support.
 *
 * @file The generation of the capability matrix.
 */
import path from "node:path";
import { projectRoot } from "../../config.js";
import {
  VERDICT_LABELS,
  type CapabilityFinding,
  type ProbeReport,
} from "./types.js";

/**
 * What is known about an agent that was not probed.
 */
export interface RecordedAgent {
  /** The kind of the agent. */
  readonly kind: string;
  /** The name of the agent. */
  readonly title: string;
  /** The command that starts the agent. */
  readonly command: string;
  /** Whether the launcher of the agent is on the PATH. */
  readonly launcherPresent: boolean;
  /** The version the specification records. */
  readonly recordedVersion: string;
}

/**
 * The versions the specification records for the agents (6.11).
 *
 * They are what the machine had on 2026-11-28, not what a probe found out.
 */
export const RECORDED_VERSIONS: Readonly<Record<string, string>> = {
  codex: "0.172.0",
  codebuddy: "2.186.0",
  mcode: "0.7.9",
  pi: "1.6.1",
  qoder: "1.1.99",
};

/**
 * The notes the recorded probe runs carry that their reports do not.
 *
 * The reports of the Codex runs have an empty `notes` array: the reason V-7
 * could not be measured was read from the agent's own log at the time, and
 * the note that explains it was later written into the matrix. It is kept
 * here, keyed by the `probedAt` of the run it describes, so that the committed
 * matrix is reproduced by the generator from the recorded evidence instead of
 * being hand-edited.
 */
const RECORDED_NOTES: Readonly<Record<string, string>> = {
  "2026-11-28T09:40:33.417Z":
    "V-7 在两次授权的重试后仍未测得：run-3（HTTP）与 run-4（stdio）里，Codex 都在约 4–5 ms 后返回「user cancelled MCP tool call」，probe_block 从未到达探测服务器，因此无法计时。V-1 的「支持」来自 stdio 变体真的调用了 probe_echo；run-3/run-4 的 HTTP 变体只完成了 tools/list，其工具调用被 Codex 取消，所以运行时改用 stdio 桥接。",
};

/**
 * What the matrix is built from.
 */
export interface MatrixOptions {
  /** The report of the probe, when there is one. */
  readonly report: ProbeReport | null;
  /** The agents that were not probed. */
  readonly others: readonly RecordedAgent[];
  /** The command that runs the probe. */
  readonly probeCommand: string;
  /** The runs the matrix was built from. */
  readonly runs?: readonly string[];
  /**
   * A note about the run, shown with the findings.
   *
   * When the probe did not run, it says why every cell is untested, instead
   * of leaving the reader to guess.
   */
  readonly note?: string;
}

/**
 * The cell of one capability in the table.
 *
 * @param report - What the probe found, when it was run.
 * @param capability - The capability the cell is about.
 * @returns The word the cell carries.
 */
function cellText(report: ProbeReport, capability: string): string {
  const finding = report.findings.find(
    (entry) => entry.capability === capability,
  );
  return finding ? VERDICT_LABELS[finding.verdict] : "未探测";
}

/**
 * The section that tells what the probe found about Codex.
 *
 * @param options - What the matrix is built from.
 * @returns The lines of the section.
 */
function codexSection(options: MatrixOptions): string[] {
  const report = options.report;
  const lines: string[] = ["## Codex 的探测结果", ""];
  if (!report) {
    lines.push("Codex 还没有被探测过。");
    if (options.note) {
      lines.push("");
      lines.push(`原因：${options.note}`);
    }
    return lines;
  }
  lines.push(
    `- 探测时间：${report.probedAt}`,
    `- 探测结果：${report.outcome}`,
    `- 是否已登录：${report.signedIn ? "是" : "否"}`,
    `- agent 版本：${report.version ?? "未记录"}`,
  );
  const runs = options.runs ?? [];
  if (runs.length > 0) {
    lines.push(`- 合并的探测次数：${runs.join("、")}`);
  }
  lines.push(...findingLines(report.findings));
  lines.push(...remarkLines(report, options));
  return lines;
}

/**
 * The remarks that belong to a probe report.
 *
 * The recorded note of a run is added when the caller passed none, so that
 * the committed matrix is reproduced from the recorded inputs.
 *
 * @param report - The report of the probe.
 * @param options - What the matrix is built from.
 * @returns The lines of the remarks, empty when there is none.
 */
function remarkLines(report: ProbeReport, options: MatrixOptions): string[] {
  const remarks = [...report.notes];
  const recorded = RECORDED_NOTES[report.probedAt];
  if (options.note) remarks.unshift(options.note);
  else if (recorded) remarks.unshift(recorded);
  if (remarks.length === 0) return [];
  return ["", "### 备注", "", ...remarks.map((remark) => `- ${remark}`)];
}

/**
 * The lines that describe the findings of the probe.
 *
 * @param findings - The findings of the probe.
 * @returns The lines of the findings.
 */
function findingLines(findings: readonly CapabilityFinding[]): string[] {
  const lines: string[] = [];
  for (const finding of findings) {
    lines.push("");
    lines.push(
      `### ${finding.capability} — ${VERDICT_LABELS[finding.verdict]}`,
    );
    lines.push("");
    lines.push(`- 怎么测的：${finding.method}`);
    lines.push(`- 看到了什么：${finding.evidence}`);
  }
  return lines;
}

/**
 * Builds the capability matrix.
 *
 * The text is formatted with Prettier before it is returned, so that the
 * generated document passes the format gate as it stands: a matrix that had
 * to be reformatted by hand would not be the matrix the generator produces.
 *
 * @param options - What the matrix is built from.
 * @returns The Markdown of the document.
 * @throws Error when Prettier is not installed, which happens in an
 *   installation without the development dependencies.
 */
export async function renderCapabilityMatrix(
  options: MatrixOptions,
): Promise<string> {
  const report = options.report;
  const lines: string[] = [];
  lines.push("# agent 能力矩阵");
  lines.push("");
  lines.push(
    "本文件由探测结果生成，不要手工改写表格；改写探测结果再重新生成。",
  );
  lines.push("");
  lines.push(
    `探测命令：\`${options.probeCommand}\`。各次探测的报告保存在仓库之外、运行探测的那台机器上。`,
  );
  lines.push("");
  lines.push("## 表格");
  lines.push("");
  lines.push("| 种类 | 名称 | V-1 | V-2 | V-3 | V-4 | V-5 | V-6 | V-7 | V-9 |");
  lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  const codex = report
    ? `| \`codex\` | Codex | ${["V-1", "V-2", "V-3", "V-4", "V-5", "V-6", "V-7", "V-9"].map((capability) => cellText(report, capability)).join(" | ")} |`
    : "| `codex` | Codex | 未探测 | 未探测 | 未探测 | 未探测 | 未探测 | 未探测 | 未探测 | 未探测 |";
  lines.push(codex);
  for (const other of options.others) {
    lines.push(
      `| \`${other.kind}\` | ${other.title} | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测，待授权 | 未探测 |`,
    );
  }
  lines.push("");
  lines.push("## 用词说明");
  lines.push("");
  lines.push(
    "- 规格第 9 节把没有测过的格子写作「未测」；本次任务的约定写作「未探测」。",
    "  本文件采用「未探测」，「未测」是规格里的说法。",
    "- 「不支持」只有在探测真的看到 agent 拒绝或失败时才写。",
    "- 「未探测，待授权」表示这个 agent 没有被授权启动，",
    "  因此它的任何能力都没有结论；这不是「不支持」。",
  );
  lines.push("");
  lines.push(...codexSection(options));
  lines.push("");
  lines.push("## 其余四种 agent");
  lines.push("");
  lines.push(
    "这四种 agent 没有被授权启动，下面的版本是规格里记录的值，不是这次探测的结果。",
  );
  lines.push("");
  lines.push("| 种类 | 名称 | 启动命令 | 启动器在 PATH 上 | 记录的版本 |");
  lines.push("| --- | --- | --- | --- | --- |");
  for (const other of options.others) {
    lines.push(
      `| \`${other.kind}\` | ${other.title} | \`${other.command}\` | ${other.launcherPresent ? "是" : "否"} | ${other.recordedVersion}（记录，未探测） |`,
    );
  }
  lines.push("");
  lines.push("## V-9");
  lines.push("");
  lines.push(
    "V-9 是宿主对 MCP Apps 的支持面，要在 Claude Code 的界面里核对，不是这一层能测的。",
    "需要做的：在 Claude Code 里挂上 WagvoBot 的界面，看它能不能渲染、能不能下载、能不能全屏。",
  );
  lines.push("");
  lines.push("## 怎么复现");
  lines.push("");
  lines.push("```bash");
  lines.push("npm install");
  lines.push(`${options.probeCommand}`);
  lines.push("```");
  lines.push("");
  lines.push(
    "各次探测的报告保存在仓库之外、运行探测的那台机器上，缓存写在配置目录的 `probes/` 下。",
  );
  lines.push("");
  return formatMatrix(lines.join("\n"));
}

/**
 * Formats the matrix with the formatter of the repository.
 *
 * @param markdown - The text the generator produced.
 * @returns The formatted text.
 * @throws Error when Prettier is not installed.
 */
async function formatMatrix(markdown: string): Promise<string> {
  const prettier = await import("prettier").catch(() => {
    throw new Error(
      "The capability matrix is formatted with Prettier, which is a development dependency. Run this command in a development checkout.",
    );
  });
  const file = path.join(projectRoot(), "docs", "capability-matrix.md");
  const config = (await prettier.resolveConfig(file)) ?? {};
  return prettier.format(markdown, { ...config, filepath: file });
}
