/**
 * Hard-load every ordered pair of supported login locales in one browser,
 * retaining storage and the HTTP cache. No account is needed. Run against a
 * production build: node scripts/check-locale-hydration.ts --url <app>.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SUPPORTED_LOCALES } from "../packages/config/src/locales.ts";
import { type CheckRun, sessionName, withBrowser } from "./browser-check-lib.ts";

export const INIT_SCRIPT = `
(() => {
  const errors = [];
  window.__localeHydrationErrors = errors;
  const original = console.error;
  console.error = (...args) => {
    errors.push(args.map(String).join(' '));
    original.apply(console, args);
  };
  window.addEventListener('error', (event) => errors.push(event.message));
  window.addEventListener('unhandledrejection', (event) => errors.push(String(event.reason)));
})();
`;

interface Snapshot {
  errors: string[];
  lang: string;
  email: boolean;
}

export async function checkLocaleHydration({ base, browser }: CheckRun): Promise<string[]> {
  const failures: string[] = [];
  for (const [width, height] of [
    [1280, 800],
    [390, 844],
  ] as const) {
    await browser.run(["set", "viewport", String(width), String(height)]);
    for (const from of SUPPORTED_LOCALES) {
      // Include a repeat of the same locale as well as switches in both
      // directions. Each pair starts by hard-loading its source locale.
      for (const to of SUPPORTED_LOCALES) {
        for (const locale of [from, to]) {
          const label = `${width}×${height} ${from} → ${to}, loading ${locale}`;
          await browser.run(["open", `${base}/${locale}/login`]);
          await browser.run(["wait", "#email"]);
          const snapshot = await browser.evalJson<Snapshot>(`(async () => {
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            if (!Array.isArray(window.__localeHydrationErrors)) throw new Error('error recorder was not installed');
            return JSON.stringify({
              errors: window.__localeHydrationErrors,
              lang: document.documentElement.lang,
              email: !!document.querySelector('#email'),
            });
          })()`);
          if (!snapshot.email || snapshot.lang !== locale) {
            failures.push(`${label}: expected the ready login form and html lang=${locale}`);
          }
          for (const error of snapshot.errors) failures.push(`${label}: ${error}`);
        }
      }
    }
  }
  return failures;
}

if (import.meta.filename === process.argv[1]) {
  // Disk-backed scratch, separate for concurrent runs. Never put large
  // browser artifacts in /tmp (which may be a RAM filesystem).
  const cache = join(import.meta.dirname, "../node_modules/.cache");
  mkdirSync(cache, { recursive: true });
  const dir = mkdtempSync(join(cache, "locale-hydration-"));
  const init = join(dir, "init.js");
  writeFileSync(init, INIT_SCRIPT);
  try {
    process.exitCode = await withBrowser(
      "check:locale-hydration",
      sessionName("check-locale-hydration"),
      checkLocaleHydration,
      { launch: ["--init-script", init], mockServer: false },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
