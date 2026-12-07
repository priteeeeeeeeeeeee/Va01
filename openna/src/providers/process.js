// Spawns a provider CLI, feeds each JSON line of stdout to a handler, and stops the process when the
// turn is cancelled. Shared by the Claude and Codex adapters.
import { spawn } from "node:child_process";

const STDERR_TAIL = 4000;

/**
 * @param {object} opts
 * @param {string} opts.command
 * @param {string[]} opts.args
 * @param {string} opts.cwd
 * @param {AbortSignal} opts.signal
 * @param {(event: any) => void} opts.onJson   called for every stdout line that parses as JSON
 * @param {(line: string) => void} [opts.onText] called for stdout lines that are not JSON
 * @param {NodeJS.ProcessEnv} [opts.env]
 * @param {string} [opts.stdin]
 * @returns {Promise<{ code: number | null, signal: string | null, stderr: string }>}
 */
export function runJsonLines({ command, args, cwd, signal, onJson, onText, env, stdin }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: env ?? process.env,
        stdio: ["pipe", "pipe", "pipe"],
        // A process group lets cancel stop the CLI's own child processes (shells, tools) too.
        detached: process.platform !== "win32",
      });
    } catch (err) {
      return reject(err);
    }

    let stderr = "";
    let buffer = "";
    let settled = false;
    let handlerError = null;

    const kill = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGTERM");
        else child.kill("SIGTERM");
      } catch {
        child.kill("SIGTERM");
      }
      setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          try {
            if (process.platform !== "win32" && child.pid) process.kill(-child.pid, "SIGKILL");
            else child.kill("SIGKILL");
          } catch {}
        }
      }, 3000).unref();
    };
    const onAbort = () => kill();
    signal?.addEventListener("abort", onAbort, { once: true });

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        onText?.(trimmed);
        return;
      }
      try {
        onJson(parsed);
      } catch (err) {
        handlerError ??= err;
      }
    };

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      let nl;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        handleLine(buffer.slice(0, nl));
        buffer = buffer.slice(nl + 1);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk).slice(-STDERR_TAIL);
    });

    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      if (err.code === "ENOENT") err.message = `ไม่พบคำสั่ง "${command}" — ติดตั้ง CLI นี้ก่อน หรือกำหนด path ด้วยตัวแปรแวดล้อม`;
      reject(err);
    });
    child.on("close", (code, sig) => {
      if (settled) return;
      settled = true;
      if (buffer) handleLine(buffer);
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) return reject(abortError());
      if (handlerError) return reject(handlerError);
      resolve({ code, signal: sig, stderr });
    });

    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

export function abortError() {
  const err = new Error("Cancelled");
  err.name = "AbortError";
  return err;
}

/** One short line describing a tool call, for the chat's activity rows. */
export function describeTool(name, input) {
  const short = (value, max = 120) => {
    const s = typeof value === "string" ? value : JSON.stringify(value ?? "");
    return s.length > max ? `${s.slice(0, max - 1)}…` : s;
  };
  if (!input || typeof input !== "object") return name;
  const key = ["command", "file_path", "path", "pattern", "url", "query", "description", "to", "agent"].find((k) => input[k]);
  return key ? `${name}: ${short(input[key])}` : name;
}
