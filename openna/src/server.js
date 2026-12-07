#!/usr/bin/env node
// Openna web server: serves the UI, a JSON API, live updates over Server-Sent Events, and the
// per-agent MCP endpoints the CLIs call back into.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Store } from "./db.js";
import { createMcpHandler, readBody } from "./mcp.js";
import { providerSummaries } from "./providers/index.js";
import { AgentService } from "./service.js";

const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "public");
const STATIC = {
  "/": "index.html",
  "/index.html": "index.html",
  "/app.js": "app.js",
  "/style.css": "style.css",
  "/favicon.svg": "favicon.svg",
};
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" };
const COOKIE = "openna_token";

/**
 * Builds the server without listening, so tests can start it on a free port.
 * @param {{ home: string, token?: string, maxConcurrent?: number, log?: (msg: string) => void }} opts
 */
export function createOpenna({ home, token, maxConcurrent = 4, log = console.log }) {
  mkdirSync(home, { recursive: true });
  const secrets = loadSecrets(home);
  const accessToken = token || secrets.accessToken;
  const store = new Store(join(home, "openna.db"));
  const clients = new Set();
  let port = 0;

  const emit = (event) => {
    const data = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of clients) res.write(data);
  };

  const service = new AgentService({
    store,
    home,
    secret: secrets.mcpSecret,
    baseUrl: () => `http://127.0.0.1:${port}`,
    emit,
    maxConcurrent,
  });
  const handleMcp = createMcpHandler({ toolsFor: (id) => service.toolsFor(id) });

  const routes = [
    ["GET", /^\/api\/state$/, () => ({ agents: service.listAgents(), providers: providerSummaries(), home })],
    ["POST", /^\/api\/agents$/, (_m, body) => service.createAgent(body)],
    ["PATCH", /^\/api\/agents\/([^/]+)$/, ([id], body) => service.updateAgent(id, body)],
    ["DELETE", /^\/api\/agents\/([^/]+)$/, ([id]) => (service.deleteAgent(id), { ok: true })],
    ["GET", /^\/api\/agents\/([^/]+)\/messages$/, ([id], _b, url) =>
      service.listMessages(id, { before: Number(url.searchParams.get("before")) || null, limit: 200 })],
    ["POST", /^\/api\/agents\/([^/]+)\/messages$/, ([id], body) => service.sendUserMessage(id, body.text)],
    ["GET", /^\/api\/agents\/([^/]+)\/queue$/, ([id]) => service.listQueue(id)],
    ["POST", /^\/api\/agents\/([^/]+)\/pause$/, ([id]) => (service.setPaused(id, true), { ok: true })],
    ["POST", /^\/api\/agents\/([^/]+)\/resume$/, ([id]) => (service.setPaused(id, false), { ok: true })],
    ["POST", /^\/api\/agents\/([^/]+)\/reset-session$/, ([id]) => (service.resetSession(id), { ok: true })],
    ["POST", /^\/api\/queue\/([^/]+)\/cancel$/, ([id]) => (service.cancel(id), { ok: true })],
    ["POST", /^\/api\/queue\/([^/]+)\/retry$/, ([id]) => (service.retry(id), { ok: true })],
  ];

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      // MCP: authenticated by the per-agent token in the path, not by the browser cookie.
      const mcp = /^\/mcp\/([^/]+)\/([^/]+)$/.exec(url.pathname);
      if (mcp) {
        const agentId = decodeURIComponent(mcp[1]);
        if (!safeEqual(mcp[2], service.mcpToken(agentId)) || !service.getAgent(agentId)) {
          return sendJson(res, 401, { error: "unauthorized" });
        }
        return await handleMcp(req, res, agentId);
      }

      // A link with ?token= signs this browser in, then drops the token from the address bar.
      const queryToken = url.searchParams.get("token");
      if (queryToken && req.method === "GET" && !url.pathname.startsWith("/api/")) {
        if (!safeEqual(queryToken, accessToken)) return sendLogin(res, true);
        res.writeHead(302, {
          "set-cookie": `${COOKIE}=${accessToken}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
          location: url.pathname,
        });
        return res.end();
      }

      if (!isAuthorized(req, accessToken)) {
        if (url.pathname.startsWith("/api/")) return sendJson(res, 401, { error: "ต้องเข้าสู่ระบบด้วย token" });
        return sendLogin(res, false);
      }

      if (req.method === "GET" && STATIC[url.pathname]) return sendStatic(res, STATIC[url.pathname]);

      if (url.pathname === "/api/events" && req.method === "GET") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
          "x-accel-buffering": "no",
        });
        res.write(`retry: 2000\ndata: ${JSON.stringify({ type: "hello" })}\n\n`);
        clients.add(res);
        const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
        req.on("close", () => {
          clearInterval(ping);
          clients.delete(res);
        });
        return;
      }

      for (const [method, pattern, handler] of routes) {
        if (req.method !== method) continue;
        const match = pattern.exec(url.pathname);
        if (!match) continue;
        let body = {};
        if (method !== "GET" && method !== "DELETE") {
          // JSON only: a cross-site form cannot send this content type without a CORS preflight.
          if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) {
            return sendJson(res, 415, { error: "ต้องส่งเป็น application/json" });
          }
          const raw = await readBody(req, 2_000_000);
          body = raw ? JSON.parse(raw) : {};
        }
        const result = await handler(match.slice(1).map(decodeURIComponent), body, url);
        return sendJson(res, 200, result ?? { ok: true });
      }
      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      const status = err.status ?? (err instanceof SyntaxError ? 400 : 500);
      if (status >= 500) console.error("[openna]", err);
      if (!res.headersSent) sendJson(res, status, { error: err.expose || status < 500 ? err.message : "เกิดข้อผิดพลาดในเซิร์ฟเวอร์" });
    }
  });

  return {
    server,
    service,
    store,
    accessToken,
    /** Listen, then recover the queue. Resolves with the bound port. */
    async listen(listenPort, host) {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(listenPort, host, resolve);
      });
      port = server.address().port;
      const recovered = service.start();
      if (recovered) log(`[openna] ${recovered} งานที่ค้างตอนปิดเซิร์ฟเวอร์ ถูกทำเครื่องหมายว่า "ถูกขัดจังหวะ" (กดลองใหม่ได้)`);
      return port;
    },
    async close() {
      await service.stop();
      for (const res of clients) res.end();
      const closed = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections?.();
      await closed;
      store.close();
    },
  };
}

function loadSecrets(home) {
  const file = join(home, "secrets.json");
  if (existsSync(file)) {
    const data = JSON.parse(readFileSync(file, "utf8"));
    if (data.accessToken && data.mcpSecret) return data;
  }
  const data = { accessToken: randomBytes(18).toString("base64url"), mcpSecret: randomBytes(32).toString("base64url") };
  writeFileSync(file, JSON.stringify(data, null, 2), { mode: 0o600 });
  return data;
}

function isAuthorized(req, token) {
  const auth = req.headers.authorization;
  if (auth?.startsWith("Bearer ") && safeEqual(auth.slice(7), token)) return true;
  const cookies = Object.fromEntries(
    String(req.headers.cookie ?? "")
      .split(";")
      .map((c) => c.trim().split("="))
      .filter((p) => p.length === 2),
  );
  return Boolean(cookies[COOKIE]) && safeEqual(cookies[COOKIE], token);
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function sendStatic(res, file) {
  const body = readFileSync(join(PUBLIC_DIR, file));
  res.writeHead(200, {
    "content-type": MIME[extname(file)] ?? "application/octet-stream",
    "cache-control": "no-cache",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'",
  });
  res.end(body);
}

function sendLogin(res, wrong) {
  res.writeHead(wrong ? 401 : 200, { "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY" });
  res.end(`<!doctype html><html lang="th"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Openna</title><style>body{font-family:system-ui,sans-serif;background:#0f0f14;color:#eee;display:grid;place-items:center;height:100vh;margin:0}
form{background:#1a1a22;padding:28px;border-radius:14px;width:min(360px,90vw)}input,button{width:100%;box-sizing:border-box;padding:10px;border-radius:8px;border:1px solid #333;margin-top:10px;font-size:15px}
input{background:#0f0f14;color:#eee}button{background:#6d5dfc;color:#fff;border:0;cursor:pointer}p{color:#aaa;font-size:14px}.e{color:#ff7a7a}</style>
<form method="get" action="/"><h2>Openna</h2><p>ใส่ access token ที่แสดงตอนเปิดเซิร์ฟเวอร์ (อยู่ในไฟล์ secrets.json ด้วย)</p>
${wrong ? '<p class="e">token ไม่ถูกต้อง</p>' : ""}<input name="token" type="password" placeholder="access token" autofocus required><button>เข้าใช้งาน</button></form></html>`);
}

// ---- command line entry ---------------------------------------------------

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const home = process.env.OPENNA_HOME || join(homedir(), "Openna");
  const host = process.env.OPENNA_HOST || "127.0.0.1";
  const listenPort = Number(process.env.OPENNA_PORT || 3939);
  const app = createOpenna({
    home,
    token: process.env.OPENNA_TOKEN,
    maxConcurrent: Number(process.env.OPENNA_MAX_CONCURRENT || 4),
  });
  const port = await app.listen(listenPort, host);
  const shown = host === "0.0.0.0" || host === "::" ? "localhost" : host;
  console.log(`\n  Openna พร้อมใช้งาน`);
  console.log(`  เปิด:   http://${shown}:${port}/?token=${app.accessToken}`);
  console.log(`  ข้อมูล: ${home}\n`);
  if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
    console.log("  ⚠ เปิดให้เครื่องอื่นเข้าถึงได้: agent รันคำสั่งบนเครื่องนี้ได้เต็มสิทธิ์ อย่าแชร์ token และควรใช้ผ่าน HTTPS/VPN\n");
  }
  const shutdown = async () => {
    await app.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
