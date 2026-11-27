import { fileURLToPath, URL } from "node:url";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

/**
 * The UI is bundled into ONE self-contained HTML file so that it can be served
 * as a single MCP resource (`resources/read`), which is what an MCP App
 * requires: the host renders the resource, and the page may not load any
 * external script, stylesheet or image.
 *
 * INPUT is passed by the npm scripts, e.g. `cross-env INPUT=mcp-app.html vite build`.
 */
const INPUT = process.env.INPUT;
if (!INPUT) {
  throw new Error("INPUT environment variable is not set");
}

const isDevelopment = process.env.NODE_ENV === "development";

export default defineConfig({
  plugins: [react(), tailwindcss(), viteSingleFile()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
    },
  },
  build: {
    sourcemap: isDevelopment ? "inline" : undefined,
    cssMinify: !isDevelopment,
    minify: !isDevelopment,
    rollupOptions: {
      input: INPUT,
    },
    outDir: "dist",
    // `dist/` also holds the compiled CLI (`dist/cli.js`), so it must not be wiped.
    emptyOutDir: false,
  },
});
