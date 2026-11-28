/**
 * Dependency-direction rules for the wagvobot repository.
 *
 * The repository has four tiers:
 *
 *   core    src/config.ts
 *           May import nothing but Node builtins. It is the shared
 *           configuration leaf.
 *
 *   runtime src/runtime/**
 *           May import the core tier and the runtime tier. This tier owns the
 *           ACP client layer, the agent adapters, the agent registry and the
 *           scripted agent the tests use. It runs in Node.
 *
 *   server  src/cli.ts, src/main.ts, src/daemon.ts, src/server.ts
 *           May import the core tier, the runtime tier and the other server
 *           modules. This tier owns the daemon, the CLI and the MCP server.
 *
 *   ui      src/ui/**, src/components/**, src/lib/**
 *           May import the ui tier only. This tier becomes the single
 *           self-contained HTML resource, so keeping `node:*` and the server
 *           modules out of it is what guarantees the bundle stays
 *           self-contained and free of Node polyfills.
 *
 * `src/lib/utils.ts` belongs to the ui tier: it re-exports the `cn`
 * class-name helper, which is a browser-side concern.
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
