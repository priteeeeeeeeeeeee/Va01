// Claude Code adapter: one `claude -p` process per turn, resumed by session id, streaming
// `--output-format stream-json`. Openna's own tools reach the CLI as an HTTP MCP server.
import { describeTool, runJsonLines } from "./process.js";

export const claudeProvider = {
  id: "claude",
  label: "Claude Code",
  models: ["", "opus", "sonnet", "haiku"],
  permissionModes: ["bypassPermissions", "acceptEdits", "default", "plan"],

  /** @param {import("./index.js").TurnInput} input */
  async runTurn({ agent, prompt, systemPrompt, mcp, signal, onEvent }) {
    const command = process.env.OPENNA_CLAUDE_PATH || "claude";
    const args = buildClaudeArgs({ agent, systemPrompt, mcp });
    const state = createClaudeParser(onEvent);

    const { code, stderr } = await runJsonLines({
      command,
      args,
      cwd: agent.workspace,
      signal,
      onJson: state.handle,
      // The prompt goes on stdin so long or multi-line prompts never hit argv limits.
      stdin: prompt,
    });

    const result = state.result();
    if (result.error) throw new Error(result.error);
    if (code !== 0 && !result.gotResult) {
      throw new Error(`claude exited with code ${code}${stderr ? `: ${stderr.trim().split("\n").slice(-3).join(" ")}` : ""}`);
    }
    return { sessionId: result.sessionId, finalText: result.finalText };
  },
};

export function buildClaudeArgs({ agent, systemPrompt, mcp }) {
  const args = ["-p", "--output-format", "stream-json", "--verbose"];
  if (agent.sessionId) args.push("--resume", agent.sessionId);
  if (agent.model) args.push("--model", agent.model);
  args.push("--permission-mode", agent.permissionMode || "bypassPermissions");
  if (systemPrompt) args.push("--append-system-prompt", systemPrompt);
  if (mcp) {
    const config = { mcpServers: { openna: { type: "http", url: mcp.url } } };
    args.push("--mcp-config", JSON.stringify(config));
    // Openna's tools never need a permission prompt, whatever the agent's mode.
    args.push("--allowedTools", "mcp__openna");
  }
  return args;
}

/** Turns Claude stream-json events into Openna turn events. Exported for tests. */
export function createClaudeParser(onEvent) {
  let sessionId = null;
  let finalText = "";
  let gotResult = false;
  let error = null;
  let lastText = "";

  const handle = (event) => {
    if (!event || typeof event !== "object") return;
    if (event.session_id && event.session_id !== sessionId) {
      sessionId = event.session_id;
      onEvent({ type: "session", sessionId });
    }
    if (event.type === "assistant" && event.message?.content && !event.parent_tool_use_id) {
      for (const block of event.message.content) {
        if (block.type === "text" && block.text?.trim()) {
          lastText = block.text;
          onEvent({ type: "text", text: block.text });
        } else if (block.type === "tool_use") {
          onEvent({ type: "activity", text: describeTool(toolName(block.name), block.input) });
        }
      }
    } else if (event.type === "result") {
      gotResult = true;
      if (event.is_error || (event.subtype && event.subtype !== "success")) {
        error = event.result || event.api_error_status || event.subtype || "Claude reported an error";
      } else {
        finalText = typeof event.result === "string" && event.result ? event.result : lastText;
      }
    }
  };

  return {
    handle,
    result: () => ({ sessionId, finalText: finalText || lastText, gotResult, error: error ? String(error) : null }),
  };
}

function toolName(name = "") {
  // mcp__openna__send_message -> openna.send_message
  const m = /^mcp__([^_]+(?:_[^_]+)*)__(.+)$/.exec(name);
  return m ? `${m[1]}.${m[2]}` : name;
}
