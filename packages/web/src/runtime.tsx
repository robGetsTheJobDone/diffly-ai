// @diffly/runtime — the stable host API that agent-written UI code (ui/*, pages/*) imports.
// Lives in the host project, NOT the VFS, so the agent can use it but not break it.

import { createElement, useEffect, useState, useSyncExternalStore } from "react";
import { Renderer, type ActionEvent, type DefinedComponent } from "@openuidev/react-lang";
import { openuiLibrary } from "@openuidev/react-ui/genui-lib";

// ---- HEAD version (polled; one shared poller) -------------------------------------------

let head = Number((globalThis as { __DIFFLY_HEAD__?: number }).__DIFFLY_HEAD__ ?? -1);
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

async function pollHead() {
  try {
    const h = await (await fetch("/api/health")).json();
    if (typeof h.version === "number" && h.version !== head) {
      head = h.version;
      listeners.forEach((l) => l());
    }
  } catch {
    /* server down: keep last head */
  }
}

/** Current app version (VFS HEAD). Re-renders when the agent or a restore changes the app. */
export function useHead(): number {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      if (!timer) {
        void pollHead();
        timer = setInterval(pollHead, 1500);
      }
      return () => listeners.delete(cb);
    },
    () => head,
  );
}

export const refreshHead = pollHead;

// ---- backend functions ------------------------------------------------------------------

export const api = {
  async call<T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T> {
    const res = await fetch(`/api/fn/${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(args),
    });
    const body = await res.json();
    if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
    return body as T;
  },
  async functions(): Promise<{ name: string; kind?: string; error?: string }[]> {
    return (await (await fetch("/api/functions")).json()).functions;
  },
  async versions(): Promise<{ head: number; versions: { id: number; message: string; author: string; created_at: string }[] }> {
    return (await fetch("/api/vfs/log")).json();
  },
  async restore(version: number) {
    const res = await fetch("/api/vfs/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version }),
    });
    if (!res.ok) throw new Error((await res.json()).error);
    await pollHead();
  },
};

/** Send a message to the app's chat (as if the user typed it). */
export function ask(text: string) {
  window.dispatchEvent(new CustomEvent("diffly:ask", { detail: text }));
}

/** Report a UI error to the agent server so the agent sees it on its next turn. */
export function reportError(error: unknown, where = "ui") {
  const e = error instanceof Error ? error : new Error(String(error));
  void fetch("/api/client-errors", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ where, message: e.message, stack: e.stack?.split("\n").slice(0, 6).join("\n"), version: head }),
  }).catch(() => {});
}

// ---- OpenUI with the app's components + live functions ---------------------------------

const libCache = new Map<number, Promise<typeof openuiLibrary>>();

/** Built-in library + agent components at `version`. Must match the server's appLibrary(). */
export function loadAppLibrary(version: number) {
  if (version <= 0) return Promise.resolve(openuiLibrary);
  let p = libCache.get(version);
  if (!p) {
    p = import(/* @vite-ignore */ `/@diffly/app.js?v=${version}`).then((mod: { default: DefinedComponent<any>[] }) =>
      mod.default.length === 0
        ? openuiLibrary
        : openuiLibrary.extend({ components: { add: mod.default.map((component) => ({ component, slots: ["Card.children"] })) } }),
    );
    libCache.set(version, p);
  }
  return p;
}

const fnCache = new Map<number, Promise<string[]>>();
function loadFunctionNames(version: number) {
  let p = fnCache.get(version);
  if (!p) {
    p = api.functions().then((fs) => fs.filter((f) => !f.error).map((f) => f.name));
    p.catch(() => fnCache.delete(version));
    fnCache.set(version, p);
  }
  return p;
}

type AppRuntime = { version: number; library: typeof openuiLibrary; toolProvider: Record<string, (args: Record<string, unknown>) => Promise<unknown>> };

/**
 * The app's component library and function map for the current version, or null while loading.
 * Rendering OpenUI before both are ready makes first queries fail ("tool not found") with no retry.
 */
export function useAppRuntime(): AppRuntime | null {
  const v = useHead();
  const [rt, setRt] = useState<AppRuntime | null>(null);
  useEffect(() => {
    if (v < 0) return;
    let live = true;
    Promise.all([loadAppLibrary(v), loadFunctionNames(v)]).then(
      ([library, names]) =>
        live &&
        setRt({
          version: v,
          library,
          toolProvider: Object.fromEntries(names.map((n) => [n, (args: Record<string, unknown>) => api.call(n, args)])),
        }),
      (e) => reportError(e, "app runtime"),
    );
    return () => {
      live = false;
    };
  }, [v]);
  return rt && rt.version === v ? rt : null;
}

/** @deprecated use useAppRuntime() */
export function useAppLibrary() {
  return useAppRuntime()?.library ?? openuiLibrary;
}

function onAction(e: ActionEvent) {
  if (e.type === "open_url" && typeof e.params.url === "string") {
    if (e.params.url.startsWith("#")) window.location.hash = e.params.url;
    else window.open(e.params.url, "_blank", "noopener,noreferrer");
  } else if (e.type === "continue_conversation") {
    let text = e.humanFriendlyMessage;
    if (e.formName && e.formState && Object.keys(e.formState).length) text += `\n\n(form "${e.formName}" values: ${JSON.stringify(e.formState)})`;
    ask(text);
  }
}

/** Render an openui-lang program with the app's components and live Query()/Mutation() data. */
export function OpenUI({ program }: { program: string }) {
  const rt = useAppRuntime();
  if (!rt) return createElement("div", { className: "muted", style: { padding: 8 } }, "Loading…");
  return createElement(Renderer, {
    key: rt.version,
    response: program,
    library: rt.library,
    isStreaming: false,
    toolProvider: rt.toolProvider,
    onAction,
    onError: (errs: unknown[]) => errs.length && reportError(new Error(JSON.stringify(errs).slice(0, 500)), "OpenUI program"),
  });
}
