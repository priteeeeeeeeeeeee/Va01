// A minimal MCP server over Streamable HTTP (stateless, JSON responses). Each agent gets its own URL,
// so a tool call always knows which agent made it. Only what the CLIs need is implemented:
// initialize, ping, tools/list and tools/call.

const SUPPORTED_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const MAX_BODY = 1_000_000;

export const TOOLS = [
  {
    name: "list_agents",
    description:
      "List the other agents in this Openna workspace: their names, what they do, and whether they are busy. Call this before send_message if you are not sure of a name.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "send_message",
    description:
      "Send a message or a task to another agent in this Openna workspace. The message joins that agent's queue. " +
      "With expect_reply (default true) the agent's final answer comes back to you later as a new message in this conversation, " +
      "so end your current reply instead of waiting for it.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "The name of the agent to message (see list_agents)." },
        text: { type: "string", description: "The full message. The other agent cannot see your conversation, so include all needed context." },
        expect_reply: { type: "boolean", description: "Deliver the other agent's answer back to you. Default true.", default: true },
      },
      required: ["to", "text"],
      additionalProperties: false,
    },
  },
];

/**
 * @param {{ toolsFor: (agentId: string) => Record<string, (args: any) => Promise<string> | string> }} deps
 */
export function createMcpHandler({ toolsFor }) {
  return async function handleMcp(req, res, agentId) {
    if (req.method === "GET") {
      // No server-initiated stream: tell the client to use plain POST responses.
      res.writeHead(405, { allow: "POST" }).end();
      return;
    }
    if (req.method === "DELETE") {
      res.writeHead(200).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST" }).end();
      return;
    }

    let payload;
    try {
      payload = JSON.parse(await readBody(req, MAX_BODY));
    } catch {
      return sendJson(res, 400, rpcError(null, -32700, "Parse error"));
    }

    const batch = Array.isArray(payload);
    const requests = batch ? payload : [payload];
    const responses = [];
    for (const message of requests) {
      const response = await handleMessage(message, agentId, toolsFor);
      if (response) responses.push(response);
    }
    if (responses.length === 0) {
      res.writeHead(202).end();
      return;
    }
    sendJson(res, 200, batch ? responses : responses[0]);
  };
}

async function handleMessage(message, agentId, toolsFor) {
  if (!message || typeof message !== "object" || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
    return rpcError(message?.id ?? null, -32600, "Invalid Request");
  }
  const { id, method, params } = message;
  const isNotification = id === undefined || id === null;
  if (isNotification) return null;

  switch (method) {
    case "initialize": {
      const requested = params?.protocolVersion;
      return rpcResult(id, {
        protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "openna", version: "0.1.0" },
        instructions: "Openna workspace tools: talk to the other agents in this workspace.",
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: TOOLS });
    case "tools/call": {
      const name = params?.name;
      const tools = toolsFor(agentId);
      const fn = tools?.[name];
      if (!fn) return rpcError(id, -32602, `Unknown tool: ${name}`);
      try {
        const text = await fn(params?.arguments ?? {});
        return rpcResult(id, { content: [{ type: "text", text: String(text) }], isError: false });
      } catch (err) {
        return rpcResult(id, { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true });
      }
    }
    default:
      return rpcError(id, -32601, `Method not found: ${method}`);
  }
}

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
}

export function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error("Body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
