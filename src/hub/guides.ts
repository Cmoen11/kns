// Getting-started paths of the Tools hub. They live on existing entries. Each step names its keys and
// command and has a "Do it" button that runs the step's action through the same Try resolution
// (current object, the pane that holds it). Steps that would change something only open their
// action's own dialog. docs/tools.md#start-local-dev and #start-agent hold the same text.
import type { ActionId } from "../actions";
import type { ToolEntry, ToolId, TryNeeds } from "./catalog";

/** A live check that a step is done, computed by the view from stores (src/hub/GuideSteps). */
export type GuideCheck = "connected" | "forward" | "envOpen" | "devSetUp" | "mcpOn" | "client";

export interface GuideStep {
  title: string;
  /** Inline `code` or `@action.id` for a live keybinding. */
  body: string;
  /** the button: runs `action` like a Try (needs decides where) */
  run?: { action: ActionId; needs: TryNeeds; label: string; writes?: boolean };
  /** a `:` line that does the same, typed where `run` would run */
  command?: string;
  done?: GuideCheck;
  optional?: boolean;
}

export interface Guide {
  id: "start-investigate" | "start-local-dev" | "start-agent";
  /** the hub entry that shows it */
  tool: ToolId;
  title: string;
  summary: string;
  steps: readonly GuideStep[];
}

export const GUIDES: readonly Guide[] = [
  {
    id: "start-investigate",
    tool: "why",
    title: "Investigate a failing workload",
    summary: "Choose a fault, check Why and the logs, then return to the same row",
    steps: [
      {
        title: "Choose a fault",
        body: "Open the affected objects and select a row. If you already have a workload selected, continue below.",
        run: { action: "health.faults", needs: "none", label: "Open faults" },
        command: ":faults",
      },
      {
        title: "Check the explanation",
        body: "In Faults, `@faults.why` shows the diagnosis. Check the exit reason and the evidence before opening a log.",
        run: { action: "res.why", needs: "row", label: "Why" },
      },
      {
        title: "Read the logs",
        body: "In Faults, use `@faults.logs` for current logs. After a restart, try `@faults.previous` for the previous container.",
        run: { action: "res.logs", needs: "row", label: "Logs" },
      },
      {
        title: "Return to the object",
        body: "From the log preview, `@filter.clear` restores the diagnosis on the same row. From a full view, `@history.back` returns to the previous view.",
      },
    ],
  },
  {
    id: "start-local-dev",
    tool: "env",
    title: "Local development against a service",
    summary: "Reach a service from your machine, or run its workload locally with its env",
    steps: [
      {
        title: "Find the service",
        body: "Use `@palette.open` and type `svc` or `deploy`. You can also run `:svc <namespace>` and select a row.",
        run: { action: "palette.open", needs: "none", label: "Open the palette" },
        done: "connected",
      },
      {
        title: "Just talk to it: forward a port",
        body: "`@pf.start` on the Service forwards a port to a ready pod. In `:pf`, `@pf.copyUrl` copies a connection string and `@pf.openBrowser` opens HTTP in the browser.",
        run: { action: "pf.start", needs: "row", label: "Forward the cursor row" },
        done: "forward",
      },
      {
        title: "HTTP by name (optional)",
        body: "`:dev names on` routes `http://<name>.<namespace>.localhost:7080` to your forwards, so you need not remember ports.",
        command: ":dev names on",
        optional: true,
      },
      {
        title: "Run it locally: read its env",
        body: "Use `@dev.fromWorkload` on the workload to see its environment, sources and dependencies. Check warnings for consumer groups and migrations.",
        run: { action: "dev.fromWorkload", needs: "workload", label: "Env of the cursor workload" },
        command: ":env",
        done: "envOpen",
      },
      {
        title: "Save it as a dev set",
        body: "In the env view, use `@env.toggleKey` to change which keys to include. Use `@env.saveSet` to save the forwards and env settings together.",
        run: { action: "env.saveSet", needs: "envPane", label: "Save as dev set", writes: true },
      },
      {
        title: "Start the set and export the env",
        body: "Open dev sets with `@dev.picker`. Use `@list.accept` to start a set and `@picker.devDown` to stop it. In the env view, `@env.export` lets you review the selection before export.",
        run: { action: "dev.picker", needs: "none", label: "Open the dev sets" },
        command: ":dev up <name>",
        done: "devSetUp",
      },
    ],
  },
  {
    id: "start-agent",
    tool: "mcp",
    title: "Connect an agent",
    summary: "Let Claude Code read the cluster through kns and ask you before it changes anything",
    steps: [
      {
        title: "Turn on the server and get the command",
        body: "Connect an agent… (or `:mcp setup`) turns on the local MCP server, names the agent, sets what it may do in this context (`read`, or `propose` to ask for changes) and copies the command that registers kns with the agent. The token is shown nowhere else.",
        run: { action: "agents.connect", needs: "none", label: "Connect an agent…", writes: true },
        command: ":mcp setup",
        done: "mcpOn",
      },
      {
        title: "Register kns with the agent",
        body: "Paste the copied command in a terminal (for Claude Code it runs `claude mcp add … kns http://127.0.0.1:7099/mcp …`), then run `/mcp` in Claude Code: kns shows as connected and the agent appears under `:agents`.",
        done: "client",
      },
      {
        title: "Ask about what you look at",
        body: "Put the cursor on an object and ask the agent, for example \"why is this pod broken?\": it reads your selection (`get_selection`) and kns's findings (`explain_why`), redacted.",
      },
      {
        title: "Review what it asks to do",
        body: "Use `@proposals.next` to review the proposed actions together. Approve, reject with a reason or leave the request for later.",
        run: { action: "proposals.next", needs: "none", label: "Review a request" },
        command: ":proposals",
      },
      {
        title: "See and revoke",
        body: "`:agents` lists clients, policies and calls. Use `@agents.revoke` to revoke an agent and end its requests and forwards, or `@agents.stopServer` to stop the server.",
        run: { action: "agents.open", needs: "none", label: "Open the agents view" },
        command: ":agents",
      },
    ],
  },
];

export const guideForTool = (id: ToolId): Guide | undefined => GUIDES.find((g) => g.tool === id);
export const guideById = (id: string): Guide | undefined => GUIDES.find((g) => g.id === id);

/** A step as a tool entry, so its button resolves and runs like "Try it" (src/hub/model resolveTry). */
export function stepAsTool(tool: ToolEntry, step: GuideStep): ToolEntry | null {
  if (!step.run) return null;
  return { ...tool, try: { action: step.run.action, needs: step.run.needs, writes: step.run.writes, label: step.run.label }, built: () => true };
}
