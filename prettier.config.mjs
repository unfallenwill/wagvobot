/**
 * Prettier configuration for the wagvobot repository.
 *
 * The values codify the conventions the code already follows: double quotes,
 * semicolons, two-space indentation, trailing commas and 80-column lines.
 *
 * The scope of the formatter is deliberately narrow (see the `format` and
 * `format:check` scripts in package.json and .prettierignore):
 *   - `src/**` except `src/components/ui/**` (shadcn-generated)
 *   - `scripts/**` (the standalone manual scripts)
 *   - the Markdown files and the root configuration files
 *
 * `src/components/ui/` is excluded so that re-running `shadcn add` produces no
 * diff; `package-lock.json` is machine-generated; `.claude/` holds the user's
 * own permission settings and is not project source.
 *
 * @type {import("prettier").Config}
 */
const config = {
  printWidth: 80,
  tabWidth: 2,
  useTabs: false,
  semi: true,
  singleQuote: false,
  trailingComma: "all",
  bracketSpacing: true,
  arrowParens: "always",
  endOfLine: "lf",
};

export default config;
