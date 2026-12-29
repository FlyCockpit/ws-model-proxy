/// <reference types="vitest/config" />
// Load root `.env` before any SSR module graph validates process.env.
// Production SSR runs under apps/server (which already loads dotenv); this is
// for local `vite dev` / build where Vite is its own process.
import "@ws-model-proxy/env/load-dotenv";

import { execSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";
import { resolveAppName } from "@ws-model-proxy/env/app-name";
import { defineConfig, loadEnv, type Plugin } from "vite";
import { type VitePluginPWAAPI, VitePWA } from "vite-plugin-pwa";

function getBuildVersion(): string {
  // process.env is correct here — Vite config runs at build time outside the app runtime.
  if (process.env.BUILD_VERSION) return process.env.BUILD_VERSION;
  if (process.env.RENDER_GIT_COMMIT) return process.env.RENDER_GIT_COMMIT;
  try {
    return execSync("git rev-parse --short HEAD", {
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
  } catch {
    // Fallback when git is unavailable (e.g. inside the Docker builder image).
    // Must be unique per build so `useAppUpdate` can still detect new deploys.
    return `build-${randomUUID()}`;
  }
}

// Exposed to the app as `__APP_VERSION__` (define below). Update detection is
// driven by the service-worker lifecycle (vite-plugin-pwa autoUpdate), NOT by
// comparing this string against a fetched version.json — the old version.json
// build plugin and the `useAppUpdate` poll that read it were removed (they
// caused the false "new version available" toast). Kept here as a build
// identifier; pass BUILD_VERSION (the git SHA) in CI/Docker to make it
// deterministic.
const buildVersion = getBuildVersion();

function parseDevPort(value: string | undefined, fallback: number, label: string): number {
  if (!value) return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`${label} must be an integer TCP port between 1 and 65535.`);
  }
  return port;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function getPortlessApiTarget(): string {
  try {
    const raw = readFileSync(path.resolve(import.meta.dirname, "../../portless.json"), "utf-8");
    const config: unknown = JSON.parse(raw);
    if (!isRecord(config) || !isRecord(config.apps)) return "https://api.ws-model-proxy.localhost";
    const server = config.apps["apps/server"];
    if (!isRecord(server) || typeof server.name !== "string" || server.name.length === 0) {
      return "https://api.ws-model-proxy.localhost";
    }
    return `https://${server.name}.localhost`;
  } catch {
    return "https://api.ws-model-proxy.localhost";
  }
}

function normalizeProxyTarget(value: string | undefined): { http: string; ws: string } {
  const target =
    value || (process.env.PORTLESS_URL ? getPortlessApiTarget() : "http://localhost:3000");
  const url = new URL(target);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("VITE_DEV_SERVER_URL must start with http:// or https://.");
  }
  url.pathname = "";
  url.search = "";
  url.hash = "";
  const wsUrl = new URL(url);
  wsUrl.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return { http: url.toString().replace(/\/$/, ""), ws: wsUrl.toString().replace(/\/$/, "") };
}
function tanstackPwaBuildPlugin(api: VitePluginPWAAPI): Plugin {
  const serviceWorkerPath = path.resolve(import.meta.dirname, "dist/client/sw.js");

  return {
    name: "ws-model-proxy:build-pwa",
    apply: "build",
    // TanStack Start marks every production environment as SSR. Generate the
    // service worker when the SSR environment starts: the client assets exist
    // by then, but the server bundle has not yet been finalized.
    applyToEnvironment(environment) {
      return environment.name === "ssr";
    },
    async buildStart() {
      if (existsSync(serviceWorkerPath)) return;
      await api.generateSW();
      if (!existsSync(serviceWorkerPath)) {
        throw new Error("PWA service worker generation did not produce dist/client/sw.js.");
      }
    },
  };
}

export default defineConfig(({ mode }) => {
  // Keep build-time and runtime branding in lockstep by loading the same
  // app-local env files (`apps/web/.env*`) that the client runtime uses.
  const envDir = import.meta.dirname;
  const env = loadEnv(mode, envDir, "VITE_");
  const appName = resolveAppName(env.VITE_APP_NAME);
  const devPort = parseDevPort(
    process.env.VITE_DEV_PORT ?? env.VITE_DEV_PORT ?? process.env.PORT,
    3001,
    "VITE_DEV_PORT",
  );
  const devProxyTarget = normalizeProxyTarget(
    process.env.VITE_DEV_SERVER_URL ?? env.VITE_DEV_SERVER_URL,
  );

  // Full preview (scripts/preview-start.ts): the public address it runs on, so
  // vite accepts requests for that host and never for anything else. Unset for
  // plain `pnpm dev`, which keeps vite's default host behavior.
  const previewOrigin = process.env.PREVIEW_RUNNING_ORIGIN;
  const allowedPreviewHost = previewOrigin ? new URL(previewOrigin).hostname : undefined;

  const pwaPlugins = VitePWA({
    strategies: "injectManifest",
    outDir: "dist/client",
    srcDir: "src",
    filename: "sw.ts",
    registerType: "autoUpdate",
    manifest: {
      name: appName,
      short_name: appName,
      description: "Self-hosted OpenAI-compatible model routing through outbound websockets.",
      // Outputs of pwa-assets.config.ts; purpose defaults to "any".
      icons: [
        { src: "pwa-192x192.png", sizes: "192x192", type: "image/png" },
        { src: "pwa-512x512.png", sizes: "512x512", type: "image/png" },
        {
          src: "maskable-icon-512x512.png",
          sizes: "512x512",
          type: "image/png",
          purpose: "maskable",
        },
      ],
      theme_color: "#101113",
      background_color: "#101113",
    },
    devOptions: { enabled: true, type: "module" },
    injectManifest: {
      globPatterns: ["**/*.{js,css,html,ico,png,svg,woff2}"],
      maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
    },
  });
  const pwaApi = pwaPlugins.find((plugin) => plugin.name === "vite-plugin-pwa")?.api as
    | VitePluginPWAAPI
    | undefined;
  if (!pwaApi) throw new Error("vite-plugin-pwa did not expose its build API.");

  return {
    envDir,
    plugins: [
      tailwindcss(),
      // colocated `.test.tsx` files are unit tests, not routes — never pages.
      tanstackStart({ router: { routeFileIgnorePattern: "\\.test\\." } }),
      react(),
      ...pwaPlugins,
      tanstackPwaBuildPlugin(pwaApi),
    ],
    define: {
      __APP_VERSION__: JSON.stringify(buildVersion),
    },
    resolve: {
      alias: {
        "@": path.resolve(import.meta.dirname, "./src"),
      },
    },
    build: {
      rolldownOptions: {
        output: {
          manualChunks(id) {
            // Anchor on `/node_modules/<pkg>/` so this matches ONLY the React
            // runtime — NOT every package whose path happens to contain the
            // substring "react" (e.g. `react-i18next`). A loose `/react/` test
            // here pulls those heavy,
            // route-specific deps into the eager base chunk and defeats the
            // per-route code-splitting TanStack Start already does. Keep this
            // list to the libraries every page genuinely needs at first paint.
            if (
              id.includes("/node_modules/react/") ||
              id.includes("/node_modules/react-dom/") ||
              id.includes("/node_modules/scheduler/") ||
              id.includes("/node_modules/react-is/")
            ) {
              return "react-vendor";
            }
            if (
              id.includes("/node_modules/@tanstack/react-router/") ||
              id.includes("/node_modules/@tanstack/react-query/") ||
              id.includes("/node_modules/@tanstack/react-form/")
            ) {
              return "tanstack";
            }
            // `next-themes` (ThemeProvider) renders in the root, so it's
            // genuinely needed at first paint — keep it in the eager `ui`
            // chunk. `sileo` is loaded lazily via `sileo-toaster.tsx`, and
            // `lucide-react` is NOT listed here on purpose: a named chunk would
            // collapse every icon used anywhere in the app (admin, dashboard,
            // settings…) into one eager chunk, so first paint pays for icons it
            // never renders. Left unlisted, Rollup splits icons into their
            // owning route chunks and hoists shared ones automatically.
            if (id.includes("/node_modules/next-themes/")) {
              return "ui";
            }
            if (
              id.includes("/node_modules/@orpc/client/") ||
              id.includes("/node_modules/@orpc/server/") ||
              id.includes("/node_modules/@orpc/tanstack-query/")
            ) {
              return "orpc";
            }
            if (id.includes("/node_modules/better-auth/")) {
              return "auth";
            }
            if (id.includes("/node_modules/zod/")) {
              return "zod";
            }
          },
        },
      },
    },
    server: {
      port: devPort,
      // Opt in to 0.0.0.0 when running inside the agent docker-compose stack
      // (docker-compose.agent.yml sets VITE_DEV_HOST=true). Unset on the host
      // so `pnpm dev` keeps its localhost-only default.
      host: process.env.VITE_DEV_HOST === "true" ? true : undefined,
      // The full preview serves the app on one address: only the preview's own
      // host is allowed, and secret files are never served to the browser.
      ...(allowedPreviewHost ? { allowedHosts: [allowedPreviewHost] } : {}),
      fs: {
        deny: [
          ".env*",
          ".preview-credentials.json",
          "*.{crt,pem,key,p12,pfx,cer,der}",
          ".npmrc",
          ".yarnrc.yml",
          "**/.git/**",
        ],
      },
      proxy: {
        // Listed before `/api` so the terminal socket is not swallowed by the HTTP proxy.
        "/api/dashboard/terminal/ws": {
          target: devProxyTarget.ws,
          ws: true,
          changeOrigin: true,
          secure: false,
        },
        // The CLI relay socket, so `wsmp config set-server` can name the dev origin.
        "/api/cli/ws": {
          target: devProxyTarget.ws,
          ws: true,
          changeOrigin: true,
          secure: false,
        },
        // Chat Test → Live transcription: the dashboard-signed realtime socket.
        // Listed before `/api` so the upgrade is not swallowed by the HTTP proxy.
        "/api/internal/chat-test/realtime": {
          target: devProxyTarget.ws,
          ws: true,
          changeOrigin: true,
          secure: false,
        },
        "/api": { target: devProxyTarget.http, changeOrigin: true, secure: false },
        "/rpc": { target: devProxyTarget.http, changeOrigin: true, secure: false },
        "/ws": { target: devProxyTarget.ws, ws: true, changeOrigin: true, secure: false },
      },
    },
    test: {
      // Render time is not what the DOM tests measure; a cold first render on a
      // loaded runner exceeds Vitest's 5 s default. Waits: `src/test-setup.ts`.
      testTimeout: 30_000,
      setupFiles: ["./src/test-setup.ts"],
    },
  };
});
