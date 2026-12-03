// Virtual, versioned filesystem stored in SQLite.
//
// - blobs:    content-addressed file bodies (sha256 → text), deduplicated across versions
// - versions: linear history; every write is one immutable version (snapshot)
// - tree:     full snapshot of (version, path) → blob hash
// - refs:     HEAD → current version
//
// Rollback never rewrites history: it creates a new version whose tree equals an older one.

import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";

const PATH_RE = /^(?!.*\/\/)[A-Za-z0-9_][A-Za-z0-9_.\-/]*$/;

export function normalizePath(p) {
  if (typeof p !== "string") throw new Error("path must be a string");
  const path = p.trim().replace(/^\.?\/+/, "");
  if (!PATH_RE.test(path) || path.split("/").some((s) => s === ".." || s === "." || s === "") || path.length > 200)
    throw new Error(`invalid path "${p}" (relative, no "..", [A-Za-z0-9_.-/])`);
  return path;
}

export function openVfs(file) {
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS blobs   (hash TEXT PRIMARY KEY, content TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS versions(id INTEGER PRIMARY KEY, parent INTEGER, message TEXT NOT NULL,
                                        author TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')));
    CREATE TABLE IF NOT EXISTS tree    (version INTEGER NOT NULL, path TEXT NOT NULL, hash TEXT NOT NULL,
                                        PRIMARY KEY (version, path));
    CREATE TABLE IF NOT EXISTS refs    (name TEXT PRIMARY KEY, version INTEGER NOT NULL);
  `);
  if (!db.prepare("SELECT 1 FROM refs WHERE name = 'HEAD'").get()) {
    db.prepare("INSERT INTO versions (id, parent, message, author) VALUES (0, NULL, 'empty', 'system')").run();
    db.prepare("INSERT INTO refs (name, version) VALUES ('HEAD', 0)").run();
  }

  const q = {
    head: db.prepare("SELECT version FROM refs WHERE name = 'HEAD'"),
    setHead: db.prepare("UPDATE refs SET version = ? WHERE name = 'HEAD'"),
    read: db.prepare("SELECT b.content FROM tree t JOIN blobs b ON b.hash = t.hash WHERE t.version = ? AND t.path = ?"),
    list: db.prepare("SELECT path, hash FROM tree WHERE version = ? ORDER BY path"),
    putBlob: db.prepare("INSERT OR IGNORE INTO blobs (hash, content) VALUES (?, ?)"),
    newVersion: db.prepare("INSERT INTO versions (parent, message, author) VALUES (?, ?, ?)"),
    copyTree: db.prepare("INSERT INTO tree (version, path, hash) SELECT ?, path, hash FROM tree WHERE version = ?"),
    upsert: db.prepare("INSERT INTO tree (version, path, hash) VALUES (?, ?, ?) ON CONFLICT(version, path) DO UPDATE SET hash = excluded.hash"),
    del: db.prepare("DELETE FROM tree WHERE version = ? AND path = ?"),
    exists: db.prepare("SELECT id FROM versions WHERE id = ?"),
    log: db.prepare("SELECT id, parent, message, author, created_at FROM versions ORDER BY id DESC LIMIT ?"),
  };

  const vfs = {
    head: () => q.head.get().version,

    read(path, version = vfs.head()) {
      return q.read.get(version, normalizePath(path))?.content ?? null;
    },

    list(version = vfs.head()) {
      return q.list.all(version).map((r) => r.path);
    },

    /** @param {Record<string, string|null>} changes path → new content, or null to delete */
    commit(changes, { message, author = "agent" }) {
      const parent = vfs.head();
      const entries = Object.entries(changes).map(([p, c]) => [normalizePath(p), c]);
      // Skip no-op writes so history only records real changes.
      const effective = entries.filter(([p, c]) => (c === null ? vfs.read(p, parent) !== null : vfs.read(p, parent) !== c));
      if (effective.length === 0) return { version: parent, changed: [] };

      db.exec("BEGIN IMMEDIATE");
      try {
        const version = Number(q.newVersion.run(parent, String(message ?? "update").slice(0, 500), author).lastInsertRowid);
        q.copyTree.run(version, parent);
        for (const [path, content] of effective) {
          if (content === null) q.del.run(version, path);
          else {
            if (typeof content !== "string") throw new Error(`content for ${path} must be a string or null`);
            const hash = createHash("sha256").update(content).digest("hex");
            q.putBlob.run(hash, content);
            q.upsert.run(version, path, hash);
          }
        }
        q.setHead.run(version);
        db.exec("COMMIT");
        return { version, changed: effective.map(([p, c]) => ({ path: p, deleted: c === null })) };
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },

    rollback(target, { author = "user" } = {}) {
      if (!q.exists.get(target)) throw new Error(`no version ${target}`);
      db.exec("BEGIN IMMEDIATE");
      try {
        const parent = vfs.head();
        const version = Number(q.newVersion.run(parent, `rollback to v${target}`, author).lastInsertRowid);
        q.copyTree.run(version, target);
        q.setHead.run(version);
        db.exec("COMMIT");
        return { version };
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },

    log(limit = 50) {
      return q.log.all(limit);
    },

    /** Paths added/removed/modified between two versions. */
    diff(a, b) {
      const A = new Map(q.list.all(a).map((r) => [r.path, r.hash]));
      const B = new Map(q.list.all(b).map((r) => [r.path, r.hash]));
      const out = [];
      for (const [p, h] of B) if (!A.has(p)) out.push({ path: p, change: "added" }); else if (A.get(p) !== h) out.push({ path: p, change: "modified" });
      for (const p of A.keys()) if (!B.has(p)) out.push({ path: p, change: "deleted" });
      return out;
    },
  };
  return vfs;
}
