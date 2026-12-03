// Core guarantees: versioned VFS, non-destructive rollback, immutable migrations, imports from the VFS.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openVfs } from "../lib/vfs.mjs";
import { createRuntime } from "../lib/runtime.mjs";
import { buildOpenApi } from "../lib/openapi.mjs";

const dir = mkdtempSync(join(tmpdir(), "diffly-test-"));
const vfs = openVfs(join(dir, "vfs.db"));
const rt = createRuntime({ vfs, appDbFile: join(dir, "app.db"), depsDir: join(dir, "deps") });
test.after(() => rmSync(dir, { recursive: true, force: true }));

test("commits are versions; no-op writes don't create one", () => {
  const a = vfs.commit({ "lib/x.mjs": "export const x = 1;" }, { message: "a" });
  assert.equal(a.version, 1);
  assert.equal(vfs.commit({ "lib/x.mjs": "export const x = 1;" }, { message: "same" }).version, 1);
  assert.equal(vfs.read("lib/x.mjs"), "export const x = 1;");
});

test("rejects path traversal", () => {
  assert.throws(() => vfs.commit({ "../etc/passwd": "x" }, { message: "bad" }), /invalid path/);
});

test("migrations run once and are immutable; functions import helpers and run", async () => {
  const changes = {
    "migrations/001_items.sql": "CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);",
    "lib/fmt": "",
    "lib/fmt.mjs": "export const up = (s) => s.toUpperCase();",
    "functions/addItem.mjs": `export const kind = "mutation"; export const input = { type: "object", properties: { name: { type: "string" } } };
export const output = { type: "object", properties: { id: { type: "integer" } } };
export default async ({ name }, { db }) => ({ id: db.run("INSERT INTO items (name) VALUES (?)", name).lastInsertRowid });`,
    "functions/listItems.mjs": `import { up } from "../lib/fmt"; export default async (_a, { db }) => ({ rows: db.all("SELECT name FROM items").map((r) => up(r.name)) });`,
  };
  delete changes["lib/fmt"];
  assert.deepEqual(await rt.applyMigrations(changes, vfs.head() + 1), ["001_items"]);
  vfs.commit(changes, { message: "items" });
  await rt.call("addItem", { name: "a" });
  assert.deepEqual((await rt.call("listItems")).result, { rows: ["A"] }); // extensionless import resolved
  await assert.rejects(rt.applyMigrations({ "migrations/001_items.sql": "DROP TABLE items;" }), /immutable/);
});

test("rollback restores code, never data", async () => {
  const before = vfs.head();
  vfs.commit({ "functions/listItems.mjs": "export default async () => ({ rows: [] });" }, { message: "break it" });
  assert.deepEqual((await rt.call("listItems")).result, { rows: [] });
  vfs.rollback(before);
  assert.deepEqual((await rt.call("listItems")).result, { rows: ["A"] });
  assert.equal(vfs.log()[0].message, `rollback to v${before}`);
});

test("OpenAPI spec reflects functions", async () => {
  const spec = await buildOpenApi(rt, vfs);
  assert.equal(spec.openapi, "3.1.0");
  assert.ok(spec.paths["/api/fn/addItem"].post.responses[200].content["application/json"].schema.properties.id);
  assert.deepEqual(spec.paths["/api/fn/addItem"].post.tags, ["mutations"]);
});
