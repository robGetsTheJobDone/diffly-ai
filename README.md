# Diffly

**Apps that carry their own builder.** An AI agent lives inside the running app and evolves its UI, backend
and data while you use it. Every change is versioned, and rollback is instant.

> Status: **early preview (v0.1)**. Single-user and single-tenant. Agent-written code runs **unsandboxed**
> inside the server process, so run Diffly only where you'd run your own code, behind its access token.
> See [SECURITY.md](SECURITY.md).

## What it does

Ask the built-in chat for an app ("a CRM with customers, revenue per customer, and a form to add them").
The agent builds and evolves it:

- **Backend functions** (`functions/*.mjs`), callable from the UI and exposed as an **OpenAPI 3.1** spec at `/api/openapi.json`
- **Database schema** through append-only migrations. Data is never rolled back or dropped.
- **Pages, navigation and custom React components**, rendered live, plus the chat itself, which the agent can change too
- **npm packages**, installed on demand

All code lives in a **versioned virtual filesystem** stored in SQLite. Changes load without a restart.
Press **`z z`** anywhere for the rescue panel: it sits outside the agent's reach, so you can always restore a
working version even if the agent breaks the app.

## Quick start

```sh
pnpm install
cp .env.example .env        # set OPENAI_API_KEY (or LLM_PROVIDER=anthropic + ANTHROPIC_API_KEY)
pnpm dev                    # http://127.0.0.1:8787  (UI + API on one port)
```

Single binary with an embedded Node.js runtime (needs a shared `libnode`, e.g. Homebrew `node`):

```sh
cargo run -p diffly -- serve --port 8787
```

### Docker

```sh
docker build -t diffly .
docker run -p 8787:8787 -v diffly-data:/data \
  -e DIFFLY_AUTH_TOKEN=$(openssl rand -hex 20) -e OPENAI_API_KEY=... diffly
```

### Kubernetes (Helm)

```sh
helm install diffly ./charts/diffly -n diffly --create-namespace \
  --set llm.apiKeys.openai=$OPENAI_API_KEY
# token: kubectl -n diffly get secret diffly-auth -o jsonpath='{.data.DIFFLY_AUTH_TOKEN}' | base64 -d
kubectl -n diffly port-forward svc/diffly 8787:80
```

Single replica (SQLite on a PVC), non-root, read-only root filesystem, generated access token that stays the
same across upgrades, and a PVC that is kept on uninstall. See [`charts/diffly/values.yaml`](charts/diffly/values.yaml).

## Configuration

| Variable | Default | |
| --- | --- | --- |
| `LLM_PROVIDER` | `openai` | `openai` (full agent) or `anthropic` (chat only for now) |
| `OPENAI_API_KEY` / `OPENAI_MODEL` | – / `gpt-6.2-sol` | |
| `ANTHROPIC_API_KEY` / `ANTHROPIC_MODEL` / `ANTHROPIC_EFFORT` | – / `claude-opus-5-5` / `medium` | |
| `DIFFLY_AUTH_TOKEN` | – | Required unless bound to localhost. Login page, or `Authorization: Bearer` |
| `DIFFLY_HOST` / `PORT` | `127.0.0.1` / `8787` | |
| `DIFFLY_DATA_DIR` | `./.diffly` | `vfs.db` (code versions), `app.db` (data), `deps/` (npm) |

## Architecture

```
crates/
  diffly-node/   Embeds Node.js (libnode) in Rust via a small C++ shim
  diffly/        `diffly serve` / `diffly run`: one binary, embedded runtime
packages/
  server/        Agent loop, versioned VFS (SQLite), function runtime, migrations, OpenAPI, auth
  web/           Host UI: Vite plugin that serves VFS modules, @diffly/runtime, the zz rescue panel
charts/diffly/   Helm chart
examples/        Plain Node programs used to exercise the embedded runtime
```

Inside an app's VFS: `ui/App.tsx` (shell + nav), `ui/Chat.tsx` (the chat), `pages/*.tsx`, `components/*.tsx`
(custom OpenUI components), `functions/*.mjs`, `migrations/*.sql`, `lib/*`. Agent UI code imports the stable host
API `@diffly/runtime` (`<OpenUI program>`, `api.call`, `ask`, `useHead`). The UI language is
[OpenUI](https://openui.com).

## Roadmap

- Sandboxed per-app worker processes (Node permission model / containers)
- Multi-user auth (OIDC), roles, `ctx.user`, per-function access rules
- Draft → publish versions, one database per tenant
- Agent sees its own UI (headless screenshots), Claude tool loop
- Static single binary (statically linked Node)

## License

[AGPL-3.0](LICENSE). Running a modified Diffly as a network service requires publishing your changes.
Commercial licenses for those who can't comply with the AGPL: see [diffly.ai](https://diffly.ai).
