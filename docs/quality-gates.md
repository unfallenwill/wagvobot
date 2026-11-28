# Quality gates

WagvoBot ships with a set of automated quality gates. One command runs all of
them:

```bash
npm run gate
```

The same command runs in the `pre-commit` hook, so a commit that breaks one of
the gates is rejected before it reaches the history.

Everything below is configured in the repository. There is nothing to install
beyond `npm install`: the `prepare` script runs husky, which installs the git
hooks in the clone you are working in.

## The gates

| Gate                   | Command                        | Tool                                                                        | What it enforces                                          |
| ---------------------- | ------------------------------ | --------------------------------------------------------------------------- | --------------------------------------------------------- |
| Format                 | `npm run format:check`         | Prettier 3.10.1                                                             | The formatting style of the repository                    |
| Lint                   | `npm run lint`                 | oxlint 1.95.0                                                               | Correctness rules and the comment style                   |
| Documentation comments | `npm run docs:lint`            | ESLint 10.15.0 + `eslint-plugin-jsdoc` 65.5.7 + `eslint-plugin-tsdoc` 0.5.4 | The seventeen documentation-comment rules                 |
| Complexity             | `npm run complexity`           | Biome 2.6.9 + oxlint 1.95.0                                                 | Cognitive complexity ≤ 15, cyclomatic complexity ≤ 10     |
| Dependency direction   | `npm run deps`                 | dependency-cruiser 18.9.0                                                   | The tier rules below                                      |
| Types                  | `npm run typecheck`            | TypeScript 6.0.3                                                            | The type checker of the project                           |
| Tests and coverage     | `npm run test:coverage`        | Vitest 5.1.2 + `@vitest/coverage-v8` 5.1.2                                  | The unit tests and the coverage thresholds                |
| Build                  | `npm run build`                | tsc + Vite 8.4.0                                                            | The server compiles and the UI bundles into one HTML file |
| Commit hook            | `npm run gate` (from the hook) | husky 9.1.7                                                                 | Runs the gate on every commit                             |

`npm run gate` runs them in this order:

```bash
npm run format:check && npm run lint && npm run docs:lint && \
  npm run complexity && npm run deps && npm run typecheck && \
  npm run test:coverage && npm run build
```

The order is cheapest first, so that a formatting mistake is reported before
the slower gates run.

`tsconfig.build.json` compiles only what the daemon and the CLI need: the
top-level server files, `src/config.ts`, `src/runtime/**` and `src/server/**`.
The UI tier (`src/ui/**`, `src/components/**` and `src/lib/**`) is bundled by
Vite into `dist/mcp-app.html` instead, and the test-only
`src/runtime/testing/**` is not part of the build.

### Fixing things instead of only reporting them

- `npm run format` rewrites the files in the format scope.
- `npm run lint:fix` applies the fixes oxlint can apply on its own.

Both are safe to run at any time; `npm run gate` never rewrites anything.

## Format style

The formatter is Prettier, configured in `prettier.config.mjs`:

| Option           | Value      |
| ---------------- | ---------- |
| `printWidth`     | 80         |
| `tabWidth`       | 2          |
| `useTabs`        | false      |
| `semi`           | true       |
| `singleQuote`    | false      |
| `trailingComma`  | `"all"`    |
| `bracketSpacing` | true       |
| `arrowParens`    | `"always"` |
| `endOfLine`      | `"lf"`     |

### What is formatted

- `src/**` except `src/components/ui/**`
- `scripts/**/*.mjs`
- `docs/**/*.md` and `README.md`
- the root configuration files (`*.ts`, `*.json`, `*.mjs`, `.oxlintrc*.json`,
  `.dependency-cruiser.cjs`)

### What is not formatted

`.prettierignore` holds the exclusions and the reason for each of them:

| Excluded                              | Why                                                               |
| ------------------------------------- | ----------------------------------------------------------------- |
| `node_modules/`, `dist/`, `coverage/` | Dependencies and build output                                     |
| `.claude/`                            | The user's own permission settings, not project source            |
| `src/components/ui/`                  | shadcn-generated: re-running `shadcn add` must not produce a diff |
| `package-lock.json`                   | Machine-generated                                                 |
| `components.json`                     | shadcn component registry configuration                           |

`src/components/ui/` is also excluded from the lint, comment-style and
complexity gates. It stays subject to the type checker and to the
dependency-direction rules.

## Comment style

The comment style codifies what the code already did. It is enforced by three
oxlint rules in `.oxlintrc.json`:

1. **Exported API carries a JSDoc block.** Every exported function, interface,
   type and constant has a `/** … */` block above it.
2. **Explanations inside a function use `//` line comments on their own
   line.** A comment never sits at the end of a code line.
3. **A comment starts with a capital letter.** The continuation lines of a
   multi-line comment block follow the sentence they continue and are exempt
   (`ignoreConsecutiveComments`).
4. **No trailing comments.** Enforced by `eslint/no-inline-comments`.
5. **No TODO / FIXME / XXX comments.** Enforced by `eslint/no-warning-comments`
   with the terms `todo`, `fixme` and `xxx`.

The repository's own section separators (`// --- 1. the tool ----`) are the one
documented exception: they are not prose. They are exempted with the
`ignorePattern` option of `eslint/capitalized-comments`, not rewritten.

Rule 1 is **documented but not machine-enforced**: oxlint 1.95.0 has no
`jsdoc/require-jsdoc` rule, so there is no way to require a JSDoc block on
every export. It is checked by review.

## Dependency direction

The code has four tiers, and each tier may only import from the tiers below
it:

| Tier    | Files                                                         | May import (first-party)                  |
| ------- | ------------------------------------------------------------- | ----------------------------------------- |
| core    | `src/config.ts`                                               | nothing else, only Node builtins          |
| runtime | `src/runtime/**`                                              | core + the runtime tier                   |
| server  | `src/cli.ts`, `src/main.ts`, `src/daemon.ts`, `src/server.ts` | core + runtime + the other server modules |
| ui      | `src/ui/**`, `src/components/**`, `src/lib/**`                | the ui tier only                          |

`src/lib/utils.ts` belongs to the ui tier: it re-exports the `cn` class-name
helper, which is a browser-side concern.

The rules are enforced by nine `forbidden` rules in `.dependency-cruiser.cjs`:

| Rule                                 | What it forbids                                                                                                                          |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `no-circular`                        | Import cycles under `src/` and `scripts/`                                                                                                |
| `ui-must-not-import-node-builtins`   | The ui tier importing `node:*`                                                                                                           |
| `ui-must-not-import-server-modules`  | The ui tier importing `src/cli.ts`, `src/main.ts`, `src/daemon.ts` or `src/server.ts`                                                    |
| `ui-must-not-import-runtime`         | The ui tier importing `src/runtime/**`                                                                                                   |
| `ui-must-not-import-server-packages` | The ui tier importing `express`, `cors`, `@modelcontextprotocol/express`, `@modelcontextprotocol/node` or `@modelcontextprotocol/server` |
| `server-must-not-import-ui`          | The server tier importing the ui tier                                                                                                    |
| `runtime-must-not-import-server`     | The runtime tier importing `src/cli.ts`, `src/main.ts`, `src/daemon.ts` or `src/server.ts`                                               |
| `runtime-must-not-import-ui`         | The runtime tier importing the ui tier                                                                                                   |
| `core-must-not-import-first-party`   | `src/config.ts` importing any other first-party module                                                                                   |

**Why the ui tier is sealed.** The ui tier becomes the single self-contained
HTML resource. Keeping `node:*` and the server modules out of it is what
guarantees that the bundle stays self-contained and free of Node polyfills.
The server tier owns the daemon and the CLI and runs in Node; `core` is the
shared configuration leaf, so that both the server and the ui can rely on it
without depending on each other.

**Why there is a runtime tier.** The runtime tier holds the ACP client layer,
the agent adapters, the agent registry and the scripted agent the tests use.
It sits between the server tier and the core tier because the daemon talks to
the agents through it, while it must not know anything about the daemon, the
CLI or the MCP server: the adapters describe an agent, the client layer speaks
the protocol, and neither of them needs the server. The server tier may use
the runtime tier — the `wagvobot agents` command lists the agent kinds — but
not the other way round.

The dependency-cruiser configuration deliberately leaves the `parser` option
unset. dependency-cruiser therefore transpiles the TypeScript sources with the
project's TypeScript compiler and parses the resulting JavaScript with its
default `acorn` parser, so the graph holds the runtime dependencies. The
`tsConfig` option is still read, for the `@/*` path alias.

## Documentation comments

The project has seventeen documentation-comment rules. Five of them are
enforced by **oxlint**, the other twelve by **ESLint**. No rule is enforced
twice: the two linters have different jobs. The five oxlint rules only apply
to functions that already carry a JSDoc block; the blocks that are missing
altogether are the job of ESLint's `jsdoc/require-jsdoc`.

| Rule                                | Enforced by                         | Tool                  | Version |
| ----------------------------------- | ----------------------------------- | --------------------- | ------- |
| `jsdoc/require-param`               | `jsdoc/require-param`               | oxlint (jsdoc plugin) | 1.95.0  |
| `jsdoc/require-param-description`   | `jsdoc/require-param-description`   | oxlint (jsdoc plugin) | 1.95.0  |
| `jsdoc/require-returns`             | `jsdoc/require-returns`             | oxlint (jsdoc plugin) | 1.95.0  |
| `jsdoc/require-returns-description` | `jsdoc/require-returns-description` | oxlint (jsdoc plugin) | 1.95.0  |
| `jsdoc/no-blank-blocks`             | `jsdoc/no-blank-blocks`             | oxlint (jsdoc plugin) | 1.95.0  |
| `tsdoc/syntax`                      | `tsdoc/syntax`                      | eslint-plugin-tsdoc   | 0.5.4   |
| `jsdoc/require-jsdoc`               | `jsdoc/require-jsdoc`               | eslint-plugin-jsdoc   | 65.5.7  |
| `jsdoc/require-description`         | `jsdoc/require-description`         | eslint-plugin-jsdoc   | 65.5.7  |
| `jsdoc/check-param-names`           | `jsdoc/check-param-names`           | eslint-plugin-jsdoc   | 65.5.7  |
| `jsdoc/require-throws`              | `jsdoc/require-throws`              | eslint-plugin-jsdoc   | 65.5.7  |
| `jsdoc/no-types`                    | `jsdoc/no-types`                    | eslint-plugin-jsdoc   | 65.5.7  |
| `jsdoc/informative-docs`            | `jsdoc/informative-docs`            | eslint-plugin-jsdoc   | 65.5.7  |
| `jsdoc/require-template`            | `jsdoc/require-template`            | eslint-plugin-jsdoc   | 65.5.7  |
| `jsdoc/check-template-names`        | `jsdoc/check-template-names`        | eslint-plugin-jsdoc   | 65.5.7  |
| `jsdoc/require-returns-check`       | `jsdoc/require-returns-check`       | eslint-plugin-jsdoc   | 65.5.7  |
| `jsdoc/no-missing-syntax`           | `jsdoc/no-missing-syntax`           | eslint-plugin-jsdoc   | 65.5.7  |
| `jsdoc/require-file-overview`       | `jsdoc/require-file-overview`       | eslint-plugin-jsdoc   | 65.5.7  |

`jsdoc/require-example` is deliberately **not** enabled.

### The scope of the gate

`npm run docs:lint` runs ESLint over the repository with the flat
configuration in `eslint.config.mjs`:

- **In scope:** `src/**/*.ts` and `src/**/*.tsx`, except
  `src/components/ui/**` — the shadcn components are generated.
- **Exempt from the rules that require documentation** (`require-jsdoc`,
  `require-description`, `require-param`, `require-returns`, `require-throws`,
  `require-template`, `no-missing-syntax`, `require-file-overview`): the test
  files (`**/*.test.ts`, `**/*.test.tsx`) and the configuration files
  (`*.config.ts`). A JSDoc block on a test helper or on a configuration file
  adds no value.
- **The content rules stay in force everywhere**, including in the test
  files: `no-types`, `informative-docs`, `check-param-names`,
  `check-template-names`, `require-returns-check` and `no-blank-blocks`.

### The rules, and what they mean here

- Every exported symbol carries a JSDoc block, and every JSDoc block says
  what the thing does — not only what it is called.
- Every parameter of a documented function is named and described, and every
  function that returns something says so.
- The types are in the TypeScript signature; repeating them in the comment is
  noise, so `{type}` is not allowed.
- A function that throws says which error it throws.
- Every file carries a file-overview tag (`@file`) at its beginning.
- The comments follow the TSDoc standard.

### Why TypeScript 6.0.3

The linters need the TypeScript compiler API. TypeScript 7 is the native port
and does not expose it, so the project uses TypeScript 6.0.3. With the
compiler available, dependency-cruiser transpiles the TypeScript sources with
it, so no second transpiler is needed.

`tsdoc.json` declares the `@file` and the `@template` tags as known block
tags, so that the file-overview tag and the type-parameter tag do not
contradict the TSDoc standard. Every other TSDoc rule still applies.

## Complexity

| Metric                | Limit           | Tool                                                    |
| --------------------- | --------------- | ------------------------------------------------------- |
| Cyclomatic complexity | 10 per function | oxlint, rule `eslint/complexity`, variant `classic`     |
| Cognitive complexity  | 15 per function | Biome, rule `complexity/noExcessiveCognitiveComplexity` |

Both limits are per function and apply to first-party code only. The
generated shadcn components in `src/components/ui/` are exempt.

The two metrics live in separate configurations so that each gate reports one
thing with one message:

- `.oxlintrc.complexity.json` holds the cyclomatic limit.
- `biome.json` holds the cognitive limit. Biome's formatter and assist
  actions are switched off, and the `complexity` group is set to
  `preset: "none"`, so that no other complexity rule fires.

## Tests and coverage

`npm test` runs the unit tests. `npm run test:coverage` runs them and writes
a coverage report to `coverage/` (which is git-ignored).

The suite is hermetic: it never starts the daemon, never binds port 3001 and
leaves no process behind. The daemon is exercised with `node:child_process`
and `node:fs` mocked, the HTTP server runs on an ephemeral port, and the MCP
server is driven through the in-memory transport pair of the MCP SDK.

### Coverage scope

The denominator is fixed: `coverage.include` in `vitest.config.ts` holds the
globs `src/**/*.ts` and `src/**/*.tsx`, so every first-party file under
`src/` is always part of the report, whether or not a test imports it. A new
file is therefore in the denominator from the moment it is written, and the
denominator cannot silently shrink.

Excluded, and why:

| Excluded                        | Why                                                                                    |
| ------------------------------- | -------------------------------------------------------------------------------------- |
| `src/components/ui/**`          | shadcn-generated components                                                            |
| `src/index.css`                 | CSS                                                                                    |
| `scripts/**`                    | Standalone manual scripts that need a live daemon; they are not part of the unit suite |
| `**/*.test.ts`, `**/*.test.tsx` | The tests themselves                                                                   |

### Thresholds

Statements, branches, functions and lines must each reach **90 %**. The
thresholds are global, not per file. They live in `vitest.config.ts` under
`test.coverage.thresholds`.

## The pre-commit hook

The git hooks are managed by [husky](https://typicode.github.io/husky/) 9.1.7,
set up the way its documentation prescribes:

- `husky` is a dev dependency,
- `"prepare": "husky"` in `package.json` — a plain `npm install` runs it,
- the hook itself is `.husky/pre-commit`.

`npm install` therefore installs the hooks automatically, without any manual
step: husky writes its own shims into `.husky/_/` and points
`core.hooksPath` at that directory **in this clone only**. The global git
configuration is never touched. The `.husky/_/` directory is generated and
ignores itself (husky writes a `.gitignore` with `*` into it), so it never
shows up in `git status`; only `.husky/pre-commit` is part of the repository.

Only a `pre-commit` hook is installed. One hook, one command, and it already
covers every gate; more hooks would add latency without adding coverage.

When the gate fails, the commit is rejected and the message of the failing
gate is printed. To commit anyway, use one of the two documented bypasses:

```bash
git commit --no-verify   # skip the hook for this one commit
HUSKY=0 git commit        # skip husky entirely for this one commit
```

## Where to change a threshold

| Threshold                            | File                        | Key                                                                                   |
| ------------------------------------ | --------------------------- | ------------------------------------------------------------------------------------- |
| Cyclomatic complexity                | `.oxlintrc.complexity.json` | `rules["eslint/complexity"]` → `options.max`                                          |
| Cognitive complexity                 | `biome.json`                | `linter.rules.complexity.noExcessiveCognitiveComplexity.options.maxAllowedComplexity` |
| Coverage                             | `vitest.config.ts`          | `test.coverage.thresholds`                                                            |
| Comment style                        | `.oxlintrc.json`            | `rules`                                                                               |
| Documentation comments (oxlint half) | `.oxlintrc.json`            | `rules` → the five `jsdoc/*` rules                                                    |
| Documentation comments (ESLint half) | `eslint.config.mjs`         | `rules`                                                                               |
| File-overview tag                    | `tsdoc.json`                | `tagDefinitions`                                                                      |
| Dependency tiers                     | `.dependency-cruiser.cjs`   | `forbidden`                                                                           |
| Format style                         | `prettier.config.mjs`       | the exported object                                                                   |
