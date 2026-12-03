import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { join } from "node:path";
import { diffly } from "./vite-plugin-diffly.ts";

export default defineConfig({
  plugins: [diffly(), react()],
  // In containers the app dir is read-only; keep Vite's dep cache with the app data.
  cacheDir: process.env.DIFFLY_DATA_DIR ? join(process.env.DIFFLY_DATA_DIR, ".vite") : undefined,
  resolve: {
    // Generated components and agent-installed packages must share the app's single React/OpenUI.
    dedupe: ["react", "react-dom", "@openuidev/react-lang", "@openuidev/react-ui", "zod"],
  },
  optimizeDeps: {
    // Pre-bundle what generated components import, so loading one never forces a page reload.
    include: ["react", "react/jsx-runtime", "react/jsx-dev-runtime", "react-dom", "zod", "zod/v4", "@openuidev/react-lang"],
  },
  server: {
    port: 5173,
    // diffly server (packages/server) — run under node or embedded via diffly-node
    proxy: { "/api": "http://127.0.0.1:8787" },
  },
});
