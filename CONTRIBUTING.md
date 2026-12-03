# Contributing to Diffly

Thanks for your interest! Diffly is early, so issues describing what you tried to build, and where it broke,
are as valuable as code.

## Development

```sh
pnpm install
cp .env.example .env    # add an LLM API key
pnpm dev                # server + UI on http://127.0.0.1:8787
pnpm typecheck && pnpm test
cargo clippy --workspace --all-targets -- -D warnings
helm lint charts/diffly
```

`pnpm dev:web` runs the UI alone on Vite's dev server (port 5173, proxying `/api` to 8787) if you're working on the host UI.

## Licensing of contributions

Diffly is licensed under the AGPL-3.0 and is also offered under commercial licenses. To keep that possible,
contributions require agreeing to a Contributor License Agreement (CLA). A CLA bot will ask you on your first
pull request. If you'd rather not sign one, opening an issue with a detailed proposal is just as welcome.

## Pull requests

- Keep changes focused; describe the user-visible effect.
- Anything touching the agent's tools, the auth gate, the VFS, or code execution needs a note on security impact.
