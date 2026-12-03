// Serves the agent-generated app (VFS in .diffly/vfs.db) to the browser through Vite.
//
//   /@diffly/app.js?v=N           → ES module: default export = array of the app's components at version N
//   /@diffly/vN/components/X.tsx  → file source from the VFS; Vite's normal TSX/React pipeline transforms it
//   /@diffly/entry.js?v=N         → re-exports ui/App.tsx at version N (or `null` when the app has no UI yet)
//   @diffly/pages                 → (from VFS code) list of pages/*.tsx at the importer's version
//   @diffly/runtime               → host-owned src/runtime.tsx (stable API for agent code)
// It also injects the zz rescue panel (src/rescue.tsx) into every page.
//
// Bare imports inside VFS modules resolve from this project first (react, zod, openui — one copy),
// then from the agent's installed packages in .diffly/deps.

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Plugin } from "vite";

const COMPONENT_RE = /^components\/([A-Z][A-Za-z0-9]{0,63})\.tsx$/;
const EXTS = [".tsx", ".ts", ".jsx", ".mjs", ".js", ".css"];
const PAGE_RE = /^pages\/([a-z0-9][a-z0-9-]{0,63})\.tsx$/;

export function diffly(): Plugin {
  const here = import.meta.dirname;
  const root = resolve(here, "../..");
  const dataDir = process.env.DIFFLY_DATA_DIR ?? join(root, ".diffly");
  const vfsFile = join(dataDir, "vfs.db");
  const depsAnchor = join(dataDir, "deps", "package.json");
  const projectAnchor = join(here, "package.json");
  const runtimePath = join(here, "src", "runtime.tsx");
  let db: DatabaseSync | undefined;

  function vfs() {
    if (!db) {
      if (!existsSync(vfsFile)) return undefined;
      db = new DatabaseSync(vfsFile, { readOnly: true });
    }
    return db;
  }
  const head = () => (vfs()?.prepare("SELECT version FROM refs WHERE name = 'HEAD'").get() as { version: number } | undefined)?.version ?? 0;
  const list = (v: number) =>
    (vfs()?.prepare("SELECT path FROM tree WHERE version = ? ORDER BY path").all(v) as { path: string }[] | undefined)?.map((r) => r.path) ?? [];
  const read = (v: number, path: string) =>
    (vfs()?.prepare("SELECT b.content FROM tree t JOIN blobs b ON b.hash = t.hash WHERE t.version = ? AND t.path = ?").get(v, path) as
      | { content: string }
      | undefined)?.content ?? null;

  return {
    name: "diffly-vfs",
    enforce: "pre",

    transformIndexHtml() {
      return [{ tag: "script", attrs: { type: "module", src: "/src/rescue.tsx" }, injectTo: "body" }];
    },

    async resolveId(id, importer) {
      if (id === "@diffly/runtime") return runtimePath;
      if (id.startsWith("/@diffly/")) return id;
      if (!importer?.startsWith("/@diffly/v")) return null;
      if (id === "@diffly/pages") return `/@diffly/pages.js?v=${/^\/@diffly\/v(\d+)\//.exec(importer)![1]}`;
      if (/^\.{0,2}\//.test(id)) {
        // Probe extensions like a bundler would: ./Chat → ./Chat.tsx, ./lib → ./lib/index.ts, ...
        const base = new URL(id, `diffly:${importer}`).pathname; // /@diffly/vN/...
        const [, v, path] = /^\/@diffly\/v(\d+)\/(.+)$/.exec(base)!;
        for (const cand of [path, ...EXTS.map((e) => path + e), ...EXTS.map((e) => `${path}/index${e}`)])
          if (read(Number(v), cand) !== null) return `/@diffly/v${v}/${cand}`;
        return base;
      }
      const opts = { skipSelf: true };
      return (await this.resolve(id, projectAnchor, opts)) ?? (await this.resolve(id, depsAnchor, opts));
    },

    load(id) {
      if (id.startsWith("/@diffly/app.js")) {
        const v = Number(new URL(id, "http://x").searchParams.get("v") ?? head());
        const files = list(v).filter((p) => COMPONENT_RE.test(p));
        return (
          files.map((p, i) => `import c${i} from "/@diffly/v${v}/${p}";`).join("\n") +
          `\nexport default [${files.map((_, i) => `c${i}`).join(", ")}];\nexport const version = ${v};\n`
        );
      }
      if (id.startsWith("/@diffly/entry.js")) {
        const v = Number(new URL(id, "http://x").searchParams.get("v") ?? head());
        return read(v, "ui/App.tsx") === null ? "export default null;\n" : `export { default } from "/@diffly/v${v}/ui/App.tsx";\n`;
      }
      if (id.startsWith("/@diffly/pages.js")) {
        const v = Number(new URL(id, "http://x").searchParams.get("v") ?? head());
        const pages = list(v)
          .map((p) => [p, PAGE_RE.exec(p)?.[1]] as const)
          .filter((x): x is readonly [string, string] => !!x[1]);
        return (
          pages.map(([p], i) => `import * as p${i} from "/@diffly/v${v}/${p}";`).join("\n") +
          `\nexport default [${pages
            .map(([, slug], i) => `{ slug: ${JSON.stringify(slug)}, title: p${i}.title ?? ${JSON.stringify(slug)}, order: p${i}.order ?? 100, icon: p${i}.icon, Component: p${i}.default }`)
            .join(", ")}];\n`
        );
      }
      const m = /^\/@diffly\/v(\d+)\/(.+)$/.exec(id);
      if (m) {
        const src = read(Number(m[1]), m[2]);
        if (src === null) throw new Error(`${m[2]} not found in VFS v${m[1]}`);
        return src;
      }
      return null;
    },
  };
}
