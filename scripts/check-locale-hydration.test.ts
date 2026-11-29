import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import { SUPPORTED_LOCALES } from "../packages/config/src/locales.ts";
import type { CheckRun } from "./browser-check-lib.ts";
import { checkLocaleHydration, INIT_SCRIPT } from "./check-locale-hydration.ts";

function harness(errors: string[] = [], ready = true): CheckRun & { loads: string[] } {
  const loads: string[] = [];
  let locale = "";
  let waited = false;
  return {
    base: "http://localhost:3000",
    args: [],
    loads,
    browser: {
      async run(args) {
        if (args[0] === "open") {
          loads.push(args[1] ?? "");
          locale = new URL(args[1] ?? "").pathname.split("/")[1] ?? "";
          waited = false;
        }
        if (args[0] === "wait") {
          assert.equal(args[1], "#email");
          waited = true;
        }
        return "";
      },
      async evalJson<T>() {
        assert.ok(waited, "the login form must be ready before reading errors");
        return { errors, email: ready, lang: locale } as T;
      },
      close() {},
    },
  };
}

describe("hard locale navigation check", () => {
  it("hard-loads every ordered pair at desktop and phone widths", async () => {
    const run = harness();
    assert.deepEqual(await checkLocaleHydration(run), []);
    const expected = SUPPORTED_LOCALES.flatMap((from) =>
      SUPPORTED_LOCALES.flatMap((to) => [from, to].map((locale) => `${run.base}/${locale}/login`)),
    );
    assert.deepEqual(run.loads, [...expected, ...expected]);
  });

  it("fails on console errors and uncaught hydration errors", async () => {
    const failures = await checkLocaleHydration(harness(["React #418"]));
    assert.equal(failures.length, 4 * SUPPORTED_LOCALES.length ** 2);
    assert.ok(failures.every((failure) => failure.includes("React #418")));
  });

  it("fails if the login form is not ready", async () => {
    assert.ok((await checkLocaleHydration(harness([], false))).length > 0);
  });

  it("records console errors and window failures without swallowing them", () => {
    const listeners = new Map<string, (event: { message?: string; reason?: string }) => void>();
    const window = {
      __localeHydrationErrors: [] as string[],
      addEventListener(
        name: string,
        listener: (event: { message?: string; reason?: string }) => void,
      ) {
        listeners.set(name, listener);
      },
    };
    const forwarded: unknown[][] = [];
    const context = { window, console: { error: (...args: unknown[]) => forwarded.push(args) } };
    runInNewContext(`${INIT_SCRIPT}\nconsole.error('React', '#418');`, context);
    listeners.get("error")?.({ message: "uncaught hydration failure" });
    listeners.get("unhandledrejection")?.({ reason: "rejected locale load" });
    assert.deepEqual(Array.from(window.__localeHydrationErrors), [
      "React #418",
      "uncaught hydration failure",
      "rejected locale load",
    ]);
    assert.deepEqual(forwarded, [["React", "#418"]]);
  });
});
