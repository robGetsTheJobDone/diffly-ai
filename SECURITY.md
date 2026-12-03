# Security

## Threat model (v0.1)

Diffly lets an AI agent write and run code. In this preview:

- **Agent-written code runs unsandboxed** inside the server process. It has the server's file system, network and
  environment access, including the LLM API key. Anyone who can talk to the agent can run code on the host.
- **Install scripts run**: `npm_install` uses `pnpm add`, which runs package install scripts.
- **Single operator**: `DIFFLY_AUTH_TOKEN` gates the whole instance. There are no per-user roles yet.
- **Prompt injection**: data your app stores (form input, notes) is visible to the agent on later turns. Don't
  let untrusted users write data into an instance you also build with.

Safe defaults that are enforced:

- The server refuses to bind to a non-loopback address without `DIFFLY_AUTH_TOKEN`.
- The Helm chart generates a token, runs non-root with a read-only root filesystem, drops all capabilities,
  disables service-account token mounting, and creates no Ingress unless you enable one.

Run Diffly only on infrastructure where running your own code would be acceptable. Sandboxed per-app workers
and multi-user auth are on the roadmap.

## Reporting a vulnerability

Please report privately through GitHub: **Security → Report a vulnerability** on this repository
(private vulnerability reporting). Please don't open public issues for security problems.
