// Host entry: mounts the agent-built app (ui/App.tsx in the VFS) at the current version.
// The rescue panel (zz) is mounted separately by vite-plugin-diffly, so a broken app can always be restored.
import { Component, StrictMode, useEffect, useState, type ComponentType, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "@openuidev/react-ui/styles/index.css";
import "./styles.css";
import { Chat } from "./Chat";
import { reportError, useHead } from "./runtime";

class Boundary extends Component<{ children: ReactNode; version: number }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error) {
    reportError(error, `ui/App.tsx v${this.props.version}`);
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="crash">
        <h2>The app crashed at v{this.props.version}</h2>
        <pre>{this.state.error.message}</pre>
        <p>
          Press <kbd>z</kbd> <kbd>z</kbd> to open the rescue panel: ask the agent to fix it, or restore an earlier version.
        </p>
      </div>
    );
  }
}

function Root() {
  const head = useHead();
  const [App, setApp] = useState<ComponentType | null | undefined>(undefined);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (head < 0) return;
    let live = true;
    import(/* @vite-ignore */ `/@diffly/entry.js?v=${head}`)
      .then((m: { default: ComponentType | null }) => {
        if (!live) return;
        setApp(() => m.default);
        setLoadError(null);
      })
      .catch((e) => {
        if (!live) return;
        setLoadError(e instanceof Error ? e.message : String(e));
        reportError(e, `loading ui/App.tsx v${head}`);
      });
    return () => {
      live = false;
    };
  }, [head]);

  if (loadError)
    return (
      <div className="crash">
        <h2>The app failed to load at v{head}</h2>
        <pre>{loadError}</pre>
        <p>
          Press <kbd>z</kbd> <kbd>z</kbd> to open the rescue panel.
        </p>
      </div>
    );
  if (App === undefined) return <div className="crash muted">Loading app…</div>;
  if (App === null) return <Chat />; // no ui/App.tsx in the VFS yet
  return (
    <Boundary key={head} version={head}>
      <App />
    </Boundary>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
