/**
 * ESLint configuration for the documentation-comment gate.
 *
 * ESLint is the second, narrow linter of this repository: it runs the
 * documentation-comment rules only. The general lint rules, the comment style
 * and the cyclomatic complexity belong to oxlint, the cognitive complexity to
 * Biome, the format to Prettier and the dependency direction to
 * dependency-cruiser. No rule is enforced twice.
 *
 * The seventeen documentation rules of the project are distributed like this:
 *
 *   tsdoc/syntax                     eslint-plugin-tsdoc
 *   jsdoc/require-jsdoc              eslint-plugin-jsdoc
 *   jsdoc/require-description        eslint-plugin-jsdoc
 *   jsdoc/check-param-names          eslint-plugin-jsdoc
 *   jsdoc/require-throws             eslint-plugin-jsdoc
 *   jsdoc/no-types                   eslint-plugin-jsdoc
 *   jsdoc/informative-docs           eslint-plugin-jsdoc
 *   jsdoc/require-template           eslint-plugin-jsdoc
 *   jsdoc/check-template-names       eslint-plugin-jsdoc
 *   jsdoc/require-returns-check      eslint-plugin-jsdoc
 *   jsdoc/no-missing-syntax          eslint-plugin-jsdoc
 *   jsdoc/require-file-overview      eslint-plugin-jsdoc
 *
 *   jsdoc/require-param              oxlint (jsdoc plugin)
 *   jsdoc/require-param-description  oxlint (jsdoc plugin)
 *   jsdoc/require-returns            oxlint (jsdoc plugin)
 *   jsdoc/require-returns-description oxlint (jsdoc plugin)
 *   jsdoc/no-blank-blocks            oxlint (jsdoc plugin)
 */
import jsdoc from "eslint-plugin-jsdoc";
import tsdoc from "eslint-plugin-tsdoc";
import tseslint from "typescript-eslint";

/** The first-party sources the gate covers. */
const SOURCE_FILES = ["src/**/*.ts", "src/**/*.tsx"];

/** The shadcn components are generated; the contract exempts them. */
const GENERATED_FILES = ["src/components/ui/**"];

/**
 * Files that do not need documentation of their own.
 *
 * A JSDoc block on a test helper or on a configuration file adds no value,
 * so the rules that ask for documentation do not apply to them. The rules
 * that check the content of a comment stay in force.
 */
const EXEMPT_FILES = ["**/*.test.ts", "**/*.test.tsx", "*.config.ts"];

/** The rules that ask for documentation to be present. */
const DOCUMENTATION_RULES = {
  "jsdoc/require-jsdoc": "off",
  "jsdoc/require-description": "off",
  "jsdoc/require-throws": "off",
  "jsdoc/require-template": "off",
  "jsdoc/no-missing-syntax": "off",
  "jsdoc/require-file-overview": "off",
};

export default tseslint.config(
  {
    ignores: [
      "node_modules/**",
      "dist/**",
      "coverage/**",
      ".claude/**",
      ".husky/**",
      ...GENERATED_FILES,
    ],
  },
  {
    files: SOURCE_FILES,
    plugins: { jsdoc, tsdoc },
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: { ecmaVersion: "latest", sourceType: "module" },
    },
    settings: { jsdoc: { mode: "typescript" } },
    rules: {
      // The TypeScript documentation comments follow the TSDoc standard.
      "tsdoc/syntax": "error",

      // Every exported symbol carries a JSDoc block.
      "jsdoc/require-jsdoc": [
        "error",
        {
          publicOnly: true,
          require: { FunctionDeclaration: true },
          exemptEmptyFunctions: true,
          contexts: [
            "TSInterfaceDeclaration",
            "TSTypeAliasDeclaration",
            "VariableDeclaration",
          ],
        },
      ],

      // A JSDoc block says what the thing does, not only what it is called.
      "jsdoc/require-description": ["error", { contexts: ["any"] }],

      // The @param tags name the parameters of the signature.
      "jsdoc/check-param-names": "error",

      // A function that throws says so.
      "jsdoc/require-throws": "error",

      // The types are in the signature; repeating them in the comment is noise.
      "jsdoc/no-types": "error",

      // A comment that only restates the identifier adds nothing.
      "jsdoc/informative-docs": "error",

      // A generic function names its type parameter.
      "jsdoc/require-template": "error",

      // The @template names are the ones the signature uses.
      "jsdoc/check-template-names": "error",

      // A @returns tag belongs to a function that returns something.
      "jsdoc/require-returns-check": "error",

      // A JSDoc block is never empty. This rule is shared with oxlint, which
      // reports the same violation first.
      "jsdoc/no-blank-blocks": "error",

      // A file must carry a documented structure. The rule's "comment"
      // option matches the plugin's own context names, not JSDoc tag names,
      // so the check is expressed on the context: every file in scope has at
      // least one JSDoc block.
      "jsdoc/no-missing-syntax": ["error", { contexts: [{ context: "any" }] }],
      "jsdoc/require-file-overview": "error",
    },
  },
  {
    files: EXEMPT_FILES,
    rules: DOCUMENTATION_RULES,
  },
);
