/**
 * Comparison of two evaluation reports (design FR-E-5, FR-E-7, S-10).
 *
 * `compare` answers what changed between two runs: the pass rate of every
 * assertion and the value of every metric. It reads only the reports, which
 * are the same promise the `report` command makes, so a comparison works
 * long after the temporary state of a run is gone.
 *
 * The comparison leaves out the things that differ between any two runs by
 * construction, such as the run id and the timestamps. Two runs of the same
 * task whose trajectories produced the same assertions and metrics are
 * therefore reported as having no differences, while a changed trajectory
 * shows up as named assertions and metric leaves.
 *
 * @file Comparison of two evaluation reports.
 */
import type { EvalReport } from "./report.js";

/**
 * A value a metric leaf can hold.
 *
 * Metrics are numbers, booleans, strings and null; records are flattened to
 * their leaves so every distribution is compared entry by entry.
 */
export type MetricValue = number | string | boolean | null;

/**
 * The pass rate of one assertion in each of the two reports.
 */
export interface AssertionRate {
  /** The stable, machine-readable name of the assertion. */
  readonly name: string;
  /** The pass rate in the first report, or null when it is absent there. */
  readonly before: number | null;
  /** The pass rate in the second report, or null when it is absent there. */
  readonly after: number | null;
  /** The explanation of a failing result in the first report, when any. */
  readonly beforeExplanation: string | null;
  /** The explanation of a failing result in the second report, when any. */
  readonly afterExplanation: string | null;
  /** Whether the pass rate changed. */
  readonly differs: boolean;
}

/**
 * One metric leaf in each of the two reports.
 */
export interface MetricDifference {
  /** The dotted path of the leaf, such as `decomposition.spawns`. */
  readonly path: string;
  /** The value in the first report, or undefined when it is absent there. */
  readonly before: MetricValue | undefined;
  /** The value in the second report, or undefined when it is absent there. */
  readonly after: MetricValue | undefined;
  /** Whether the value changed. */
  readonly differs: boolean;
}

/**
 * What comparing two reports found.
 */
export interface ReportComparison {
  /** The id of the first run. */
  readonly before: string;
  /** The id of the second run. */
  readonly after: string;
  /** The pass rate of every assertion the two reports know. */
  readonly assertions: readonly AssertionRate[];
  /** The value of every metric leaf the two reports know. */
  readonly metrics: readonly MetricDifference[];
  /** How many assertions changed. */
  readonly assertionDifferences: number;
  /** How many metric leaves changed. */
  readonly metricDifferences: number;
  /** Whether the two reports produced no differences at all. */
  readonly identical: boolean;
}

/**
 * Whether a value is a plain record.
 *
 * @param value - The value to check.
 * @returns Whether it is an object that is not an array or null.
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Flattens a metric value to its leaves.
 *
 * Records become dotted paths, arrays become indexed paths, and every scalar
 * is kept as it is. A record with no leaves contributes nothing.
 *
 * @param value - The value to flatten.
 * @param prefix - The path of the value so far.
 * @param leaves - Where the leaves are collected.
 */
function flattenInto(
  value: unknown,
  prefix: string,
  leaves: Map<string, MetricValue>,
): void {
  if (isRecord(value)) {
    for (const [key, child] of Object.entries(value)) {
      flattenInto(
        child,
        prefix.length === 0 ? key : `${prefix}.${key}`,
        leaves,
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((child, index) => {
      flattenInto(child, `${prefix}[${String(index)}]`, leaves);
    });
    return;
  }
  if (
    value === null ||
    typeof value === "number" ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    leaves.set(prefix, value);
  }
}

/**
 * Flattens the metrics of a report to their leaves.
 *
 * @param metrics - The metrics to flatten.
 * @returns The leaves by their dotted paths.
 */
export function flattenMetrics(
  metrics: unknown,
): ReadonlyMap<string, MetricValue> {
  const leaves = new Map<string, MetricValue>();
  flattenInto(metrics, "", leaves);
  return leaves;
}

/**
 * The pass rate and explanation of one assertion in a report.
 */
interface RatedAssertion {
  /** The pass rate of the assertion. */
  readonly rate: number;
  /** The explanation when it failed, or null when it passed. */
  readonly explanation: string | null;
}

/**
 * The pass rate and the failing explanation of every assertion in a report.
 *
 * @param report - The report to read.
 * @returns The rates by assertion name.
 */
function assertionRates(report: EvalReport): Map<string, RatedAssertion> {
  const rates = new Map<string, RatedAssertion>();
  for (const result of report.assertions.results) {
    rates.set(result.name, {
      rate: result.passed ? 1 : 0,
      explanation: result.passed ? null : result.explanation,
    });
  }
  return rates;
}

/**
 * Reads the pass rate of an assertion a report may not have.
 *
 * @param entry - The rate entry, or undefined when the report lacks it.
 * @returns The rate, or null when the report does not have the assertion.
 */
function rateOf(entry: RatedAssertion | undefined): number | null {
  return entry === undefined ? null : entry.rate;
}

/**
 * Reads the failing explanation of an assertion a report may not have.
 *
 * @param entry - The rate entry, or undefined when the report lacks it.
 * @returns The explanation, or null when the assertion passed or is absent.
 */
function explanationOf(entry: RatedAssertion | undefined): string | null {
  return entry === undefined ? null : entry.explanation;
}

/**
 * Compares the pass rate of one assertion.
 *
 * @param name - Which assertion to compare.
 * @param beforeRates - The rates of the first report.
 * @param afterRates - The rates of the second report.
 * @returns The comparison of the assertion.
 */
function compareAssertion(
  name: string,
  beforeRates: ReadonlyMap<string, RatedAssertion>,
  afterRates: ReadonlyMap<string, RatedAssertion>,
): AssertionRate {
  const first = beforeRates.get(name);
  const second = afterRates.get(name);
  const before = rateOf(first);
  const after = rateOf(second);
  return {
    name,
    before,
    after,
    beforeExplanation: explanationOf(first),
    afterExplanation: explanationOf(second),
    differs: before !== after,
  };
}

/**
 * Compares the value of one metric leaf.
 *
 * @param pathName - Which metric leaf to compare.
 * @param beforeMetrics - The leaves of the first report.
 * @param afterMetrics - The leaves of the second report.
 * @returns The comparison of the leaf.
 */
function compareMetric(
  pathName: string,
  beforeMetrics: ReadonlyMap<string, MetricValue>,
  afterMetrics: ReadonlyMap<string, MetricValue>,
): MetricDifference {
  const first = beforeMetrics.get(pathName);
  const second = afterMetrics.get(pathName);
  return {
    path: pathName,
    before: first,
    after: second,
    differs: first !== second,
  };
}

/**
 * Compares the assertions and the metrics of two reports.
 *
 * Assertion names and metric paths are compared over their union, so an
 * assertion or a metric that only one report has still shows up instead of
 * being ignored.
 *
 * @param before - The first report.
 * @param after - The second report.
 * @returns What the two reports have in common and where they differ.
 */
export function compareReports(
  before: EvalReport,
  after: EvalReport,
): ReportComparison {
  const beforeRates = assertionRates(before);
  const afterRates = assertionRates(after);
  const assertionNames = [
    ...new Set([...beforeRates.keys(), ...afterRates.keys()]),
  ].sort();
  const assertions = assertionNames.map((name) =>
    compareAssertion(name, beforeRates, afterRates),
  );

  const beforeMetrics = flattenMetrics(before.metrics);
  const afterMetrics = flattenMetrics(after.metrics);
  const metricPaths = [
    ...new Set([...beforeMetrics.keys(), ...afterMetrics.keys()]),
  ].sort();
  const metrics = metricPaths.map((pathName) =>
    compareMetric(pathName, beforeMetrics, afterMetrics),
  );

  const assertionDifferences = assertions.filter(
    (assertion) => assertion.differs,
  ).length;
  const metricDifferences = metrics.filter((metric) => metric.differs).length;
  return {
    before: before.runId,
    after: after.runId,
    assertions,
    metrics,
    assertionDifferences,
    metricDifferences,
    identical: assertionDifferences === 0 && metricDifferences === 0,
  };
}

/**
 * Renders a pass rate for a person.
 *
 * @param rate - The rate, or null when the report does not have it.
 * @returns A short word for the rate.
 */
function describeRate(rate: number | null): string {
  if (rate === null) return "(none)";
  return rate === 1 ? "pass" : "fail";
}

/**
 * Renders a metric leaf for a person.
 *
 * @param value - The value, or undefined when the report does not have it.
 * @returns The value as text.
 */
function describeValue(value: MetricValue | undefined): string {
  if (value === undefined) return "(none)";
  if (value === null) return "null";
  return String(value);
}

/**
 * Renders the assertions that differ.
 *
 * @param comparison - What comparing the two reports found.
 * @returns The lines of the changed assertions, empty when none differ.
 */
function assertionLines(comparison: ReportComparison): string[] {
  const changed = comparison.assertions.filter(
    (assertion) => assertion.differs,
  );
  if (changed.length === 0) return [];
  const lines = [
    `  assertions: ${String(changed.length)} difference${changed.length === 1 ? "" : "s"}`,
  ];
  for (const assertion of changed) {
    lines.push(
      `    ${assertion.name}: ${describeRate(assertion.before)} -> ${describeRate(assertion.after)}`,
    );
    const explanation =
      assertion.afterExplanation ?? assertion.beforeExplanation;
    if (explanation !== null) lines.push(`      ${explanation}`);
  }
  return lines;
}

/**
 * Renders the metric leaves that differ.
 *
 * @param comparison - What comparing the two reports found.
 * @returns The lines of the changed metrics, empty when none differ.
 */
function metricLines(comparison: ReportComparison): string[] {
  const changed = comparison.metrics.filter((metric) => metric.differs);
  if (changed.length === 0) return [];
  const lines = [
    `  metrics: ${String(changed.length)} difference${changed.length === 1 ? "" : "s"}`,
  ];
  for (const metric of changed) {
    lines.push(
      `    ${metric.path}: ${describeValue(metric.before)} -> ${describeValue(metric.after)}`,
    );
  }
  return lines;
}

/**
 * Renders a comparison as the readable summary the command prints.
 *
 * @param comparison - What comparing the two reports found.
 * @returns The summary, one line per difference.
 */
export function formatComparison(comparison: ReportComparison): string {
  const lines = [
    `[wagvobot] eval compare ${comparison.before} ${comparison.after}`,
  ];
  if (comparison.identical) {
    lines.push("  no differences");
    return lines.join("\n");
  }
  lines.push(...assertionLines(comparison), ...metricLines(comparison));
  return lines.join("\n");
}
