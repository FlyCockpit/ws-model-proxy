import { describe, expect, it } from "vitest";

import { createWebEnv } from "./web.js";

/**
 * Client-prefix schema for the web build-time env (`@ws-model-proxy/env/web`).
 * The devtools opt-in flag is pinned here because the gate in `__root.tsx`
 * compares against the exact string "1": the schema must admit "1" and keep
 * every other value (unset, blank, or anything else) undefined, so the gate
 * reads a flag that is either "1" or absent. The factory seam exists because
 * vitest cannot reach another module's `import.meta.env`.
 */
describe("web env VITE_DEVTOOLS", () => {
  it('admits the exact opt-in string "1"', () => {
    expect(createWebEnv({ VITE_DEVTOOLS: "1" }).VITE_DEVTOOLS).toBe("1");
  });

  it.each(["0", "", "true", "on", "2"])('keeps devtools off for %p (only "1" opts in)', (value) => {
    expect(createWebEnv({ VITE_DEVTOOLS: value }).VITE_DEVTOOLS).toBeUndefined();
  });

  it("stays undefined when the variable is unset", () => {
    expect(createWebEnv({}).VITE_DEVTOOLS).toBeUndefined();
  });

  it("keeps the neighbouring build-time vars working", () => {
    const env = createWebEnv({ VITE_APP_NAME: "WS Model Proxy", VITE_DEVTOOLS: "1" });
    expect(env.VITE_APP_NAME).toBe("WS Model Proxy");
    expect(env.VITE_DEVTOOLS).toBe("1");
  });

  it("defaults the display name when VITE_APP_NAME is unset", () => {
    expect(createWebEnv({}).VITE_APP_NAME).toBe("WS Model Proxy");
  });
});
