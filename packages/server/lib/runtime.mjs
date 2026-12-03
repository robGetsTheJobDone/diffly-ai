// Runs app code straight out of the VFS.
//
// Module URLs look like  vfs:/v<version>/<path>  — version-pinned, so a new version is a new
// module (no stale cache) and old versions stay importable for rollback.
//
// App layout inside the VFS:
//   functions/<name>.mjs     backend functions (callable from UI via Query()/Mutation())
//       export const description = "..."
//       export const kind = "query" | "mutation"
//       export const input = { type: "object", properties: {...} }     // JSON Schema of args
//       export default async function (args, { db, fetch, log }) { return jsonSerializable }
//   migrations/<NNN>_<name>.sql   append-only schema migrations for the app database
//   lib/**.mjs                   shared helpers, importable from functions via relative paths

import { registerHooks } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFile } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { transformSync } from "esbuild";

const NAME_RE = /^functions\/([A-Za-z_][A-Za-z0-9_]{0,63})\.mjs$/;
const EXTS = [".mjs", ".js", ".ts", ".tsx", ".jsx"];
const COMPONENT_RE = /^components\/([A-Z][A-Za-z0-9]{0,63})\.tsx$/;
const MIGRATION_RE = /^migrations\/(\d{3,}_[A-Za-z0-9_]+)\.sql$/;
// Bare specifiers ("openai", "node:fs") inside VFS modules resolve from the diffly server package.
const BARE_PARENT = new URL("../server.mjs", import.meta.url).href;

export function vfsUrl(version, path) {
  return `vfs:/v${version}/${path}`;
}

export function createRuntime({ vfs, appDbFile, depsDir }) {
  // App-installed npm packages live in one plain node_modules (POC: no isolation, scripts allowed).
  mkdirSync(depsDir, { recursive: true });
  const depsManifest = join(depsDir, "package.json");
  if (!existsSync(depsManifest)) writeFileSync(depsManifest, JSON.stringify({ name: "diffly-app-deps", private: true, dependencies: {} }, null, 2));
  const DEPS_PARENT = pathToFileURL(depsManifest).href;

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("vfs:")) return { url: specifier, format: "module", shortCircuit: true };
      if (context.parentURL?.startsWith("vfs:")) {
        if (/^\.{0,2}\//.test(specifier)) {
          const url = new URL(specifier, context.parentURL).href;
          const [, v, path] = /^vfs:\/v(\d+)\/(.+)$/.exec(url);
          for (const cand of [path, ...EXTS.map((e) => path + e), ...EXTS.map((e) => `${path}/index${e}`)])
            if (vfs.read(cand, Number(v)) !== null) return { url: vfsUrl(Number(v), cand), format: "module", shortCircuit: true };
          return { url, format: "module", shortCircuit: true };
        }
        // Built-ins and the server's own packages (react, zod, openui) first, then app-installed deps.
        try {
          return nextResolve(specifier, { ...context, parentURL: BARE_PARENT });
        } catch {
          return nextResolve(specifier, { ...context, parentURL: DEPS_PARENT });
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (!url.startsWith("vfs:")) return nextLoad(url, context);
      const m = /^vfs:\/v(\d+)\/(.+)$/.exec(url);
      if (!m) throw new Error(`bad vfs url ${url}`);
      const source = vfs.read(m[2], Number(m[1]));
      if (source === null) throw new Error(`Cannot find module '${m[2]}' in VFS v${m[1]}`);
      const ext = /\.(tsx?|jsx)$/.exec(m[2])?.[1];
      if (!ext) return { format: "module", source, shortCircuit: true };
      const out = transformSync(source, { loader: ext, jsx: "automatic", format: "esm", target: "node22", sourcefile: m[2] });
      return { format: "module", source: out.code, shortCircuit: true };
    },
  });

  const app = new DatabaseSync(appDbFile);
  app.exec(`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, sha TEXT NOT NULL, vfs_version INTEGER NOT NULL,
                                            applied_at TEXT NOT NULL DEFAULT (datetime('now')));`);
  const readonly = new DatabaseSync(appDbFile, { readOnly: true });

  const db = {
    all: (sql, ...params) => app.prepare(sql).all(...params),
    get: (sql, ...params) => app.prepare(sql).get(...params),
    run: (sql, ...params) => {
      const r = app.prepare(sql).run(...params);
      return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) };
    },
  };

  const sha = async (s) => {
    const { createHash } = await import("node:crypto");
    return createHash("sha256").update(s).digest("hex");
  };

  const clientErrors = [];
  const rt = {
    db,

    /**
     * Check a proposed set of changes before it is committed:
     * applied migrations are immutable, and new migrations must run cleanly.
     * New migrations are executed for real (inside a transaction), so call this right before commit.
     */
    async applyMigrations(changes, version) {
      const applied = new Map(app.prepare("SELECT name, sha FROM _migrations").all().map((r) => [r.name, r.sha]));
      for (const [path, content] of Object.entries(changes)) {
        const m = MIGRATION_RE.exec(path);
        if (m && applied.has(m[1]) && (content === null || (await sha(content)) !== applied.get(m[1])))
          throw new Error(`${path} was already applied to the database and is immutable. Add a new migration instead.`);
      }
      // Pending = migrations in the post-change tree that are not applied yet, in name order.
      const tree = new Map(vfs.list().map((p) => [p, null]));
      for (const [p, c] of Object.entries(changes)) c === null ? tree.delete(p) : tree.set(p, c);
      const pending = [...tree.keys()]
        .map((p) => [p, MIGRATION_RE.exec(p)])
        .filter(([, m]) => m && !applied.has(m[1]))
        .sort((a, b) => a[1][1].localeCompare(b[1][1]));

      const ran = [];
      for (const [path, m] of pending) {
        const sql = changes[path] ?? vfs.read(path);
        app.exec("BEGIN");
        try {
          app.exec(sql);
          app.prepare("INSERT INTO _migrations (name, sha, vfs_version) VALUES (?, ?, ?)").run(m[1], await sha(sql), version);
          app.exec("COMMIT");
          ran.push(m[1]);
        } catch (e) {
          app.exec("ROLLBACK");
          throw new Error(`migration ${path} failed: ${e.message}`);
        }
      }
      return ran;
    },

    async loadFunction(name, version = vfs.head()) {
      const path = `functions/${name}.mjs`;
      if (vfs.read(path, version) === null) throw new Error(`no function "${name}" at v${version}`);
      const mod = await import(vfsUrl(version, path));
      if (typeof mod.default !== "function") throw new Error(`${path} must export a default async function`);
      return mod;
    },

    /** All functions at a version, with metadata; import errors are reported, not thrown. */
    async listFunctions(version = vfs.head()) {
      const out = [];
      for (const path of vfs.list(version)) {
        const m = NAME_RE.exec(path);
        if (!m) continue;
        try {
          const mod = await rt.loadFunction(m[1], version);
          out.push({
            name: m[1],
            kind: mod.kind === "mutation" ? "mutation" : "query",
            description: String(mod.description ?? ""),
            input: mod.input ?? { type: "object", properties: {} },
            output: mod.output ?? null,
          });
        } catch (e) {
          out.push({ name: m[1], error: e.message });
        }
      }
      return out;
    },

    async call(name, args = {}, version = vfs.head()) {
      const mod = await rt.loadFunction(name, version);
      const logs = [];
      const result = await mod.default(args ?? {}, {
        db,
        fetch: globalThis.fetch,
        log: (...a) => logs.push(a.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")),
      });
      return { result: result === undefined ? null : JSON.parse(JSON.stringify(result)), logs };
    },

    /**
     * Generated OpenUI components (components/<Name>.tsx, default export = defineComponent(...)).
     * Loaded server-side only for their schemas (prompt); the browser loads the same files via Vite.
     */
    async listComponents(version = vfs.head(), reserved = new Set()) {
      const ok = [];
      const errors = [];
      for (const path of vfs.list(version)) {
        const m = COMPONENT_RE.exec(path);
        if (!m) continue;
        try {
          const mod = await import(vfsUrl(version, path));
          const c = mod.default;
          if (!c || typeof c !== "object" || !c.name) throw new Error("default export must be defineComponent({...})");
          if (c.name !== m[1]) throw new Error(`component name "${c.name}" must match file name "${m[1]}"`);
          if (reserved.has(c.name)) throw new Error(`"${c.name}" collides with a built-in component; pick another name`);
          ok.push(c);
        } catch (e) {
          errors.push({ path, error: e.message });
        }
      }
      return { components: ok, errors };
    },

    /** esbuild parse of changed UI files (they import browser-only modules, so we can't import them here). */
    syntaxCheck(changes) {
      const errors = [];
      for (const [path, content] of Object.entries(changes)) {
        const ext = /^(ui|pages)\/.+\.(tsx?|jsx)$/.exec(path)?.[2];
        if (!ext || content === null) continue;
        try {
          transformSync(content, { loader: ext, jsx: "automatic", format: "esm", sourcefile: path, logLevel: "silent" });
        } catch (e) {
          errors.push({ path, error: String(e.message).slice(0, 800) });
        }
      }
      return errors;
    },

    clientErrors: () => [...clientErrors],
    clearClientErrors: () => void clientErrors.splice(0),
    reportClientError(err) {
      clientErrors.push({ at: new Date().toISOString(), ...err });
      if (clientErrors.length > 8) clientErrors.shift();
    },

    packages() {
      return JSON.parse(readFileSync(depsManifest, "utf8")).dependencies ?? {};
    },

    /** pnpm add into the shared deps dir. Install scripts run (POC, single user). */
    npmInstall(specs) {
      if (!Array.isArray(specs) || specs.length === 0) throw new Error("packages must be a non-empty array");
      for (const s of specs) if (typeof s !== "string" || !/^(@[a-z0-9._~-]+\/)?[a-z0-9._~-]+(@[^\s]+)?$/i.test(s)) throw new Error(`bad package spec "${s}"`);
      return new Promise((resolve, reject) => {
        execFile("pnpm", ["add", "--ignore-workspace", ...specs], { cwd: depsDir, timeout: 300_000, maxBuffer: 10 << 20 }, (err, stdout, stderr) => {
          if (err) return reject(new Error(`pnpm add failed: ${(stderr || stdout || err.message).slice(-2000)}`));
          resolve({ installed: rt.packages(), output: stdout.slice(-1500) });
        });
      });
    },

    /** Read-only SQL for inspection (agent tool, debugging). */
    query(sql) {
      return readonly.prepare(sql).all();
    },

    schema() {
      return app.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    },

    migrations() {
      return app.prepare("SELECT name, vfs_version, applied_at FROM _migrations ORDER BY name").all();
    },
  };
  return rt;
}
