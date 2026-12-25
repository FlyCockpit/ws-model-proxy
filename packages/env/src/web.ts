import { createEnv } from "@t3-oss/env-core";
import { z } from "zod";
import { APP_NAME_MAX_LENGTH, DEFAULT_APP_NAME, normalizeAppNameInput } from "./app-name.js";
import { originUrl } from "./url.js";

// Narrow type-only shim for `window.location.origin` so this file compiles
// without pulling DOM into the package's `lib`. The runtime guard
// (`typeof window !== "undefined"`) still works on Node (where this module
// happens to be imported during SSR-style flows) and the browser.
declare const window: { location: { origin: string } } | undefined;

/**
 * Build the client env from a Vite-style runtime env (`import.meta.env`).
 * Exported for tests: vitest cannot reach another module's `import.meta.env`,
 * so tests re-run the factory against a plain object instead.
 */
export function createWebEnv(runtime: Record<string, string | undefined>) {
  const baseEnv = createEnv({
    clientPrefix: "VITE_",
    client: {
      VITE_APP_NAME: z.preprocess(
        normalizeAppNameInput,
        z.string().min(1).max(APP_NAME_MAX_LENGTH).optional(),
      ),
      VITE_SERVER_URL: originUrl("VITE_SERVER_URL").optional(),
      VITE_DEV_PORT: z.coerce.number().int().min(1).max(65_535).optional(),
      VITE_DEV_SERVER_URL: originUrl("VITE_DEV_SERVER_URL").optional(),
      // Opt-in developer tooling (TanStack router/query inspectors in `vite dev`).
      // Normalizes to exactly "1" or undefined so the `__root.tsx` gate reads a
      // flag that is either "1" or absent; any other value (a stray `true`, a
      // typo) keeps the devtools off instead of failing the env at boot.
      VITE_DEVTOOLS: z
        .string()
        .transform((value) => (value === "1" ? "1" : undefined))
        .optional(),
    },
    runtimeEnv: runtime,
    emptyStringAsUndefined: true,
  });

  return {
    ...baseEnv,
    get VITE_APP_NAME() {
      return baseEnv.VITE_APP_NAME ?? DEFAULT_APP_NAME;
    },
    get VITE_SERVER_URL() {
      return (
        baseEnv.VITE_SERVER_URL ??
        (typeof window !== "undefined" ? window.location.origin : "http://localhost:3000")
      );
    },
  };
}

export type WebEnv = ReturnType<typeof createWebEnv>;

export const env: WebEnv = createWebEnv(
  (import.meta as unknown as Record<string, unknown>).env as Record<string, string | undefined>,
);
