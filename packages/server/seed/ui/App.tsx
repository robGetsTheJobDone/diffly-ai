// App shell: navigation + current page + docked chat. The agent may rewrite this file freely —
// the zz rescue panel lives outside the VFS and can always restore a working version.
import { useEffect, useState } from "react";
import pages from "@diffly/pages";
import { Chat } from "./Chat";
import "./app.css";

type Page = { slug: string; title: string; order: number; Component: () => JSX.Element };

function currentSlug() {
  return window.location.hash.replace(/^#\/?/, "");
}

export default function App() {
  const sorted = ([...pages] as Page[]).sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
  const [slug, setSlug] = useState(currentSlug);
  const [chatOpen, setChatOpen] = useState(() => localStorage.getItem("diffly.chatOpen") !== "0");

  useEffect(() => {
    const onHash = () => setSlug(currentSlug());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  useEffect(() => localStorage.setItem("diffly.chatOpen", chatOpen ? "1" : "0"), [chatOpen]);

  const page = sorted.find((p) => p.slug === slug) ?? sorted[0];

  return (
    <div className={chatOpen ? "app-shell with-chat" : "app-shell"}>
      <nav className="app-nav">
        <div className="app-brand">My App</div>
        {sorted.map((p) => (
          <a key={p.slug} href={`#/${p.slug}`} className={p === page ? "active" : ""}>
            {p.title}
          </a>
        ))}
        <div className="app-nav-spacer" />
        <button onClick={() => setChatOpen((o) => !o)}>{chatOpen ? "Hide chat" : "Show chat"}</button>
      </nav>
      <main className="app-main">{page ? <page.Component /> : <p className="muted">No pages yet. Ask the agent to build one.</p>}</main>
      {chatOpen && (
        <aside className="app-chat">
          <Chat compact />
        </aside>
      )}
    </div>
  );
}
