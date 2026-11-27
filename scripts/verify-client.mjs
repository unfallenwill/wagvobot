/**
 * Independent MCP Streamable HTTP client used to verify the daemon.
 *
 * It runs in its own process and talks to the daemon over HTTP only:
 *   initialize -> tools/list -> tools/call -> resources/read
 *
 * Usage:
 *   node scripts/verify-client.mjs [endpointUrl]
 *
 * The endpoint defaults to http://127.0.0.1:3001/mcp and can be overridden
 * with the WAGVOBOT_MCP_URL environment variable.
 */
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";

const endpoint =
  process.argv[2] ??
  process.env.WAGVOBOT_MCP_URL ??
  "http://127.0.0.1:3001/mcp";
const client = new Client({ name: "wagvobot-verify-client", version: "1.0.0" });

let failed = false;

try {
  console.log(`[verify] endpoint = ${endpoint}`);

  // --- 1. initialize -----------------------------------------------------
  const transport = new StreamableHTTPClientTransport(new URL(endpoint));
  await client.connect(transport);
  console.log(
    `[verify] initialize OK -> serverInfo = ${JSON.stringify(client.getServerVersion?.() ?? null)}`,
  );

  // --- 2. tools/list -----------------------------------------------------
  const listed = await client.listTools();
  console.log(`[verify] tools/list OK -> ${listed.tools.length} tool(s)`);
  console.log(JSON.stringify(listed.tools, null, 2));

  const appTool = listed.tools.find((tool) => tool._meta?.ui?.resourceUri);
  if (!appTool) {
    throw new Error("no tool with _meta.ui.resourceUri was listed");
  }
  const resourceUri = appTool._meta.ui.resourceUri;
  console.log(
    `[verify] app tool = ${appTool.name}, resourceUri = ${resourceUri}`,
  );

  // --- 3. tools/call -----------------------------------------------------
  const callResult = await client.callTool({
    name: appTool.name,
    arguments: {},
  });
  console.log("[verify] tools/call OK ->");
  console.log(JSON.stringify(callResult, null, 2));
  if (!callResult.content?.some((item) => item.type === "text")) {
    throw new Error("the tool result has no text content fallback");
  }

  // --- 4. resources/read -------------------------------------------------
  const readResult = await client.readResource({ uri: resourceUri });
  const html = (readResult.contents ?? [])
    .map((item) => item.text ?? "")
    .join("\n");
  console.log("[verify] resources/read OK ->");
  console.log(
    JSON.stringify(
      {
        uri: resourceUri,
        count: readResult.contents?.length ?? 0,
        mimeType: readResult.contents?.[0]?.mimeType ?? null,
        htmlLength: html.length,
        htmlStartsWith: html.slice(0, 120),
        looksLikeHtml: /<html/i.test(html) || /<!doctype html/i.test(html),
        singleFile:
          !/<script[^>]+src=["'](?!data:)/i.test(html) &&
          !/<link[^>]+href=["'](?!data:)/i.test(html),
      },
      null,
      2,
    ),
  );
  if (!/<html/i.test(html) && !/<!doctype html/i.test(html)) {
    throw new Error("the UI resource did not return HTML");
  }

  console.log("[verify] ALL STEPS PASSED");
} catch (error) {
  failed = true;
  console.error("[verify] FAILED:", error?.message ?? error);
} finally {
  try {
    await client.close();
  } catch {
    // The client was already closed.
  }
}

process.exit(failed ? 1 : 0);
