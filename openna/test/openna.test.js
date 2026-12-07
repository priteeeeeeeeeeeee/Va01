import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { Store } from "../src/db.js";
import { buildClaudeArgs, createClaudeParser } from "../src/providers/claude.js";
import { buildCodexArgs, createCodexParser } from "../src/providers/codex.js";
import { createOpenna } from "../src/server.js";

const TOKEN = "test-token";

function tempHome() {
  return mkdtempSync(join(tmpdir(), "openna-test-"));
}

async function waitFor(check, { timeout = 5000, interval = 20 } = {}) {
  const start = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - start > timeout) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, interval));
  }
}

describe("provider parsers", () => {
  test("claude stream-json: session, text, tool use, result", () => {
    const events = [];
    const parser = createClaudeParser((e) => events.push(e));
    parser.handle({ type: "system", subtype: "init", session_id: "s1" });
    parser.handle({
      type: "assistant",
      session_id: "s1",
      parent_tool_use_id: null,
      message: { content: [{ type: "tool_use", name: "mcp__openna__send_message", input: { to: "Bob", text: "hi" } }] },
    });
    parser.handle({ type: "assistant", session_id: "s1", parent_tool_use_id: "sub", message: { content: [{ type: "text", text: "subagent text" }] } });
    parser.handle({ type: "assistant", session_id: "s1", message: { content: [{ type: "text", text: "Done." }] } });
    parser.handle({ type: "result", subtype: "success", is_error: false, result: "Done.", session_id: "s1" });
    assert.deepEqual(events, [
      { type: "session", sessionId: "s1" },
      { type: "activity", text: "openna.send_message: Bob" },
      { type: "text", text: "Done." },
    ]);
    assert.deepEqual(parser.result(), { sessionId: "s1", finalText: "Done.", gotResult: true, error: null });
  });

  test("claude result error is reported", () => {
    const parser = createClaudeParser(() => {});
    parser.handle({ type: "result", subtype: "error_during_execution", is_error: true, session_id: "s" });
    assert.equal(parser.result().error, "error_during_execution");
  });

  test("claude args resume the session and register the MCP server", () => {
    const args = buildClaudeArgs({
      agent: { sessionId: "abc", model: "sonnet", permissionMode: "acceptEdits" },
      systemPrompt: "be nice",
      mcp: { url: "http://127.0.0.1:1/mcp/a/t" },
    });
    assert.deepEqual(args.slice(0, 4), ["-p", "--output-format", "stream-json", "--verbose"]);
    assert.ok(args.includes("--resume") && args[args.indexOf("--resume") + 1] === "abc");
    assert.equal(args[args.indexOf("--permission-mode") + 1], "acceptEdits");
    assert.deepEqual(JSON.parse(args[args.indexOf("--mcp-config") + 1]), {
      mcpServers: { openna: { type: "http", url: "http://127.0.0.1:1/mcp/a/t" } },
    });
  });

  test("codex exec --json events", () => {
    const events = [];
    const parser = createCodexParser((e) => events.push(e));
    parser.handle({ type: "thread.started", thread_id: "t1" });
    parser.handle({ type: "item.started", item: { type: "command_execution", command: "ls" } });
    parser.handle({ type: "item.completed", item: { type: "agent_message", text: "Here you go" } });
    parser.handle({ type: "turn.completed" });
    assert.deepEqual(events, [
      { type: "session", sessionId: "t1" },
      { type: "activity", text: "shell: ls" },
      { type: "text", text: "Here you go" },
    ]);
    assert.deepEqual(parser.result(), { sessionId: "t1", finalText: "Here you go", error: null });
    const failed = createCodexParser(() => {});
    failed.handle({ type: "turn.failed", error: { message: "boom" } });
    assert.equal(failed.result().error, "boom");
  });

  test("codex args put resume after the options", () => {
    const args = buildCodexArgs({ agent: { sessionId: "t1", permissionMode: "read-only" }, mcp: { url: "http://x/mcp" }, prompt: "go" });
    assert.deepEqual(args, ["exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only", "-c", 'mcp_servers.openna.url="http://x/mcp"', "resume", "t1", "go"]);
  });
});

describe("store", () => {
  test("running items become interrupted after a restart and keep FIFO order", () => {
    const home = tempHome();
    const store = new Store(join(home, "db.sqlite"));
    const agent = store.createAgent({ name: "A", provider: "mock", workspace: home });
    const first = store.enqueue({ agentId: agent.id, prompt: "1" });
    const second = store.enqueue({ agentId: agent.id, prompt: "2" });
    assert.equal(store.nextQueued(agent.id).id, first.id);
    store.setQueueStatus(first.id, "running");
    assert.equal(store.recoverInterrupted(), 1);
    assert.equal(store.getQueueItem(first.id).status, "interrupted");
    assert.equal(store.nextQueued(agent.id).id, second.id);
    store.close();
    rmSync(home, { recursive: true, force: true });
  });
});

describe("server", () => {
  let app;
  let base;
  let home;
  const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
  const call = async (path, { method = "GET", body } = {}) => {
    const res = await fetch(base + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
    const data = await res.json();
    if (!res.ok) throw Object.assign(new Error(data.error), { status: res.status });
    return data;
  };

  before(async () => {
    process.env.OPENNA_MOCK_DELAY_MS = "30";
    home = tempHome();
    app = createOpenna({ home, token: TOKEN, log: () => {} });
    const port = await app.listen(0, "127.0.0.1");
    base = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await app.close();
    rmSync(home, { recursive: true, force: true });
  });

  test("API requires the token; mutating calls require JSON", async () => {
    assert.equal((await fetch(`${base}/api/state`)).status, 401);
    const page = await fetch(`${base}/`);
    assert.match(await page.text(), /access token/);
    const form = await fetch(`${base}/api/agents`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "text/plain" }, body: "{}" });
    assert.equal(form.status, 415);
    const login = await fetch(`${base}/?token=${TOKEN}`, { redirect: "manual" });
    assert.equal(login.status, 302);
    assert.match(login.headers.get("set-cookie"), /openna_token=test-token; HttpOnly; SameSite=Strict/);
  });

  test("validates agent input", async () => {
    await assert.rejects(call("/api/agents", { method: "POST", body: { name: "", provider: "mock" } }), /ชื่อ agent/);
    await assert.rejects(call("/api/agents", { method: "POST", body: { name: "X", provider: "nope" } }), /provider/);
    await assert.rejects(call("/api/agents", { method: "POST", body: { name: "X", provider: "mock", workspace: "relative/path" } }), /path เต็ม/);
  });

  test("agent-to-agent message through MCP comes back as a reply", async () => {
    const lead = await call("/api/agents", { method: "POST", body: { name: "Lead", provider: "mock", instructions: "Team lead" } });
    const helper = await call("/api/agents", { method: "POST", body: { name: "Helper", provider: "mock", instructions: "Helps out" } });
    await assert.rejects(call("/api/agents", { method: "POST", body: { name: "helper", provider: "mock" } }), /มี agent ชื่อ/);

    await call(`/api/agents/${lead.id}/messages`, { method: "POST", body: { text: "please delegate\n@Helper: summarise the report" } });

    // Helper receives the task from Lead…
    const helperMessages = await waitFor(async () => {
      const msgs = await call(`/api/agents/${helper.id}/messages`);
      return msgs.some((m) => m.role === "agent") && msgs;
    });
    const incoming = helperMessages.find((m) => m.role === "peer");
    assert.equal(incoming.fromAgentId, lead.id);
    assert.equal(incoming.text, "summarise the report");

    // …and its answer is delivered back to Lead as a reply turn.
    const leadMessages = await waitFor(async () => {
      const msgs = await call(`/api/agents/${lead.id}/messages`);
      return msgs.filter((m) => m.role === "agent").length >= 2 && msgs;
    });
    const reply = leadMessages.find((m) => m.role === "peer");
    assert.equal(reply.fromAgentId, helper.id);
    assert.match(reply.text, /\[Helper\] ได้รับแล้ว: summarise the report/);
    assert.ok(leadMessages.some((m) => m.role === "activity" && /Sent to Helper/.test(m.text)));

    const state = await call("/api/state");
    assert.ok(state.agents.every((a) => a.status === "idle"));
  });

  test("MCP endpoint: handshake, tool list, and token check", async () => {
    const agent = (await call("/api/state")).agents.find((a) => a.name === "Lead");
    const url = app.service.mcpUrl(agent.id);
    const rpc = async (target, body) => {
      const res = await fetch(target, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(body) });
      return { status: res.status, body: res.status === 200 ? await res.json() : null };
    };
    const init = await rpc(url, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {} } });
    assert.equal(init.body.result.protocolVersion, "2025-06-18");
    assert.equal((await rpc(url, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
    const list = await rpc(url, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.deepEqual(list.body.result.tools.map((t) => t.name), ["list_agents", "send_message"]);
    const agents = await rpc(url, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_agents", arguments: {} } });
    assert.match(agents.body.result.content[0].text, /Helper \[idle, 0 queued\]: Helps out/);
    const self = await rpc(url, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "send_message", arguments: { to: "Lead", text: "x" } } });
    assert.equal(self.body.result.isError, true);
    const wrong = await rpc(url.replace(/[^/]+$/, "bad-token"), { jsonrpc: "2.0", id: 5, method: "tools/list" });
    assert.equal(wrong.status, 401);
  });

  test("cancel a running turn, pause the queue, and retry", async () => {
    process.env.OPENNA_MOCK_DELAY_MS = "5000";
    const agent = await call("/api/agents", { method: "POST", body: { name: "Slow", provider: "mock" } });
    const item = await call(`/api/agents/${agent.id}/messages`, { method: "POST", body: { text: "long job" } });
    await waitFor(async () => (await call(`/api/agents/${agent.id}/queue`)).queue[0]?.status === "running");
    await call(`/api/queue/${item.id}/cancel`, { method: "POST", body: {} });
    await waitFor(async () => (await call(`/api/agents/${agent.id}/queue`)).queue.length === 0);
    assert.equal(app.store.getQueueItem(item.id).status, "cancelled");

    process.env.OPENNA_MOCK_DELAY_MS = "30";
    await call(`/api/agents/${agent.id}/pause`, { method: "POST", body: {} });
    const queued = await call(`/api/agents/${agent.id}/messages`, { method: "POST", body: { text: "later" } });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(app.store.getQueueItem(queued.id).status, "queued");
    await call(`/api/agents/${agent.id}/resume`, { method: "POST", body: {} });
    await waitFor(() => app.store.getQueueItem(queued.id).status === "done");

    await call(`/api/queue/${item.id}/retry`, { method: "POST", body: {} });
    await waitFor(() => app.store.getQueueItem(item.id).status === "done");
  });

  test("agent message chains stop at the depth limit", async () => {
    const ping = await call("/api/agents", { method: "POST", body: { name: "Ping", provider: "mock" } });
    await call("/api/agents", { method: "POST", body: { name: "Pong", provider: "mock" } });
    // Each hop forwards the rest of the line, so this asks for 12 hops between the two agents.
    const chain = Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? "@Pong:" : "@Ping:")).join(" ") + " hello";
    await call(`/api/agents/${ping.id}/messages`, { method: "POST", body: { text: chain } });
    const stopped = await waitFor(
      () =>
        app.store
          .listAgents()
          .flatMap((a) => app.store.listMessages(a.id))
          .find((m) => m.role === "activity" && /Stopped: this chain of agent messages/.test(m.text)),
      { timeout: 15000 },
    );
    assert.ok(stopped);
    // Everything settles: no agent is left running or waiting.
    await waitFor(async () => (await call("/api/state")).agents.every((a) => a.status === "idle"), { timeout: 15000 });
  });
});
