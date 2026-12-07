// Codex CLI adapter: `codex exec --json` per turn, `codex exec resume <thread>` to continue.
// Codex has no flag for extra system instructions, so they open the first prompt of each thread.
import { describeTool, runJsonLines } from "./process.js";

export const codexProvider = {
  id: "codex",
  label: "Codex",
  models: ["", "gpt-5-codex", "gpt-5"],
  permissionModes: ["bypassPermissions", "workspace-write", "read-only"],

  /** @param {import("./index.js").TurnInput} input */
  async runTurn({ agent, prompt, systemPrompt, mcp, signal, onEvent }) {
    const command = process.env.OPENNA_CODEX_PATH || "codex";
    const fullPrompt = !agent.sessionId && systemPrompt ? `${systemPrompt}\n\n---\n\n${prompt}` : prompt;
    const args = buildCodexArgs({ agent, mcp, prompt: fullPrompt });
    const state = createCodexParser(onEvent);

    const { code, stderr } = await runJsonLines({ command, args, cwd: agent.workspace, signal, onJson: state.handle });

    const result = state.result();
    if (result.error) throw new Error(result.error);
    if (code !== 0) {
      throw new Error(`codex exited with code ${code}${stderr ? `: ${stderr.trim().split("\n").slice(-3).join(" ")}` : ""}`);
    }
    return { sessionId: result.sessionId, finalText: result.finalText };
  },
};

export function buildCodexArgs({ agent, mcp, prompt }) {
  const args = ["exec", "--json", "--skip-git-repo-check"];
  const mode = agent.permissionMode || "bypassPermissions";
  if (mode === "bypassPermissions") args.push("--dangerously-bypass-approvals-and-sandbox");
  else args.push("--sandbox", mode);
  if (agent.model) args.push("--model", agent.model);
  if (mcp) args.push("-c", `mcp_servers.openna.url=${JSON.stringify(mcp.url)}`);
  if (agent.sessionId) args.push("resume", agent.sessionId);
  args.push(prompt);
  return args;
}

/** Turns Codex `exec --json` events into Openna turn events. Exported for tests. */
export function createCodexParser(onEvent) {
  let sessionId = null;
  let lastText = "";
  let error = null;

  const handle = (event) => {
    if (!event || typeof event !== "object") return;
    switch (event.type) {
      case "thread.started":
        if (event.thread_id) {
          sessionId = event.thread_id;
          onEvent({ type: "session", sessionId });
        }
        break;
      case "item.started": {
        const item = event.item ?? {};
        if (item.type === "command_execution") onEvent({ type: "activity", text: describeTool("shell", { command: item.command }) });
        break;
      }
      case "item.completed": {
        const item = event.item ?? {};
        if (item.type === "agent_message" && item.text?.trim()) {
          lastText = item.text;
          onEvent({ type: "text", text: item.text });
        } else if (item.type === "file_change") {
          const paths = (item.changes ?? []).map((c) => `${c.kind ?? "edit"} ${c.path}`).join(", ");
          onEvent({ type: "activity", text: `files: ${paths}` });
        } else if (item.type === "mcp_tool_call") {
          onEvent({ type: "activity", text: describeTool(`${item.server}.${item.tool}`, item.arguments) });
        } else if (item.type === "web_search") {
          onEvent({ type: "activity", text: describeTool("web_search", { query: item.query }) });
        } else if (item.type === "error" && item.message) {
          onEvent({ type: "activity", text: `⚠ ${item.message}` });
        }
        break;
      }
      case "turn.failed":
        error = event.error?.message || "Codex turn failed";
        break;
      case "error":
        error = event.message || "Codex error";
        break;
    }
  };

  return { handle, result: () => ({ sessionId, finalText: lastText, error }) };
}
