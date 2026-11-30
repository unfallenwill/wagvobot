/**
 * Dependency-direction rules for the wagvobot repository.
 *
 * The repository is layered as described in design section 4.2:
 *
 *   kernel  src/runtime/kernel/**
 *           May import only itself and zod. It is the pure core: the event
 *           register and validation, commands, the reducer and the pure part
 *           of decisions. It must not import Node builtins.
 *
 *   ports   src/runtime/ports/**
 *           Holds interfaces only and may import only itself and the kernel.
 *           Every dependency it declares must be type-only.
 *
 *   runtime src/runtime/** (the rest)
 *           May import the kernel, the ports and the runtime tier. It owns
 *           dispatch, side effects, the ACP driver, worktree handling and
 *           recovery. It runs in Node, so it may use Node builtins and, by
 *           the existing code, the core tier (`src/config.ts`).
 *
 *   server  src/cli.ts, src/main.ts, src/daemon.ts, src/server.ts,
 *           src/server/**
 *           May import the core, runtime and eval tiers and the other server
 *           modules. It owns the daemon, the CLI and the MCP server, and only
 *           it may import the eval tier.
 *
 *   ui      src/ui/**, src/components/**, src/lib/**
 *           May import the ui tier only. This tier becomes the single
 *           self-contained HTML resource, so keeping `node:*`, the runtime,
 *           server, eval and core modules out of it is what guarantees the
 *           bundle stays self-contained and free of Node polyfills.
 *
 *   eval    src/eval/**
 *           May import the core, kernel, ports and runtime tiers. It must not
 *           import the server or ui tiers.
 *
 *   core    src/config.ts
 *           May import nothing but Node builtins. It is the shared
 *           configuration leaf.
 *
 * `src/lib/utils.ts` belongs to the ui tier: it re-exports the `cn`
 * class-name helper, which is a browser-side concern.
 *
 * Test files are not production modules of a layer. Two rules need a scoped
 * test exclusion: the kernel builtin/package rules (kernel tests import
 * vitest and `node:fs` to read generated docs) and the "only the server
 * layer may import eval" rule (the CLI's own `src/cli.eval.test.ts` belongs
 * to the CLI layer). Both are called out on the rules themselves.
 *
 * Paths are relative to the working directory, which is the repository root.
 */
module.exports = {
  forbidden: [
    {
      name: "no-circular",
      severity: "error",
      comment: "No import cycles under src/ and scripts/.",
      from: { path: "^(src|scripts)/" },
      to: { circular: true },
    },
    {
      name: "kernel-must-not-import-node-builtins",
      severity: "error",
      comment:
        "The kernel is pure and must not import Node builtins. Test files are " +
        "excluded: the test runner and its fixtures are not the kernel module.",
      from: { path: "^src/runtime/kernel/", pathNot: "\\.test\\.tsx?$" },
      to: { dependencyTypes: ["core"] },
    },
    {
      name: "kernel-must-not-import-first-party",
      severity: "error",
      comment:
        "The kernel may import only itself and zod; no other first-party module.",
      from: { path: "^src/runtime/kernel/" },
      to: { path: "^src/", pathNot: "^src/runtime/kernel/" },
    },
    {
      name: "kernel-may-import-only-zod-among-packages",
      severity: "error",
      comment:
        "The kernel may import only itself and zod; no other npm package. " +
        "Test files are excluded: they import the test runner.",
      from: { path: "^src/runtime/kernel/", pathNot: "\\.test\\.tsx?$" },
      to: { path: "^node_modules/(?!zod(/|$))" },
    },
    {
      name: "ports-must-not-import-node-builtins",
      severity: "error",
      comment: "The ports tier is type-only and must not import Node builtins.",
      from: { path: "^src/runtime/ports/" },
      to: { dependencyTypes: ["core"] },
    },
    {
      name: "ports-must-not-import-first-party-outside-kernel",
      severity: "error",
      comment: "The ports tier may import only itself and the kernel.",
      from: { path: "^src/runtime/ports/" },
      to: { path: "^src/", pathNot: "^src/runtime/(ports|kernel)/" },
    },
    {
      name: "ports-must-not-import-packages",
      severity: "error",
      comment: "The ports tier may import only itself and the kernel.",
      from: { path: "^src/runtime/ports/" },
      to: { path: "^node_modules/" },
    },
    {
      name: "ports-must-use-type-only-imports",
      severity: "error",
      comment:
        "The ports tier holds interfaces only: every dependency it declares " +
        "must be a type-only import.",
      from: { path: "^src/runtime/ports/" },
      to: { dependencyTypesNot: ["type-only"] },
    },
    {
      name: "eval-must-not-import-server",
      severity: "error",
      comment:
        "The eval tier must not import the server/CLI layer " +
        "(src/cli.ts, src/main.ts, src/daemon.ts, src/server.ts, src/server/).",
      from: { path: "^src/eval/" },
      to: { path: "^src/(cli|main|daemon|server)\\.ts$|^src/server/" },
    },
    {
      name: "eval-must-not-import-ui",
      severity: "error",
      comment: "The eval tier must not import the ui tier.",
      from: { path: "^src/eval/" },
      to: { path: "^src/(ui|components|lib)/" },
    },
    {
      name: "only-server-layer-may-import-eval",
      severity: "error",
      comment:
        "Only the server/CLI layer may import src/eval/. The CLI's own test " +
        "is part of that layer; no other layer is exempt.",
      from: {
        path: "^src/",
        pathNot:
          "^src/(eval/|(cli|main|daemon|server)\\.ts$|server/|cli\\.[^/]*\\.test\\.ts$)",
      },
      to: { path: "^src/eval/" },
    },
    {
      name: "ui-must-not-import-node-builtins",
      severity: "error",
      comment: "The ui tier must not import Node builtins.",
      from: { path: "^src/(ui|components|lib)/" },
      to: { dependencyTypes: ["core"] },
    },
    {
      name: "ui-must-not-import-server-modules",
      severity: "error",
      comment: "The ui tier must not import the server tier.",
      from: { path: "^src/(ui|components|lib)/" },
      to: { path: "^src/(cli|main|daemon|server)\\.ts$|^src/server/" },
    },
    {
      name: "ui-must-not-import-runtime",
      severity: "error",
      comment: "The ui tier must not import the runtime tier.",
      from: { path: "^src/(ui|components|lib)/" },
      to: { path: "^src/runtime/" },
    },
    {
      name: "ui-must-not-import-eval",
      severity: "error",
      comment: "The ui tier must not import the eval tier.",
      from: { path: "^src/(ui|components|lib)/" },
      to: { path: "^src/eval/" },
    },
    {
      name: "ui-must-not-import-core",
      severity: "error",
      comment: "The ui tier must not import the core tier.",
      from: { path: "^src/(ui|components|lib)/" },
      to: { path: "^src/config\\.ts$" },
    },
    {
      name: "ui-must-not-import-server-packages",
      severity: "error",
      comment: "The ui tier must not import the server-only npm packages.",
      from: { path: "^src/(ui|components|lib)/" },
      to: {
        path:
          "^node_modules/(express|cors)(/|$)" +
          "|^node_modules/@modelcontextprotocol/(express|node|server)(/|$)",
      },
    },
    {
      name: "server-must-not-import-ui",
      severity: "error",
      comment: "The server tier must not import the ui tier.",
      from: { path: "^src/(cli|main|daemon|server)\\.ts$|^src/server/" },
      to: { path: "^src/(ui|components|lib)/" },
    },
    {
      name: "runtime-must-not-import-server",
      severity: "error",
      comment: "The runtime tier must not import the server tier.",
      from: { path: "^src/runtime/" },
      to: { path: "^src/(cli|main|daemon|server)\\.ts$|^src/server/" },
    },
    {
      name: "runtime-must-not-import-ui",
      severity: "error",
      comment: "The runtime tier must not import the ui tier.",
      from: { path: "^src/runtime/" },
      to: { path: "^src/(ui|components|lib)/" },
    },
    {
      name: "runtime-must-not-import-eval",
      severity: "error",
      comment: "The runtime tier must not import the eval tier.",
      from: { path: "^src/runtime/" },
      to: { path: "^src/eval/" },
    },
    {
      name: "core-must-not-import-packages",
      severity: "error",
      comment:
        "src/config.ts may import only Node builtins; no npm package at all.",
      from: { path: "^src/config\\.ts$" },
      to: { path: "^node_modules/" },
    },
    {
      name: "core-must-not-import-first-party",
      severity: "error",
      comment:
        "src/config.ts is the configuration leaf and imports no first-party module.",
      from: { path: "^src/config\\.ts$" },
      to: { path: "^src/" },
    },
  ],
  options: {
    // The TypeScript sources are read with dependency-cruiser's own
    // TypeScript support: the TypeScript compiler of the project transpiles
    // them, so the graph holds the runtime dependencies. (The parser option
    // is deliberately not set: "tsc" would extract the dependencies with the
    // compiler as well, but the default keeps the graph the runtime one.)
    //
    // The "@/*" path alias of tsconfig.json is resolved by
    // tsconfig-paths-webpack-plugin, which reads the tsconfig itself.
    tsConfig: { fileName: "tsconfig.json" },
    // Pinned to false: the graph holds the runtime dependencies, which is
    // what the tier rules are about, and the gate does not depend on which
    // parsers happen to be installed.
    tsPreCompilationDeps: false,
    doNotFollow: { path: "node_modules" },
  },
};
