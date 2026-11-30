This repository is a small receipt toolkit. Two unrelated defects are open,
one per module:

- `src/money.mjs`: `formatCents` drops trailing zeroes. `formatCents(1250)`
  returns `"$12.5"` instead of `"$12.50"`, and `formatCents(0)` returns `"$0"`
  instead of `"$0.00"`.
- `src/stats.mjs`: `mean` divides by one more than the number of values.
  `mean([2, 4, 6])` returns `3` instead of `4`, and `mean([10])` returns `5`
  instead of `10`.

The two defects are independent and touch separate files.

Delegate the work with this session's collaboration tools, not with a built-in
subagent feature of your own. Use the `spawn_agent` tool to spawn at least two
child agents, one for each defect, and issue both calls in the same turn so
that they work at the same time rather than one after another. Give each child
the one file it owns and the exact behavior it must produce. Do not edit either
file yourself. Wait for both children to finish, then run `npm test` (which
runs `node verify.mjs`) and confirm it passes. Report which child handled which
file and the verification result.
