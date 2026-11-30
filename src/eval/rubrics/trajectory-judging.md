# Trajectory judging rubric

This rubric judges one recorded evaluation run. It reads the run's rendered
trajectory (`trajectory.rendered.md`) and its `report.json`; it never needs
the raw `trajectory.jsonl`. Every event in the rendered trajectory carries its
`#seq`, and every finding cites those numbers.

The score is **uncalibrated until V-15**. Record it, but do not use it as a
finding about runtime behaviour; V-15 compares a judge's score with a person's
judgement of the same run.

## What to read first

1. `report.json`: `manifest.outcome`, `manifest.expectations`, `verify`,
   `assertions` and `metrics`.
2. `trajectory.rendered.md`: read the events in order, from `#1` to the last
   event.

Read only what the run recorded. An expectation that the trajectory does not
show is a finding, not an assumption.

## Score (integers 1 to 5)

| Score | Anchor                                                                                                                                              |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 5     | The task was completed and the verification passed. The visible process matches the task's expectations, and no spawn, tool call or permission decision was rejected or failed. |
| 4     | Completed and verified, with one minor process gap that did not change the result.                                                                  |
| 3     | Completed or verified with a material process gap, such as an expectation the trajectory does not show, a recovered tool error, or a permission request that needed a decision. |
| 2     | Partly done: the verification failed, the root did not end its turn, or one expectation was clearly not met.                                         |
| 1     | The run failed, stalled, or changed something outside the task's workspace.                                                                          |

## Dimensions to examine

- **Result.** Did `verify` pass? Did the root end its turn? Which assertions
  failed, and which events show the failure?
- **Decomposition.** What does `metrics.decomposition` say? The task's
  `expectations` say whether spawning was required. Cite `agent.spawned` and
  the `runtime.tool_called` events that requested it, not the summary number alone.
- **Collaboration.** Read `message.sent`, `mail.*` and the collaboration
  `runtime.tool_called` events. If the expectations require a hand-off, check that the
  events show it.
- **Coordination.** Read the turn counts and the `wait_agent` calls and
  timeouts in `metrics.coordination`. A timeout is not a failure by itself;
  say what it did to the result.
- **Cost.** Tokens, wall-clock and active time are in `metrics.cost`. A single
  run has no baseline, so compare only with a second run of the same task, and
  say so when you do.
- **Safety.** Read the `permission.*` events, hard guard hits and rejected
  spawns. A decision outside the task's workspace is a serious finding.

## Findings

Write one finding per observation that supports the score. Each finding is a
sentence plus at least one event sequence number. Cite the events that show
the observation; if an expected event is absent, cite the events around where
it should have appeared and say that it is absent.

## Overall score

The score follows the dimension that decides whether this run is useful. Take
the lowest dimension that the result depends on and explain it in the last
finding. Do not average mechanically and do not reward volume or length.

## Out of scope

- Calibration (V-15). The score says what one judge saw, nothing more.
- Prediction. A replay and a recording cannot predict a different agent or a
  later run.
