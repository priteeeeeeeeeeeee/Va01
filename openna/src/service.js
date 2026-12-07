// AgentService owns the rules: agents and their workspaces, one FIFO queue per agent, running turns
// through a provider CLI, and delivering messages between agents. The HTTP layer only calls in here.
import { createHmac, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { getProvider, providers } from "./providers/index.js";

export const MAX_DEPTH = 8;
const NAME_PATTERN = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u;

export class AgentService {
  #store;
  #home;
  #secret;
  #baseUrl;
  #emit;
  #maxConcurrent;
  /** agentId -> { queueId, controller } */
  #running = new Map();

  /**
   * @param {object} opts
   * @param {import("./db.js").Store} opts.store
   * @param {string} opts.home        data folder; agent workspaces default to <home>/agents/<name>
   * @param {string} opts.secret      signs the per-agent MCP URLs
   * @param {() => string} opts.baseUrl  where the CLIs reach this server, e.g. http://127.0.0.1:3939
   * @param {(event: object) => void} [opts.emit]  live updates for the UI
   * @param {number} [opts.maxConcurrent]
   */
  constructor({ store, home, secret, baseUrl, emit = () => {}, maxConcurrent = 4 }) {
    this.#store = store;
    this.#home = home;
    this.#secret = secret;
    this.#baseUrl = baseUrl;
    this.#emit = emit;
    this.#maxConcurrent = maxConcurrent;
  }

  /** Call once at startup: items that were running when the server stopped become retryable. */
  start() {
    const recovered = this.#store.recoverInterrupted();
    for (const agent of this.#store.listAgents()) this.#kick(agent.id);
    return recovered;
  }

  async stop() {
    for (const { controller } of this.#running.values()) controller.abort();
  }

  // ---- agents -------------------------------------------------------------

  listAgents() {
    return this.#store.listAgents().map((a) => this.#summary(a));
  }

  getAgent(id) {
    const agent = this.#store.getAgent(id);
    return agent ? this.#summary(agent) : null;
  }

  createAgent(input) {
    const name = cleanName(input.name);
    if (this.#store.findAgentByName(name)) throw userError(`มี agent ชื่อ "${name}" อยู่แล้ว`);
    const provider = input.provider ?? "claude";
    getProviderOrThrow(provider);
    const workspace = this.#resolveWorkspace(input.workspace, name);
    mkdirSync(workspace, { recursive: true });
    const agent = this.#store.createAgent({
      name,
      avatar: cleanText(input.avatar, 8) || "🤖",
      color: /^#[0-9a-f]{6}$/i.test(input.color ?? "") ? input.color : "#6d5dfc",
      provider,
      model: cleanText(input.model, 80),
      instructions: cleanText(input.instructions, 20_000),
      workspace,
      permission_mode: this.#permissionMode(provider, input.permissionMode),
    });
    this.#emit({ type: "agents" });
    return this.#summary(agent);
  }

  updateAgent(id, input) {
    const agent = this.#requireAgent(id);
    const fields = {};
    if (input.name !== undefined) {
      const name = cleanName(input.name);
      const other = this.#store.findAgentByName(name);
      if (other && other.id !== id) throw userError(`มี agent ชื่อ "${name}" อยู่แล้ว`);
      fields.name = name;
    }
    if (input.avatar !== undefined) fields.avatar = cleanText(input.avatar, 8) || "🤖";
    if (input.color !== undefined && /^#[0-9a-f]{6}$/i.test(input.color)) fields.color = input.color;
    if (input.provider !== undefined) {
      getProviderOrThrow(input.provider);
      fields.provider = input.provider;
    }
    if (input.model !== undefined) fields.model = cleanText(input.model, 80);
    if (input.instructions !== undefined) fields.instructions = cleanText(input.instructions, 20_000);
    if (input.workspace !== undefined && input.workspace !== agent.workspace) {
      fields.workspace = this.#resolveWorkspace(input.workspace, fields.name ?? agent.name);
      mkdirSync(fields.workspace, { recursive: true });
    }
    const provider = fields.provider ?? agent.provider;
    if (input.permissionMode !== undefined || fields.provider) {
      fields.permission_mode = this.#permissionMode(provider, input.permissionMode ?? agent.permissionMode);
    }

    const updated = this.#store.updateAgent(id, fields);
    // A provider session belongs to one CLI and one folder, and Codex only reads instructions when a
    // thread starts, so any of these changes starts a fresh session on the next turn.
    const resets = ["provider", "workspace"].some((k) => fields[k] !== undefined && fields[k] !== agent[k]) ||
      (fields.instructions !== undefined && fields.instructions !== agent.instructions);
    if (resets && agent.sessionId) {
      this.#store.setSession(id, null);
      this.#system(id, "เริ่มบทสนทนาใหม่กับ AI เพราะตั้งค่า agent เปลี่ยน");
    }
    this.#emit({ type: "agents" });
    return this.#summary(this.#store.getAgent(id) ?? updated);
  }

  deleteAgent(id) {
    this.#requireAgent(id);
    this.#running.get(id)?.controller.abort();
    this.#running.delete(id);
    this.#store.deleteAgent(id);
    this.#emit({ type: "agents" });
  }

  resetSession(id) {
    const agent = this.#requireAgent(id);
    if (this.#running.has(id)) throw userError("รอให้งานที่กำลังทำเสร็จก่อน หรือกดยกเลิก");
    if (agent.sessionId) {
      this.#store.setSession(id, null);
      this.#system(id, "── เริ่มบทสนทนาใหม่ (AI จะไม่จำข้อความก่อนหน้านี้) ──");
    }
    this.#emit({ type: "agents" });
  }

  setPaused(id, paused) {
    this.#requireAgent(id);
    this.#store.setPaused(id, paused);
    this.#emit({ type: "agents" });
    if (!paused) this.#kick(id);
  }

  // ---- messages and queue -------------------------------------------------

  listMessages(id, opts) {
    this.#requireAgent(id);
    return this.#store.listMessages(id, opts);
  }

  listQueue(id) {
    this.#requireAgent(id);
    return { queue: this.#store.listQueue(id), retryable: this.#store.listRetryable(id) };
  }

  sendUserMessage(id, text) {
    this.#requireAgent(id);
    const prompt = cleanText(text, 100_000);
    if (!prompt) throw userError("ข้อความว่าง");
    const item = this.#store.enqueue({ agentId: id, prompt, source: "user" });
    this.#queueChanged(id);
    this.#kick(id);
    return item;
  }

  /** Used by the send_message tool: `fromId` is the agent whose turn is running. */
  sendAgentMessage(fromId, { to, text, expect_reply: expectReply = true }) {
    const from = this.#requireAgent(fromId);
    const body = cleanText(text, 100_000);
    if (!body || !to) throw userError('send_message needs both "to" (an agent name from list_agents) and "text" (the full message).');
    const target = this.#store.findAgentByName(String(to ?? "").replace(/^@/, "").trim());
    if (!target) {
      const names = this.#store.listAgents().filter((a) => a.id !== fromId).map((a) => a.name);
      throw userError(`No agent named "${to}". Agents: ${names.join(", ") || "(none)"}`);
    }
    if (target.id === fromId) throw userError("You cannot send a message to yourself.");
    const depth = this.#currentDepth(fromId) + 1;
    if (depth > MAX_DEPTH) {
      throw userError(`Stopped: this chain of agent messages is already ${MAX_DEPTH} hops long. Answer the user directly instead.`);
    }
    const item = this.#store.enqueue({
      agentId: target.id,
      prompt: body,
      source: "agent",
      fromAgentId: from.id,
      replyToAgentId: expectReply === false ? null : from.id,
      depth,
    });
    this.#queueChanged(target.id);
    this.#kick(target.id);
    const position = this.#store.listQueue(target.id).findIndex((q) => q.id === item.id) + 1;
    return expectReply === false
      ? `Sent to ${target.name} (queue position ${position}).`
      : `Sent to ${target.name} (queue position ${position}). Their answer will arrive as a new message; finish your current reply now.`;
  }

  cancel(queueId) {
    const item = this.#store.getQueueItem(queueId);
    if (!item) throw notFound("queue item");
    if (item.status === "queued") {
      this.#store.setQueueStatus(queueId, "cancelled");
      this.#notifySenderOfFailure(item, "the message was cancelled before it ran");
      this.#queueChanged(item.agentId);
    } else if (item.status === "running") {
      this.#running.get(item.agentId)?.controller.abort();
    }
  }

  retry(queueId) {
    const item = this.#store.getQueueItem(queueId);
    if (!item) throw notFound("queue item");
    if (!["failed", "interrupted", "cancelled"].includes(item.status)) throw userError("รายการนี้ลองใหม่ไม่ได้");
    this.#store.setQueueStatus(queueId, "queued");
    this.#queueChanged(item.agentId);
    this.#kick(item.agentId);
  }

  // ---- MCP tools ----------------------------------------------------------

  mcpToken(agentId) {
    return createHmac("sha256", this.#secret).update(`mcp:${agentId}`).digest("base64url");
  }

  mcpUrl(agentId) {
    return `${this.#baseUrl()}/mcp/${encodeURIComponent(agentId)}/${this.mcpToken(agentId)}`;
  }

  /** The tool implementations an agent's MCP calls reach. */
  toolsFor(agentId) {
    if (!this.#store.getAgent(agentId)) return null;
    return {
      list_agents: () => {
        const agents = this.listAgents().filter((a) => a.id !== agentId);
        if (agents.length === 0) return "There are no other agents in this workspace yet.";
        return agents
          .map((a) => {
            const role = a.instructions.split("\n").find((l) => l.trim())?.trim().slice(0, 200) || "(no description)";
            return `- ${a.name} [${a.status}, ${a.queued} queued]: ${role}`;
          })
          .join("\n");
      },
      send_message: (args) => this.sendAgentMessage(agentId, args ?? {}),
    };
  }

  // ---- turn runner --------------------------------------------------------

  #kick(agentId) {
    queueMicrotask(() => this.#drain(agentId));
  }

  #drain(agentId) {
    if (this.#running.has(agentId)) return;
    if (this.#running.size >= this.#maxConcurrent) return;
    const agent = this.#store.getAgent(agentId);
    if (!agent || agent.paused) return;
    const item = this.#store.nextQueued(agentId);
    if (!item) return;
    const controller = new AbortController();
    this.#running.set(agentId, { queueId: item.id, controller });
    this.#runTurn(agent, item, controller)
      .catch((err) => console.error("[openna] turn crashed", err))
      .finally(() => {
        if (this.#running.get(agentId)?.queueId === item.id) this.#running.delete(agentId);
        this.#emit({ type: "agents" });
        this.#queueChanged(agentId);
        // A finished turn frees a slot: this agent and any agent waiting on the limit can go next.
        for (const a of this.#store.listAgents()) this.#kick(a.id);
      });
  }

  async #runTurn(agent, item, controller) {
    this.#store.setQueueStatus(item.id, "running");
    this.#emit({ type: "agents" });
    this.#queueChanged(agent.id);

    const sender = item.fromAgentId ? this.#store.getAgent(item.fromAgentId) : null;
    const senderName = sender?.name ?? "(deleted agent)";
    const role = item.source === "user" ? "user" : "peer";
    this.#message(agent.id, { role, text: item.prompt, queueId: item.id, fromAgentId: item.fromAgentId });

    let prompt = item.prompt;
    if (item.source === "agent") {
      prompt = `[Message from agent "${senderName}"${item.replyToAgentId ? "; your final answer will be sent back to them automatically" : ""}]\n\n${item.prompt}`;
    } else if (item.source === "reply") {
      prompt = `[Reply from agent "${senderName}" to the message you sent them]\n\n${item.prompt}`;
    }

    const provider = getProvider(agent.provider);
    let finalText = "";
    try {
      const result = await provider.runTurn({
        agent,
        prompt,
        systemPrompt: this.#systemPrompt(agent),
        mcp: { url: this.mcpUrl(agent.id) },
        signal: controller.signal,
        onEvent: (event) => {
          if (event.type === "session") {
            if (event.sessionId && event.sessionId !== agent.sessionId) {
              this.#store.setSession(agent.id, event.sessionId);
              agent.sessionId = event.sessionId;
            }
          } else if (event.type === "text") {
            this.#message(agent.id, { role: "agent", text: event.text, queueId: item.id });
          } else if (event.type === "activity") {
            this.#message(agent.id, { role: "activity", text: event.text, queueId: item.id });
          }
        },
      });
      finalText = result.finalText ?? "";
      if (result.sessionId && result.sessionId !== agent.sessionId) this.#store.setSession(agent.id, result.sessionId);
      this.#store.setQueueStatus(item.id, "done");
    } catch (err) {
      if (controller.signal.aborted || err.name === "AbortError") {
        this.#store.setQueueStatus(item.id, "cancelled");
        this.#system(agent.id, "ยกเลิกงานนี้แล้ว", item.id);
        this.#notifySenderOfFailure(item, "the turn was cancelled by the user");
        return;
      }
      const message = String(err.message || err).slice(0, 2000);
      this.#store.setQueueStatus(item.id, "failed", message);
      this.#message(agent.id, { role: "error", text: message, queueId: item.id });
      if (agent.sessionId && /no conversation found|session.*not found|resume/i.test(message)) {
        this.#store.setSession(agent.id, null);
        this.#system(agent.id, "เซสชันเดิมของ AI ใช้ต่อไม่ได้ จะเริ่มใหม่ในข้อความถัดไป กด “ลองใหม่” ได้เลย");
      }
      this.#notifySenderOfFailure(item, message);
      return;
    }

    if (item.replyToAgentId && this.#store.getAgent(item.replyToAgentId)) {
      this.#store.enqueue({
        agentId: item.replyToAgentId,
        prompt: finalText.trim() || "(finished without a text answer)",
        source: "reply",
        fromAgentId: agent.id,
        depth: item.depth,
      });
      this.#queueChanged(item.replyToAgentId);
      this.#kick(item.replyToAgentId);
    }
  }

  #notifySenderOfFailure(item, reason) {
    if (!item.replyToAgentId || !this.#store.getAgent(item.replyToAgentId)) return;
    this.#store.enqueue({
      agentId: item.replyToAgentId,
      prompt: `(Could not answer your message: ${reason})`,
      source: "reply",
      fromAgentId: item.agentId,
      depth: item.depth,
    });
    this.#queueChanged(item.replyToAgentId);
    this.#kick(item.replyToAgentId);
  }

  #currentDepth(agentId) {
    const running = this.#running.get(agentId);
    const item = running ? this.#store.getQueueItem(running.queueId) : null;
    return item?.depth ?? 0;
  }

  #systemPrompt(agent) {
    const others = this.#store
      .listAgents()
      .filter((a) => a.id !== agent.id)
      .map((a) => a.name);
    const parts = [];
    if (agent.instructions.trim()) parts.push(agent.instructions.trim());
    parts.push(
      [
        `You are "${agent.name}", a persistent AI agent in Openna, a workspace where people and several AI agents work together.`,
        `Your own working folder is ${agent.workspace}.`,
        others.length
          ? `Other agents here: ${others.join(", ")}. To ask one of them for help or hand over a task, use the openna MCP tools (list_agents, send_message). ` +
            "Their answer arrives later as a new message in this conversation, so finish your current reply instead of waiting."
          : "There are no other agents yet.",
        "A message that starts with [Message from agent ...] came from another agent; your final reply is returned to that agent automatically, so answer it directly and completely.",
      ].join("\n"),
    );
    return parts.join("\n\n");
  }

  // ---- helpers ------------------------------------------------------------

  #summary(agent) {
    const running = this.#running.get(agent.id);
    const queued = this.#store.listQueue(agent.id).filter((q) => q.status === "queued").length;
    return {
      ...agent,
      status: running ? "running" : agent.paused ? "paused" : queued > 0 ? "waiting" : "idle",
      queued,
    };
  }

  #message(agentId, msg) {
    // A turn can still be finishing after its agent was deleted; its output has nowhere to go.
    if (!this.#store.getAgent(agentId)) return null;
    const message = this.#store.addMessage({ agentId, ...msg });
    this.#emit({ type: "message", agentId, message });
    return message;
  }

  #system(agentId, text, queueId = null) {
    return this.#message(agentId, { role: "system", text, queueId });
  }

  #queueChanged(agentId) {
    this.#emit({ type: "queue", agentId });
  }

  #requireAgent(id) {
    const agent = this.#store.getAgent(id);
    if (!agent) throw notFound("agent");
    return agent;
  }

  #resolveWorkspace(workspace, name) {
    const value = cleanText(workspace, 1000);
    if (value) {
      const expanded = value.startsWith("~/") ? join(process.env.HOME ?? "", value.slice(2)) : value;
      if (!isAbsolute(expanded)) throw userError("โฟลเดอร์งานต้องเป็น path เต็ม เช่น /home/me/project");
      return resolve(expanded);
    }
    const slug = name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "") || "agent";
    return join(this.#home, "agents", `${slug}-${randomUUID().slice(0, 6)}`);
  }

  #permissionMode(provider, mode) {
    const allowed = providers[provider].permissionModes;
    return allowed.includes(mode) ? mode : allowed[0];
  }
}

function getProviderOrThrow(id) {
  try {
    return getProvider(id);
  } catch {
    throw userError(`ไม่รู้จัก provider "${id}"`);
  }
}

function cleanName(value) {
  const name = String(value ?? "").trim();
  if (!NAME_PATTERN.test(name)) {
    throw userError("ชื่อ agent ต้องยาว 1–40 ตัว ใช้ตัวอักษร ตัวเลข ช่องว่าง . _ - ได้ และขึ้นต้นด้วยตัวอักษรหรือตัวเลข");
  }
  return name;
}

function cleanText(value, max) {
  if (value === undefined || value === null) return "";
  return String(value).replace(/\r\n/g, "\n").trim().slice(0, max);
}

export function userError(message) {
  return Object.assign(new Error(message), { status: 400, expose: true });
}

function notFound(what) {
  return Object.assign(new Error(`ไม่พบ ${what}`), { status: 404, expose: true });
}
