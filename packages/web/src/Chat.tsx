import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Renderer, type ActionEvent, type DefinedComponent } from "@openuidev/react-lang";
import { openuiLibrary } from "@openuidev/react-ui/genui-lib";

type AppInfo = { components: string[]; componentErrors: { path: string; error: string }[]; packages: Record<string, string> };

/** Built-in library + agent-generated components at `version`. Must match the server's appLibrary(). */
async function loadAppLibrary(version: number) {
  if (version === 0) return openuiLibrary;
  const mod = (await import(/* @vite-ignore */ `/@diffly/app.js?v=${version}`)) as { default: DefinedComponent<any>[] };
  if (mod.default.length === 0) return openuiLibrary;
  return openuiLibrary.extend({ components: { add: mod.default.map((component) => ({ component, slots: ["Card.children"] })) } });
}

const STORE_KEY = "diffly.chat.v1";

type Activity = { ok: boolean; summary: string };

type Msg = {
  role: "user" | "assistant";
  content: string;
  streaming?: boolean;
  error?: string;
  meta?: string;
  activity?: Activity[];
  turnId?: string;
};

type ServerEvent =
  | { type: "delta"; text: string }
  | { type: "reset" }
  | { type: "tool"; name: string; ok: boolean; summary: string }
  | { type: "version"; version: number }
  | { type: "done"; stop_reason: string; model: string; version: number; usage: { input: number; output: number; cache_read: number } }
  | { type: "error"; message: string };

type FnInfo = { name: string; kind?: "query" | "mutation"; description?: string; error?: string };
type Version = { id: number; message: string; author: string; created_at: string };

const STARTERS = [
  "Build me a CRM: customers with name, email, company and monthly revenue. Show a table, revenue per customer chart, and a form to add customers.",
  "Create a todo app with priorities and a done toggle",
  "Track my expenses by category with a monthly total",
];

async function callFn(name: string, args: Record<string, unknown>) {
  const res = await fetch(`/api/fn/${encodeURIComponent(name)}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(args ?? {}),
  });
  const body = await res.json();
  if (!res.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body;
}

export function Chat({
  storeKey = STORE_KEY,
  compact = false,
  listenAsk = true,
}: { storeKey?: string; compact?: boolean; listenAsk?: boolean } = {}) {
  const [msgs, setMsgs] = useState<Msg[]>(() => {
    try {
      return (JSON.parse(localStorage.getItem(storeKey) ?? "[]") as Msg[]).map((m) => ({ ...m, streaming: false }));
    } catch {
      return [];
    }
  });
  const [library, setLibrary] = useState<typeof openuiLibrary>(openuiLibrary);
  const [libVersion, setLibVersion] = useState(-1);
  const [fnsVersion, setFnsVersion] = useState(-1);
  const [libError, setLibError] = useState<string | null>(null);
  const [appInfo, setAppInfo] = useState<AppInfo>({ components: [], componentErrors: [], packages: {} });
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [health, setHealth] = useState<string>("checking…");
  const [fns, setFns] = useState<FnInfo[]>([]);
  const [versions, setVersions] = useState<Version[]>([]);
  const [head, setHead] = useState(0);
  const endRef = useRef<HTMLDivElement>(null);

  const refreshApp = useCallback(async () => {
    try {
      const [f, l, a] = await Promise.all([
        fetch("/api/functions").then((r) => r.json()),
        fetch("/api/vfs/log").then((r) => r.json()),
        fetch("/api/app").then((r) => r.json()),
      ]);
      setFns(f.functions);
      setFnsVersion(f.version);
      setAppInfo(a);
      setVersions(l.versions);
      setHead(l.head);
    } catch {
      /* server down; health line shows it */
    }
  }, []);

  useEffect(() => {
    fetch("/api/health")
      .then((r) => r.json())
      .then((h) => setHealth(`${h.label} · server pid ${h.pid}`))
      .catch(() => setHealth("diffly server not reachable — run `pnpm agent:embedded`"));
    void refreshApp();
  }, [refreshApp]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth" });
    // Saved while streaming too: a reload mid-turn reattaches to the server-side turn.
    localStorage.setItem(storeKey, JSON.stringify(msgs));
  }, [msgs, storeKey]);

  // Other parts of the app (pages, buttons) can talk to the chat: window.dispatchEvent(new CustomEvent("diffly:ask", { detail: text })).
  const sendRef = useRef<(t: string) => void>(() => {});
  useEffect(() => {
    if (!listenAsk) return;
    const on = (e: Event) => sendRef.current(String((e as CustomEvent).detail ?? ""));
    window.addEventListener("diffly:ask", on);
    return () => window.removeEventListener("diffly:ask", on);
  }, [listenAsk]);

  // Generated components load from the VFS through Vite (/@diffly/app.js?v=HEAD).
  useEffect(() => {
    let cancelled = false;
    loadAppLibrary(head)
      .then((lib) => {
        if (cancelled) return;
        setLibrary(() => lib);
        setLibVersion(head);
        setLibError(null);
      })
      .catch((e) => !cancelled && setLibError(e instanceof Error ? e.message : String(e)));
    return () => {
      cancelled = true;
    };
  }, [head]);

  // Query()/Mutation() in generated UI call the app's backend functions at HEAD.
  // Keyed by HEAD so open UIs re-fetch after the agent (or a rollback) changes the app.
  const toolProvider = useMemo(
    () => Object.fromEntries(fns.filter((f) => !f.error).map((f) => [f.name, (args: Record<string, unknown>) => callFn(f.name, args)])),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fns, head],
  );

  function patchLast(fn: (m: Msg) => Msg) {
    setMsgs((all) => [...all.slice(0, -1), fn(all[all.length - 1])]);
  }

  function applyEvent(ev: ServerEvent) {
    switch (ev.type) {
      case "delta":
        patchLast((m) => ({ ...m, content: m.content + ev.text }));
        break;
      case "reset":
        patchLast((m) => ({ ...m, content: "" }));
        break;
      case "tool":
        patchLast((m) => ({ ...m, activity: [...(m.activity ?? []), { ok: ev.ok, summary: ev.summary }] }));
        break;
      case "version":
        void refreshApp();
        break;
      case "error":
        patchLast((m) => ({ ...m, error: ev.message }));
        break;
      case "done":
        patchLast((m) => ({
          ...m,
          error: ev.stop_reason === "refusal" ? "The model declined this request." : m.error,
          meta: `${ev.model} · app v${ev.version} · ${ev.usage.output} out · ${ev.usage.cache_read} cached in`,
        }));
        break;
    }
  }

  /** Consume a turn's ndjson stream into the last (assistant) message. */
  async function follow(request: Promise<Response>) {
    setBusy(true);
    let finished = false;
    try {
      const res = await request;
      if (!res.ok || !res.body) throw new Error(res.status === 404 ? "That turn is gone (server restarted)." : `diffly server HTTP ${res.status}`);
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += value;
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const ev = JSON.parse(line) as ServerEvent;
          if (ev.type === "done" || ev.type === "error") finished = true;
          applyEvent(ev);
        }
      }
      if (!finished) throw new Error("Connection to the agent dropped; reload to reattach.");
    } catch (e) {
      patchLast((m) => ({ ...m, error: e instanceof Error ? e.message : String(e) }));
    } finally {
      patchLast((m) => ({ ...m, streaming: false }));
      setBusy(false);
      void refreshApp();
    }
  }

  async function send(text: string) {
    const content = text.trim();
    if (!content || busy) return;
    const history: Msg[] = [...msgs.filter((m) => !m.error), { role: "user", content }];
    const turnId = crypto.randomUUID();
    setMsgs([...history, { role: "assistant", content: "", streaming: true, activity: [], turnId }]);
    setInput("");
    await follow(
      fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: turnId, messages: history.map(({ role, content }) => ({ role, content })) }),
      }),
    );
  }

  sendRef.current = (t: string) => void send(t);

  // After a reload mid-turn, reattach: replay the turn's events from the start into a fresh message.
  const resumed = useRef(false);
  useEffect(() => {
    if (resumed.current) return;
    resumed.current = true;
    const last = msgs[msgs.length - 1];
    if (last?.role !== "assistant" || !last.turnId || last.meta || last.error) return;
    patchLast((m) => ({ ...m, content: "", activity: [], streaming: true }));
    void follow(fetch(`/api/turn/${last.turnId}`));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function stop() {
    const id = msgs[msgs.length - 1]?.turnId;
    if (id) void fetch(`/api/turn/${id}/cancel`, { method: "POST" });
  }

  async function rollback(version: number) {
    const res = await fetch("/api/vfs/rollback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version }),
    });
    if (res.ok) await refreshApp();
  }

  // Buttons in generated UI (@ToAssistant) feed straight back into the conversation.
  function onAction(e: ActionEvent) {
    if (e.type === "open_url" && typeof e.params.url === "string") {
      if (e.params.url.startsWith("#")) window.location.hash = e.params.url; // in-app page link
      else window.open(e.params.url, "_blank", "noopener,noreferrer");
      return;
    }
    if (e.type !== "continue_conversation") return;
    let text = e.humanFriendlyMessage;
    if (e.formName && e.formState && Object.keys(e.formState).length > 0) {
      text += `\n\n(form "${e.formName}" values: ${JSON.stringify(e.formState)})`;
    }
    if (text) void send(text);
  }

  return (
    <div className={compact ? "chat-layout compact" : "chat-layout"}>
      <div className="chat">
        <div className="chat-log">
          {msgs.length === 0 && (
            <div className="empty">
              <h2>Describe an app — the agent builds it live</h2>
              <div className="row">
                {STARTERS.map((s) => (
                  <button key={s} onClick={() => send(s)}>
                    {s}
                  </button>
                ))}
              </div>
            </div>
          )}
          {msgs.map((m, i) =>
            m.role === "user" ? (
              <div key={i} className="bubble user">
                {m.content}
              </div>
            ) : (
              <div key={i} className="bubble assistant">
                {m.activity && m.activity.length > 0 && (
                  <ul className="activity">
                    {m.activity.map((a, j) => (
                      <li key={j} className={a.ok ? "" : "bad"}>
                        {a.ok ? "✓" : "✗"} {a.summary}
                      </li>
                    ))}
                  </ul>
                )}
                {m.content && (libVersion !== head || fnsVersion !== head) && !m.streaming ? (
                  <span className="thinking">Loading…</span>
                ) : m.content ? (
                  <Renderer
                    key={head}
                    response={m.content}
                    library={library}
                    isStreaming={!!m.streaming}
                    onAction={onAction}
                    toolProvider={toolProvider}
                  />
                ) : m.streaming ? (
                  <span className="thinking">{m.activity?.length ? "Working…" : "Thinking…"}</span>
                ) : null}
                {m.error && <div className="err">{m.error}</div>}
                {m.meta && <div className="meta">{m.meta}</div>}
              </div>
            ),
          )}
          <div ref={endRef} />
        </div>
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            void send(input);
          }}
        >
          <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="Describe what to build or change…" />
          {busy ? (
            <button type="button" onClick={stop}>
              Stop
            </button>
          ) : (
            <button className="primary" type="submit">
              Send
            </button>
          )}
        </form>
        <div className="health">{health}</div>
      </div>

      {!compact && <aside className="app-panel">
        <h3>
          App · v{head}
          <button
            className="clear"
            disabled={busy}
            onClick={() => {
              setMsgs([]);
              localStorage.removeItem(storeKey);
            }}
            title="Clear the conversation (the app and its data stay)"
          >
            new chat
          </button>
        </h3>
        <h4>Functions</h4>
        {fns.length === 0 ? (
          <p className="muted">none yet</p>
        ) : (
          <ul className="fns">
            {fns.map((f) => (
              <li key={f.name} title={f.error ?? f.description}>
                <code>{f.name}</code> <span className={f.error ? "bad" : "muted"}>{f.error ? "error" : f.kind}</span>
              </li>
            ))}
          </ul>
        )}
        <h4>Components</h4>
        {appInfo.components.length === 0 && appInfo.componentErrors.length === 0 ? (
          <p className="muted">built-ins only</p>
        ) : (
          <ul className="fns">
            {appInfo.components.map((c) => (
              <li key={c}>
                <code>{c}</code>
              </li>
            ))}
            {appInfo.componentErrors.map((e) => (
              <li key={e.path} title={e.error} className="bad">
                <code>{e.path}</code> error
              </li>
            ))}
          </ul>
        )}
        {libError && <p className="bad">UI load error: {libError}</p>}
        <h4>Packages</h4>
        {Object.keys(appInfo.packages).length === 0 ? (
          <p className="muted">none</p>
        ) : (
          <ul className="fns">
            {Object.entries(appInfo.packages).map(([n, v]) => (
              <li key={n}>
                <code>{n}</code> <span className="muted">{v}</span>
              </li>
            ))}
          </ul>
        )}
        <h4>Versions</h4>
        <ul className="versions">
          {versions.map((v) => (
            <li key={v.id} className={v.id === head ? "current" : ""}>
              <span>
                <b>v{v.id}</b> {v.message}
              </span>
              {v.id !== head && v.id !== 0 && (
                <button disabled={busy} onClick={() => rollback(v.id)} title="Restore this version's code (data is kept)">
                  restore
                </button>
              )}
            </li>
          ))}
        </ul>
      </aside>}
    </div>
  );
}
