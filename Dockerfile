# syntax=docker/dockerfile:1.7
# Diffly server image: UI + API on one port, data on /data.
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=8787 \
    DIFFLY_HOST=0.0.0.0 \
    DIFFLY_DATA_DIR=/data \
    COREPACK_HOME=/opt/corepack \
    PNPM_HOME=/home/node/.local/share/pnpm

# pnpm is needed at runtime too: the agent installs npm packages for the apps it builds.
RUN corepack enable && corepack prepare pnpm@10.15.0 --activate \
 && chmod -R a+rX /opt/corepack

WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
COPY examples/node-programs/package.json examples/node-programs/
RUN pnpm install --frozen-lockfile --prod --filter @diffly/server --filter @diffly/web

COPY packages/server packages/server
COPY packages/web packages/web

RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8787

HEALTHCHECK --interval=15s --timeout=3s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"

CMD ["node", "packages/server/server.mjs"]
