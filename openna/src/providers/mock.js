// A provider with no AI behind it, for demos and tests. It answers with a canned reply and, when the
// prompt contains a line like `@Name: text`, sends that text to the named agent through the same MCP
// endpoint a real CLI would use, so the whole agent-to-agent path runs without any model.
import { abortError } from "./process.js";

export const mockProvider = {
  id: "mock",
  label: "Mock (ทดสอบ ไม่ใช้ AI)",
  models: [""],
  permissionModes: ["bypassPermissions"],

  /** @param {import("./index.js").TurnInput} input */
  async runTurn({ agent, prompt, mcp, signal, onEvent }) {
    const sessionId = agent.sessionId ?? `mock-${agent.id}`;
    onEvent({ type: "session", sessionId });
    await delay(Number(process.env.OPENNA_MOCK_DELAY_MS ?? 150), signal);

    for (const line of prompt.split("\n")) {
      const m = /^@([^:]+):\s*(.+)$/.exec(line.trim());
      if (!m || !mcp) continue;
      onEvent({ type: "activity", text: `openna.send_message: ${m[1].trim()}` });
      const result = await callTool(mcp.url, "send_message", { to: m[1].trim(), text: m[2], expect_reply: true }, signal);
      onEvent({ type: "activity", text: result });
    }

    const firstLine = prompt.trim().split("\n").at(-1) ?? "";
    const text = `[${agent.name}] ได้รับแล้ว: ${firstLine.slice(0, 200)}`;
    onEvent({ type: "text", text });
    return { sessionId, finalText: text };
  },
};

async function callTool(url, name, args, signal) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    signal,
  });
  const body = await res.json();
  return body.result?.content?.map((c) => c.text).join("\n") ?? body.error?.message ?? "no result";
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(abortError());
      },
      { once: true },
    );
  });
}
