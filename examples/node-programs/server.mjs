// A normal Node program: ESM + npm package (express) + HTTP + fetch + fs + crypto + timers.
import express from "express";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const app = express();
app.get("/hash/:text", (req, res) =>
  res.json({ text: req.params.text, sha256: createHash("sha256").update(req.params.text).digest("hex").slice(0, 16) }),
);

const server = app.listen(0, async () => {
  const { port } = server.address();
  console.log(`[js]   express listening on 127.0.0.1:${port} (pid ${process.pid})`);

  const body = await (await fetch(`http://127.0.0.1:${port}/hash/diffly`)).json();
  console.log("[js]   fetch ->", body);

  const dir = await mkdtemp(join(tmpdir(), "diffly-"));
  const file = join(dir, "id.txt");
  await writeFile(file, randomUUID());
  console.log("[js]   fs roundtrip ->", (await readFile(file, "utf8")).length, "chars");
  await rm(dir, { recursive: true });

  await sleep(50);
  server.close(() => console.log("[js]   server closed, event loop drains"));
});
