// Rescue panel — injected into every page by vite-plugin-diffly, outside the VFS.
// Press z z (outside text fields) to toggle; Esc closes. Own React root inside a shadow DOM,
// so nothing the agent writes (components, CSS, a crashed app) can break it.
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import openuiCss from "@openuidev/react-ui/styles/index.css?inline";
import hostCss from "./styles.css?inline";
import { Chat } from "./Chat";
import { api, useHead } from "./runtime";

type Version = { id: number; message: string; author: string; created_at: string };

function Versions() {
  const head = useHead();
  const [versions, setVersions] = useState<Version[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api.versions().then((l) => setVersions(l.versions), () => {});
  }, [head]);
  return (
    <div className="rescue-versions">
      <p className="muted">
        Restoring brings back that version's code as a new version. App data is never rolled back.
      </p>
      <ul>
        {versions.map((v) => (
          <li key={v.id} className={v.id === head ? "current" : ""}>
            <span>
              <b>v{v.id}</b> {v.message} <span className="muted">· {v.author} · {v.created_at}</span>
            </span>
            {v.id === head ? (
              <span className="muted">current</span>
            ) : (
              v.id !== 0 && (
                <button
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await api.restore(v.id);
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  restore
                </button>
              )
            )}
          </li>
        ))}
      </ul>
    </div>
  );
}

function Rescue() {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<"chat" | "versions">("chat");

  useEffect(() => {
    let last = 0;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && open) return setOpen(false);
      if (e.key !== "z" || e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.composedPath()[0] as HTMLElement | undefined;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      const now = performance.now();
      if (now - last < 450) {
        last = 0;
        setOpen((o) => !o);
      } else last = now;
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open]);

  if (!open) return <div className="rescue-hint" title="Diffly rescue panel">zz</div>;
  return (
    <div className="rescue-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}>
      <div className="rescue-panel">
        <header>
          <strong>Diffly rescue</strong>
          <button className={tab === "chat" ? "active" : ""} onClick={() => setTab("chat")}>
            Chat
          </button>
          <button className={tab === "versions" ? "active" : ""} onClick={() => setTab("versions")}>
            Versions
          </button>
          <button onClick={() => location.reload()}>Reload app</button>
          <span className="muted">z z / Esc to close</span>
        </header>
        <div className="rescue-body">{tab === "chat" ? <Chat storeKey="diffly.rescue.v1" listenAsk={false} /> : <Versions />}</div>
      </div>
    </div>
  );
}

const RESCUE_CSS = `
:host { all: initial; font-family: ui-sans-serif, system-ui, sans-serif; color: #1a1a1a; }
.rescue-hint { position: fixed; left: 10px; bottom: 10px; z-index: 2147483646; font: 11px ui-monospace, monospace;
  color: #999; background: #fff; border: 1px solid #e2e2de; border-radius: 6px; padding: 2px 6px; opacity: .6; pointer-events: none; }
.rescue-backdrop { position: fixed; inset: 0; z-index: 2147483647; background: rgba(0,0,0,.35); display: flex; justify-content: flex-end; }
.rescue-panel { width: min(1100px, 96vw); height: 100%; background: #f6f6f4; display: flex; flex-direction: column; box-shadow: -8px 0 30px rgba(0,0,0,.2); }
.rescue-panel > header { display: flex; gap: 8px; align-items: center; padding: 10px 14px; background: #fff; border-bottom: 1px solid #e2e2de; }
.rescue-panel > header button { font: inherit; font-size: 13px; padding: 4px 10px; border: 1px solid #d4d4cf; background: #fff; border-radius: 6px; cursor: pointer; }
.rescue-panel > header button.active { background: #1a1a1a; color: #fff; }
.rescue-panel > header .muted { margin-left: auto; }
.rescue-body { flex: 1; min-height: 0; }
.rescue-versions { padding: 16px; overflow: auto; height: 100%; box-sizing: border-box; font-size: 13px; }
.rescue-versions ul { list-style: none; padding: 0; margin: 0; }
.rescue-versions li { display: flex; justify-content: space-between; gap: 10px; padding: 6px 0; border-bottom: 1px solid #ebebe7; }
.rescue-versions li.current { font-weight: 600; }
.rescue-versions button { font: inherit; font-size: 12px; padding: 2px 8px; border: 1px solid #d4d4cf; background: #fff; border-radius: 5px; cursor: pointer; }
`;

const host = document.createElement("div");
host.id = "diffly-rescue";
// Zero-size and fixed: the panel's contents are position:fixed, so the host must not add page height.
host.style.cssText = "position:fixed;top:0;left:0;width:0;height:0;overflow:visible;z-index:2147483647;";
document.documentElement.appendChild(host);
const shadow = host.attachShadow({ mode: "open" });
const style = document.createElement("style");
// OpenUI defines its theme variables on :root, which doesn't exist inside a shadow root.
style.textContent = [openuiCss, hostCss].join("\n").replaceAll(":root", ":host") + RESCUE_CSS;
shadow.appendChild(style);
const mount = document.createElement("div");
shadow.appendChild(mount);
createRoot(mount).render(
  <StrictMode>
    <Rescue />
  </StrictMode>,
);
