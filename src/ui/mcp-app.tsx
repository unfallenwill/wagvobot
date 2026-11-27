/**
 * Demo UI of the wagvobot scaffold.
 *
 * Written in React with Tailwind CSS v4 and shadcn/ui, on top of the MCP Apps
 * `useApp` hook: the page talks to the host through the MCP App bridge and
 * calls the demo tool on the server. It is bundled into a single HTML file by
 * `vite-plugin-singlefile`, so nothing here may reference an external asset.
 *
 * @file The demo MCP App of the wagvobot scaffold.
 */
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import type { CallToolResult } from "@modelcontextprotocol/client";
import {
  useApp,
  useDocumentTheme,
  useHostStyles,
} from "@modelcontextprotocol/ext-apps/react";
import { CircleAlertIcon, InfoIcon, SendIcon } from "lucide-react";

import "@/index.css";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";

const TOOL_NAME = "wagvobot-demo";
const DEFAULT_MESSAGE = "hello from the wagvobot scaffold";

type Phase =
  "connecting" | "connected" | "calling" | "done" | "error" | "cancelled";

const PHASE_META: Record<
  Phase,
  {
    label: string;
    variant: "default" | "secondary" | "destructive" | "outline";
  }
> = {
  connecting: { label: "connecting…", variant: "secondary" },
  connected: { label: "connected", variant: "outline" },
  calling: { label: "calling…", variant: "secondary" },
  done: { label: "done", variant: "default" },
  error: { label: "error", variant: "destructive" },
  cancelled: { label: "cancelled", variant: "outline" },
};

/**
 * Renders a tool result as the plain text the UI shows.
 *
 * @param result - The result the host delivered.
 * @returns The text parts of the result, or its structured content.
 */
export function describeResult(result: CallToolResult): string {
  const text = (result.content ?? [])
    .map((item) => (item.type === "text" ? item.text : `[${item.type}]`))
    .join("\n");
  return text || JSON.stringify(result.structuredContent ?? {}, null, 2);
}

/**
 * The demo MCP App.
 *
 * @returns The React element of the demo page.
 */
export function WagvobotApp() {
  const [message, setMessage] = useState(DEFAULT_MESSAGE);
  const [output, setOutput] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>("connecting");
  const [error, setError] = useState<string | null>(null);

  // The `useApp` hook creates and connects the MCP App. Handlers registered in
  // `onAppCreated` are in place before the initialization handshake, which the
  // MCP App protocol requires.
  const {
    app,
    isConnected,
    error: connectionError,
  } = useApp({
    appInfo: { name: "WagvobBot Demo", version: "1.0.0" },
    capabilities: {},
    onAppCreated: (app) => {
      app.ontoolinput = (params) => {
        console.info("[wagvobot-demo] tool input:", params);
      };

      app.ontoolresult = (result) => {
        console.info("[wagvobot-demo] tool result:", result);
        setOutput(describeResult(result));
        setPhase("done");
      };

      app.ontoolcancelled = (params) => {
        console.info("[wagvobot-demo] tool call cancelled:", params.reason);
        setError(params.reason ?? "The tool call was cancelled by the host.");
        setPhase("cancelled");
      };

      app.onteardown = async () => {
        console.info("[wagvobot-demo] app is being torn down");
        return {};
      };
    },
  });

  // Applies the host style variables and fonts (and `data-theme`) to the page.
  useHostStyles(app, app?.getHostContext());

  // The shadcn/ui theme switch uses a `.dark` class; keep it in sync with the
  // theme the host exposes.
  const theme = useDocumentTheme();
  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
  }, [theme]);

  useEffect(() => {
    if (isConnected) {
      setPhase((current) => (current === "connecting" ? "connected" : current));
    }
  }, [isConnected]);

  useEffect(() => {
    if (connectionError) {
      setError(connectionError.message);
      setPhase("error");
    }
  }, [connectionError]);

  async function callTool(): Promise<void> {
    if (!app) return;
    setPhase("calling");
    setError(null);
    try {
      const result = await app.callServerTool({
        name: TOOL_NAME,
        arguments: { message },
      });
      setOutput(describeResult(result));
      setPhase("done");
    } catch (err) {
      console.error(err);
      setError(err instanceof Error ? err.message : String(err));
      setPhase("error");
    }
  }

  const status = PHASE_META[phase];
  const busy = phase === "connecting" || phase === "calling";

  return (
    <main className="mx-auto flex w-full max-w-md flex-col gap-4 p-4 sm:p-6">
      <header className="flex flex-col gap-1">
        <div className="flex items-center justify-between gap-2">
          <h1 className="font-heading text-xl font-semibold tracking-tight">
            WagvobBot Demo
          </h1>
          <Badge variant="secondary">scaffold</Badge>
        </div>
        <p className="text-sm text-muted-foreground">
          React + Tailwind CSS v4 + shadcn/ui, bundled into a single MCP App
          resource.
        </p>
      </header>

      <Alert>
        <InfoIcon />
        <AlertTitle>Scaffold demo only</AlertTitle>
        <AlertDescription>
          This app has no business behaviour yet.
        </AlertDescription>
      </Alert>

      <Card>
        <CardHeader>
          <CardTitle>Server status</CardTitle>
          <CardDescription>
            Connection between this UI and the MCP host.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex items-center gap-2">
          <Badge variant={status.variant}>{status.label}</Badge>
          {busy ? <Spinner /> : null}
        </CardContent>
      </Card>

      {error ? (
        <Alert variant="destructive">
          <CircleAlertIcon />
          <AlertTitle>
            {phase === "cancelled"
              ? "Tool call cancelled"
              : "Something went wrong"}
          </AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle>Call a tool</CardTitle>
          <CardDescription>
            Invokes <code className="font-mono text-xs">{TOOL_NAME}</code> on
            the server through the host bridge.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void callTool();
            }}
          >
            <FieldGroup>
              <Field>
                <FieldLabel htmlFor="message">Message to echo</FieldLabel>
                <Input
                  id="message"
                  value={message}
                  onChange={(event) => setMessage(event.target.value)}
                  disabled={!isConnected}
                  autoComplete="off"
                />
                <FieldDescription>
                  The demo tool echoes this text back.
                </FieldDescription>
              </Field>
              <Button type="submit" disabled={!app || busy}>
                {phase === "calling" ? (
                  <Spinner data-icon="inline-start" />
                ) : (
                  <SendIcon data-icon="inline-start" />
                )}
                {phase === "calling" ? "Calling…" : "Call wagvobot-demo"}
              </Button>
            </FieldGroup>
          </form>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Tool result</CardTitle>
          <CardDescription>Raw result returned by the server.</CardDescription>
        </CardHeader>
        <CardContent>
          {output ? (
            <pre className="overflow-x-auto rounded-lg bg-muted p-3 font-mono text-xs break-words whitespace-pre-wrap text-foreground">
              {output}
            </pre>
          ) : (
            <p className="text-sm text-muted-foreground">No result yet.</p>
          )}
        </CardContent>
      </Card>
    </main>
  );
}

const container = document.getElementById("root");
if (!container) {
  throw new Error("Root element #root was not found");
}

createRoot(container).render(<WagvobotApp />);
