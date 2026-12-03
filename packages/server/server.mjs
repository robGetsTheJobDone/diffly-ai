// Diffly agent server: an LLM edits a live app (versioned VFS + SQLite) and answers in OpenUI Lang.
//
// Routes
//   POST /api/chat              { id, messages } → ndjson: delta | reset | tool | version | done | error
//   GET  /api/turn/:id          reattach to a turn (replays all events, then follows live)
//   POST /api/turn/:id/cancel   stop a running turn
//   GET  /api/functions         functions at HEAD (for the UI's Query()/Mutation() toolProvider)
//   GET  /api/app               generated components + installed packages at HEAD
//   POST /api/fn/:name          call a function with JSON args → result
//   GET  /api/vfs/log           version history
//   GET  /api/vfs/files?v=N     paths at version N (default HEAD)
//   GET  /api/vfs/file?path=&v= file content
//   GET  /api/vfs/diff?a=&b=    changed paths between versions
//   POST /api/vfs/rollback      { version } → new HEAD (data is never rolled back)
//   GET  /api/openapi.json?v=N  OpenAPI 3.1 spec of the app's functions (default HEAD)
//   GET  /api/health
//
// Config from repo-root .env (see .env.example). Plain Node, no build step: runs under
// `node server.mjs` or inside the Rust host via diffly-node (`pnpm agent:embedded`).

import http from "node:http";
import { existsSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { openVfs } from "./lib/vfs.mjs";
import { createRuntime } from "./lib/runtime.mjs";
import { runAgentTurn, buildInstructions, appLibrary } from "./lib/agent.mjs";
import { buildOpenApi } from "./lib/openapi.mjs";
import { createAuth } from "./lib/auth.mjs";

// ---- config -----------------------------------------------------------------
const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const ENV_FILE = join(ROOT, ".env");
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE); // never overrides real env vars

const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.DIFFLY_HOST ?? "127.0.0.1";
const WEB = process.env.DIFFLY_WEB !== "0"; // serve the UI (Vite middleware) on the same port
const auth = createAuth(process.env.DIFFLY_AUTH_TOKEN?.trim());
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);
if (!auth && !LOOPBACK.has(HOST) && process.env.DIFFLY_INSECURE_NO_AUTH !== "1") {
  console.error(
    `[diffly] refusing to listen on ${HOST} without DIFFLY_AUTH_TOKEN: Diffly executes agent-written code, so an open instance ` +
      "is remote code execution for anyone who can reach it. Set DIFFLY_AUTH_TOKEN (or DIFFLY_INSECURE_NO_AUTH=1 if you really mean it).",
  );
  process.exit(1);
}
const PROVIDER = (process.env.LLM_PROVIDER ?? "openai").toLowerCase();
const DATA_DIR = process.env.DIFFLY_DATA_DIR ?? join(ROOT, ".diffly");
mkdirSync(DATA_DIR, { recursive: true });

const vfs = openVfs(join(DATA_DIR, "vfs.db"));

// Seed the UI (shell, home page, and an editable copy of the chat) the first time an app has none.
if (vfs.read("ui/App.tsx") === null) {
  const { readFileSync, readdirSync } = await import("node:fs");
  const seedDir = fileURLToPath(new URL("./seed/", import.meta.url));
  const files = {};
  for (const dir of ["ui", "pages"])
    for (const f of readdirSync(join(seedDir, dir))) files[`${dir}/${f}`] = readFileSync(join(seedDir, dir, f), "utf8");
  files["ui/Chat.tsx"] = readFileSync(fileURLToPath(new URL("../web/src/Chat.tsx", import.meta.url)), "utf8");
  const { version } = vfs.commit(files, { message: "seed app shell, home page and chat", author: "system" });
  console.log(`[diffly] seeded UI as v${version}`);
}
const rt = createRuntime({ vfs, appDbFile: join(DATA_DIR, "app.db"), depsDir: join(DATA_DIR, "deps") });

// ---- providers --------------------------------------------------------------

async function openaiProvider() {
  const { default: OpenAI } = await import("openai");
  const model = process.env.OPENAI_MODEL ?? "gpt-6.2-sol";
  let client;
  return {
    name: "openai",
    model,
    label: `openai · ${model} · agent`,
    async turn({ messages, signal, send }) {
      client ??= new OpenAI(); // reads OPENAI_API_KEY; throws if missing
      return runAgentTurn({ client, model, messages, vfs, rt, send, signal });
    },
    describeError(err) {
      if (err instanceof OpenAI.AuthenticationError) return "OpenAI rejected OPENAI_API_KEY. Check the key in .env and restart the server.";
      if (err instanceof OpenAI.RateLimitError) return "Rate limited by OpenAI — try again shortly.";
      if (err instanceof OpenAI.NotFoundError) return `OpenAI: model "${model}" not found or not available to this key. Set OPENAI_MODEL in .env.`;
      if (err instanceof OpenAI.APIError) return `OpenAI API error ${err.status ?? ""}: ${err.message}`;
      if (err instanceof OpenAI.OpenAIError && /OPENAI_API_KEY/.test(err.message))
        return "No OpenAI key found. Add OPENAI_API_KEY to .env at the repo root (see .env.example) and restart the server.";
      return err instanceof Error ? err.message : String(err);
    },
  };
}

// Claude path: chat over the existing app (its functions are usable from Query()), but no
// app-editing tool loop yet — that is implemented for OpenAI only.
async function anthropicProvider() {
  const { default: Anthropic } = await import("@anthropic-ai/sdk");
  const model = process.env.ANTHROPIC_MODEL ?? "claude-opus-5-5";
  const effort = process.env.ANTHROPIC_EFFORT ?? "medium";
  let client;
  return {
    name: "anthropic",
    model,
    label: `anthropic · ${model} · effort ${effort} · chat only`,
    async turn({ messages, signal, send }) {
      client ??= new Anthropic();
      const stream = client.beta.messages.stream(
        {
          model,
          max_tokens: 64000,
          output_config: { effort },
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          system: [{ type: "text", text: await buildInstructions(rt, vfs) }],
          messages,
        },
        { signal },
      );
      for await (const ev of stream) {
        if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") send({ type: "delta", text: ev.delta.text });
      }
      const final = await stream.finalMessage();
      return {
        stop_reason: final.stop_reason,
        model: final.model,
        usage: { input: final.usage.input_tokens, output: final.usage.output_tokens, cache_read: final.usage.cache_read_input_tokens ?? 0 },
        version: vfs.head(),
      };
    },
    describeError(err) {
      if (err instanceof Anthropic.AuthenticationError) return "Claude rejected the credentials. Check ANTHROPIC_API_KEY in .env and restart the server.";
      if (err instanceof Anthropic.RateLimitError) return "Rate limited by the Claude API — try again shortly.";
      if (err instanceof Anthropic.APIError) return `Claude API error ${err.status ?? ""}: ${err.message}`;
      if (err instanceof Error && /api ?key|auth/i.test(err.message))
        return "No Claude credentials found. Add ANTHROPIC_API_KEY to .env (or run `ant auth login`) and restart the server.";
      return err instanceof Error ? err.message : String(err);
    },
  };
}

const PROVIDERS = { openai: openaiProvider, anthropic: anthropicProvider };
if (!PROVIDERS[PROVIDER]) {
  console.error(`[diffly] unknown LLM_PROVIDER "${PROVIDER}" (use: ${Object.keys(PROVIDERS).join(", ")})`);
  process.exit(1);
}
const provider = await PROVIDERS[PROVIDER]();

// ---- http helpers -------------------------------------------------------------

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > 2_000_000) reject(new Error("body too large"));
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(body || "{}"));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

function json(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

function sanitizeMessages(raw) {
  if (!Array.isArray(raw)) throw new Error("messages must be an array");
  const msgs = raw
    .filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
    .map((m) => ({ role: m.role, content: m.content.slice(0, 50_000) }))
    .filter((m) => m.content.trim() !== "");
  if (msgs.length === 0 || msgs[0].role !== "user") throw new Error("first message must be from user");
  return msgs;
}

// Turns run server-side to completion even if the browser disconnects (e.g. a Vite reload);
// their events are buffered so the client can reattach with GET /api/turn/:id.
// One turn at a time: turns mutate the app.
const turns = new Map(); // id → { events, done, abort, listeners }
let turnLock = Promise.resolve();

function startTurn(id, messages) {
  const turn = { events: [], done: false, abort: new AbortController(), listeners: new Set() };
  turns.set(id, turn);
  while (turns.size > 20) turns.delete(turns.keys().next().value);
  const emit = (ev) => {
    turn.events.push(ev);
    for (const l of turn.listeners) l(ev);
  };
  const run = turnLock.then(async () => {
    try {
      const done = await provider.turn({ messages: sanitizeMessages(messages), signal: turn.abort.signal, send: emit });
      emit({ type: "done", ...done });
    } catch (err) {
      emit({ type: "error", message: turn.abort.signal.aborted ? "Stopped." : provider.describeError(err) });
    } finally {
      turn.done = true;
      for (const l of turn.listeners) l(null);
    }
  });
  turnLock = run.catch(() => {});
  return turn;
}

/** Stream a turn's events (replaying from `from`) as ndjson until it finishes or the client leaves. */
function streamTurn(turn, res, from = 0) {
  res.writeHead(200, { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" });
  for (const ev of turn.events.slice(from)) res.write(JSON.stringify(ev) + "\n");
  if (turn.done) return res.end();
  const listener = (ev) => (ev === null ? res.end() : res.write(JSON.stringify(ev) + "\n"));
  turn.listeners.add(listener);
  res.on("close", () => turn.listeners.delete(listener));
}

// ---- routes -----------------------------------------------------------------

let vite; // Vite dev server in middleware mode: serves the host UI + live VFS modules on this port

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const p = url.pathname;
  if (p === "/healthz") return json(res, 200, { ok: true });
  if (auth) {
    try {
      if (await auth.handleLogin(req, res, url)) return;
    } catch (e) {
      return json(res, 400, { error: e instanceof Error ? e.message : String(e) });
    }
    if (!auth.isAuthed(req)) return auth.reject(req, res, url);
  }
  if (vite && !p.startsWith("/api/") && p !== "/openapi.json") return vite.middlewares(req, res);
  const v = url.searchParams.has("v") ? Number(url.searchParams.get("v")) : undefined;
  try {
    if (req.method === "POST" && p === "/api/chat") {
      const { id, messages } = await readJson(req);
      if (typeof id !== "string" || !/^[\w-]{8,64}$/.test(id)) throw new Error("turn id required");
      sanitizeMessages(messages); // validate before starting
      return streamTurn(turns.get(id) ?? startTurn(id, messages), res);
    }
    const turnMatch = /^\/api\/turn\/([\w-]{8,64})(\/cancel)?$/.exec(p);
    if (turnMatch) {
      const turn = turns.get(turnMatch[1]);
      if (!turn) return json(res, 404, { error: "unknown turn (server restarted?)" });
      if (turnMatch[2] && req.method === "POST") {
        turn.abort.abort();
        return json(res, 200, { ok: true });
      }
      return streamTurn(turn, res, Number(url.searchParams.get("from") ?? 0));
    }

    if (req.method === "GET" && p === "/api/health")
      return json(res, 200, { ok: true, provider: provider.name, model: provider.model, label: provider.label, pid: process.pid, version: vfs.head() });

    if (req.method === "GET" && p === "/api/functions") return json(res, 200, { version: vfs.head(), functions: await rt.listFunctions() });
    if (req.method === "GET" && p === "/api/app") {
      const { components, errors } = await appLibrary(rt);
      return json(res, 200, { version: vfs.head(), components, componentErrors: errors, packages: rt.packages() });
    }

    const fn = /^\/api\/fn\/([A-Za-z_][A-Za-z0-9_]*)$/.exec(p);
    if (req.method === "POST" && fn) {
      const out = await rt.call(fn[1], await readJson(req));
      return json(res, 200, out.result);
    }

    if (req.method === "POST" && p === "/api/client-errors") {
      const e = await readJson(req);
      rt.reportClientError({ where: String(e.where ?? "").slice(0, 200), message: String(e.message ?? "").slice(0, 1000), stack: String(e.stack ?? "").slice(0, 1500), version: e.version });
      return json(res, 200, { ok: true });
    }
    if (req.method === "GET" && (p === "/api/openapi.json" || p === "/openapi.json"))
      return json(res, 200, await buildOpenApi(rt, vfs, { version: v ?? vfs.head() }));
    if (req.method === "GET" && p === "/api/vfs/log") return json(res, 200, { head: vfs.head(), versions: vfs.log(100) });
    if (req.method === "GET" && p === "/api/vfs/files") return json(res, 200, { version: v ?? vfs.head(), files: vfs.list(v) });
    if (req.method === "GET" && p === "/api/vfs/file") {
      const content = vfs.read(url.searchParams.get("path") ?? "", v);
      return content === null ? json(res, 404, { error: "not found" }) : json(res, 200, { content });
    }
    if (req.method === "GET" && p === "/api/vfs/diff")
      return json(res, 200, { changes: vfs.diff(Number(url.searchParams.get("a")), Number(url.searchParams.get("b"))) });
    if (req.method === "POST" && p === "/api/vfs/rollback") {
      const { version } = await readJson(req);
      return json(res, 200, vfs.rollback(Number(version)));
    }

    json(res, 404, { error: "not found" });
  } catch (err) {
    if (!res.headersSent) json(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
});

if (WEB) {
  // HMR websocket rides on this server; drop unauthenticated upgrade attempts before Vite sees them.
  if (auth) server.on("upgrade", (req, socket) => auth.isAuthed(req) || socket.destroy());
  const { createServer } = await import("vite");
  vite = await createServer({
    root: join(ROOT, "packages/web"),
    configFile: join(ROOT, "packages/web/vite.config.ts"),
    configLoader: "native", // Node strips TS types itself: no temp file next to the config (app dir is read-only in containers)
    appType: "spa",
    logLevel: process.env.DIFFLY_VITE_LOG ?? "warn",
    server: { middlewareMode: true, ws: { server } },
  });
}

server.listen(PORT, HOST, () => {
  const shown = LOOPBACK.has(HOST) ? "127.0.0.1" : HOST;
  console.log(
    `[diffly] http://${shown}:${PORT}  ${provider.label}  ui=${WEB ? "on" : "off"}  auth=${auth ? "token" : "none"}  pid=${process.pid}  vfs=v${vfs.head()}  data=${DATA_DIR}  env=${existsSync(ENV_FILE) ? ".env" : "none"}`,
  );
});

for (const sig of ["SIGTERM", "SIGINT"])
  process.on(sig, () => {
    server.close();
    vite?.close();
    setTimeout(() => process.exit(0), 300).unref();
  });
