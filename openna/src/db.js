// Persistent state for Openna: agents, chat messages and the per-agent work queue.
// Uses Node's built-in SQLite (node:sqlite, Node >= 22.5) so there are no native dependencies.
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  avatar TEXT NOT NULL DEFAULT '🤖',
  color TEXT NOT NULL DEFAULT '#6d5dfc',
  provider TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  instructions TEXT NOT NULL DEFAULT '',
  workspace TEXT NOT NULL,
  permission_mode TEXT NOT NULL DEFAULT 'bypassPermissions',
  session_id TEXT,
  paused INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS queue (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  prompt TEXT NOT NULL,
  source TEXT NOT NULL,             -- user | agent | reply
  from_agent_id TEXT,               -- sender when source is agent/reply
  reply_to_agent_id TEXT,           -- deliver the final answer back to this agent
  depth INTEGER NOT NULL DEFAULT 0, -- agent-to-agent hop count, guards against loops
  status TEXT NOT NULL,             -- queued | running | done | failed | cancelled | interrupted
  error TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS queue_agent_status ON queue(agent_id, status, created_at);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  role TEXT NOT NULL,               -- user | agent | peer | activity | system | error
  text TEXT NOT NULL,
  queue_id TEXT,
  from_agent_id TEXT,
  created_at INTEGER NOT NULL,
  seq INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_agent_seq ON messages(agent_id, seq);
`;

const AGENT_FIELDS = ["name", "avatar", "color", "provider", "model", "instructions", "workspace", "permission_mode"];

export class Store {
  #db;
  #seq = 0;

  constructor(file) {
    this.#db = new DatabaseSync(file);
    this.#db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    this.#db.exec(SCHEMA);
    this.#seq = this.#db.prepare("SELECT COALESCE(MAX(seq), 0) AS s FROM messages").get().s;
  }

  close() {
    this.#db.close();
  }

  // ---- agents -------------------------------------------------------------

  listAgents() {
    return this.#db.prepare("SELECT * FROM agents ORDER BY created_at").all().map(toAgent);
  }

  getAgent(id) {
    return toAgent(this.#db.prepare("SELECT * FROM agents WHERE id = ?").get(id));
  }

  findAgentByName(name) {
    return toAgent(this.#db.prepare("SELECT * FROM agents WHERE name = ? COLLATE NOCASE").get(name));
  }

  createAgent(fields) {
    const now = Date.now();
    const id = fields.id ?? `agent-${randomUUID()}`;
    this.#db
      .prepare(
        `INSERT INTO agents (id, name, avatar, color, provider, model, instructions, workspace, permission_mode, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        fields.name,
        fields.avatar ?? "🤖",
        fields.color ?? "#6d5dfc",
        fields.provider,
        fields.model ?? "",
        fields.instructions ?? "",
        fields.workspace,
        fields.permission_mode ?? "bypassPermissions",
        now,
        now,
      );
    return this.getAgent(id);
  }

  updateAgent(id, fields) {
    const keys = Object.keys(fields).filter((k) => AGENT_FIELDS.includes(k));
    if (keys.length === 0) return this.getAgent(id);
    const sets = keys.map((k) => `${k} = ?`).join(", ");
    this.#db.prepare(`UPDATE agents SET ${sets}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => fields[k]), Date.now(), id);
    return this.getAgent(id);
  }

  setSession(id, sessionId) {
    this.#db.prepare("UPDATE agents SET session_id = ? WHERE id = ?").run(sessionId ?? null, id);
  }

  setPaused(id, paused) {
    this.#db.prepare("UPDATE agents SET paused = ? WHERE id = ?").run(paused ? 1 : 0, id);
  }

  deleteAgent(id) {
    this.#db.prepare("DELETE FROM agents WHERE id = ?").run(id);
  }

  // ---- queue --------------------------------------------------------------

  enqueue({ agentId, prompt, source = "user", fromAgentId = null, replyToAgentId = null, depth = 0 }) {
    const id = `q-${randomUUID()}`;
    this.#db
      .prepare(
        `INSERT INTO queue (id, agent_id, prompt, source, from_agent_id, reply_to_agent_id, depth, status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
      )
      .run(id, agentId, prompt, source, fromAgentId, replyToAgentId, depth, Date.now());
    return this.getQueueItem(id);
  }

  getQueueItem(id) {
    return toQueue(this.#db.prepare("SELECT * FROM queue WHERE id = ?").get(id));
  }

  /** Pending and running items, oldest first. */
  listQueue(agentId) {
    return this.#db
      .prepare("SELECT * FROM queue WHERE agent_id = ? AND status IN ('queued', 'running') ORDER BY created_at, rowid")
      .all(agentId)
      .map(toQueue);
  }

  /** Finished items that can be retried (failed / interrupted), newest first. */
  listRetryable(agentId, limit = 10) {
    return this.#db
      .prepare("SELECT * FROM queue WHERE agent_id = ? AND status IN ('failed', 'interrupted') ORDER BY finished_at DESC LIMIT ?")
      .all(agentId, limit)
      .map(toQueue);
  }

  nextQueued(agentId) {
    return toQueue(
      this.#db
        .prepare("SELECT * FROM queue WHERE agent_id = ? AND status = 'queued' ORDER BY created_at, rowid LIMIT 1")
        .get(agentId),
    );
  }

  setQueueStatus(id, status, error = null) {
    const now = Date.now();
    if (status === "running") {
      this.#db.prepare("UPDATE queue SET status = ?, started_at = ?, error = NULL WHERE id = ?").run(status, now, id);
    } else if (status === "queued") {
      this.#db
        .prepare("UPDATE queue SET status = ?, started_at = NULL, finished_at = NULL, error = NULL, created_at = ? WHERE id = ?")
        .run(status, now, id);
    } else {
      this.#db.prepare("UPDATE queue SET status = ?, finished_at = ?, error = ? WHERE id = ?").run(status, now, error, id);
    }
    return this.getQueueItem(id);
  }

  /** After a crash or restart nothing is actually running; mark those items so the user can retry them. */
  recoverInterrupted() {
    return this.#db
      .prepare("UPDATE queue SET status = 'interrupted', finished_at = ?, error = 'Server restarted during this turn' WHERE status = 'running'")
      .run(Date.now()).changes;
  }

  // ---- messages -----------------------------------------------------------

  addMessage({ agentId, role, text, queueId = null, fromAgentId = null }) {
    const id = `m-${randomUUID()}`;
    const seq = ++this.#seq;
    const createdAt = Date.now();
    this.#db
      .prepare("INSERT INTO messages (id, agent_id, role, text, queue_id, from_agent_id, created_at, seq) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, agentId, role, text, queueId, fromAgentId, createdAt, seq);
    return { id, agentId, role, text, queueId, fromAgentId, createdAt, seq };
  }

  /** Latest `limit` messages, returned in chronological order. Pass `before` (a seq) to page backwards. */
  listMessages(agentId, { limit = 200, before = null } = {}) {
    const rows = before
      ? this.#db.prepare("SELECT * FROM messages WHERE agent_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?").all(agentId, before, limit)
      : this.#db.prepare("SELECT * FROM messages WHERE agent_id = ? ORDER BY seq DESC LIMIT ?").all(agentId, limit);
    return rows.reverse().map(toMessage);
  }
}

function toAgent(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    avatar: row.avatar,
    color: row.color,
    provider: row.provider,
    model: row.model,
    instructions: row.instructions,
    workspace: row.workspace,
    permissionMode: row.permission_mode,
    sessionId: row.session_id,
    paused: row.paused === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toQueue(row) {
  if (!row) return null;
  return {
    id: row.id,
    agentId: row.agent_id,
    prompt: row.prompt,
    source: row.source,
    fromAgentId: row.from_agent_id,
    replyToAgentId: row.reply_to_agent_id,
    depth: row.depth,
    status: row.status,
    error: row.error,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function toMessage(row) {
  return {
    id: row.id,
    agentId: row.agent_id,
    role: row.role,
    text: row.text,
    queueId: row.queue_id,
    fromAgentId: row.from_agent_id,
    createdAt: row.created_at,
    seq: row.seq,
  };
}
