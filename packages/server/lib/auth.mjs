// Minimal access gate for a single-tenant Diffly instance.
//
// Diffly runs agent-written code, so anyone who can reach it can effectively run code on the host.
// When DIFFLY_AUTH_TOKEN is set, every request except /healthz and /login needs either
//   - a session cookie (set by POST /login with the token), or
//   - `Authorization: Bearer <token>` (API clients, CI, scripts).
// Rotating the token invalidates all sessions (the cookie is derived from it).
//
// This is an operator gate, not end-user auth. Multi-user auth (OIDC, roles, per-user data) is on the roadmap.

import { createHash, createHmac, timingSafeEqual } from "node:crypto";

const COOKIE = "diffly_session";

function same(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

function cookies(header = "") {
  return Object.fromEntries(
    header
      .split(";")
      .map((p) => p.trim().split("="))
      .filter(([k, v]) => k && v !== undefined)
      .map(([k, ...v]) => [k, decodeURIComponent(v.join("="))]),
  );
}

function readForm(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
      if (body.length > 10_000) reject(new Error("body too large"));
    });
    req.on("end", () => resolve(Object.fromEntries(new URLSearchParams(body))));
    req.on("error", reject);
  });
}

const page = (error, next) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in · Diffly</title><style>
body{font-family:ui-sans-serif,system-ui,sans-serif;background:#f6f6f4;display:grid;place-items:center;height:100vh;margin:0;color:#1a1a1a}
form{background:#fff;border:1px solid #e2e2de;border-radius:12px;padding:28px;width:min(360px,90vw);display:grid;gap:12px}
h1{font-size:18px;margin:0}p{margin:0;color:#666;font-size:13px}input,button{font:inherit;padding:9px 12px;border-radius:8px;border:1px solid #d4d4cf}
button{background:#1a1a1a;color:#fff;border-color:#1a1a1a;cursor:pointer}.err{color:#b42318}</style></head>
<body><form method="post" action="/login"><h1>Diffly</h1><p>Enter this instance's access token.</p>
${error ? `<p class="err">${error}</p>` : ""}<input type="password" name="token" autofocus autocomplete="current-password" required>
<input type="hidden" name="next" value="${String(next).replace(/[^\w/#?=&.-]/g, "")}"><button>Sign in</button></form></body></html>`;

export function createAuth(token) {
  if (!token) return null;
  const secret = createHash("sha256").update(`diffly-session:${token}`).digest();
  const session = createHmac("sha256", secret).update("session-v1").digest("base64url");

  return {
    isAuthed(req) {
      const h = req.headers.authorization;
      if (h?.startsWith("Bearer ") && same(h.slice(7).trim(), token)) return true;
      const c = cookies(req.headers.cookie)[COOKIE];
      return !!c && same(c, session);
    },

    /** Handles GET/POST /login. Returns true if it handled the request. */
    async handleLogin(req, res, url) {
      if (url.pathname === "/logout") {
        res.writeHead(302, { "Set-Cookie": `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`, Location: "/login" });
        res.end();
        return true;
      }
      if (url.pathname !== "/login") return false;
      if (req.method === "GET") {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(page("", url.searchParams.get("next") ?? "/"));
        return true;
      }
      const form = await readForm(req);
      const next = typeof form.next === "string" && form.next.startsWith("/") && !form.next.startsWith("//") ? form.next : "/";
      if (!same(form.token ?? "", token)) {
        await new Promise((r) => setTimeout(r, 700)); // slow down guessing
        res.writeHead(401, { "Content-Type": "text/html; charset=utf-8" }).end(page("Wrong token.", next));
        return true;
      }
      const secure = req.headers["x-forwarded-proto"] === "https" || req.socket.encrypted ? "; Secure" : "";
      res.writeHead(303, {
        "Set-Cookie": `${COOKIE}=${session}; Path=/; Max-Age=${60 * 60 * 24 * 30}; HttpOnly; SameSite=Lax${secure}`,
        Location: next,
      });
      res.end();
      return true;
    },

    reject(req, res, url) {
      if (url.pathname.startsWith("/api/") || url.pathname === "/openapi.json") {
        res.writeHead(401, { "Content-Type": "application/json", "WWW-Authenticate": "Bearer" }).end(JSON.stringify({ error: "unauthorized" }));
      } else {
        res.writeHead(302, { Location: `/login?next=${encodeURIComponent(url.pathname + url.search)}` }).end();
      }
    },
  };
}
