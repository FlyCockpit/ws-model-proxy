// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { markAppShellHydrated, resetAppShellHydrationForTests } from "@/lib/app-shell-hydration";

vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (options: unknown) => ({ options }),
}));
vi.mock("@/i18n", () => ({ getInitialLocale: () => "es-MX" }));
vi.mock("@/hooks/use-change-language", () => ({ useChangeLanguage: vi.fn() }));

import { Route as LangRoute } from "./$lang";
import { Route as IndexRoute } from "./index";

afterEach(() => {
  document.body.innerHTML = "";
  resetAppShellHydrationForTests();
});

describe("locale redirects wait for the SSR shell", () => {
  it.each(["/device", "/login", "/nodes", "/xx-XX/device", "/"])(
    "holds %s until the original path's shell hydrates",
    async (pathname) => {
      document.body.innerHTML = '<div data-app-shell=""></div>';
      const route = pathname === "/" ? IndexRoute : LangRoute;
      const beforeLoad = route.options.beforeLoad;
      if (typeof beforeLoad !== "function") throw new Error("Missing locale guard");
      let settled = false;
      const result = Promise.resolve()
        .then(() =>
          beforeLoad({
            params: { lang: pathname.split("/")[1] },
            location: { pathname, searchStr: "?keep=yes", hash: "review" },
          } as never),
        )
        .catch((error: unknown) => error)
        .then((value) => {
          settled = true;
          return value;
        });
      // Let a synchronous or async guard and its rejection handlers run.
      for (let i = 0; i < 10; i++) await Promise.resolve();
      expect(settled).toBe(false);
      markAppShellHydrated();
      const redirect = await result;
      expect(redirect).toMatchObject({ options: { replace: true } });
      if (pathname !== "/")
        expect(redirect).toMatchObject({
          options: { href: `/en-US${pathname.replace("/xx-XX", "")}?keep=yes#review` },
        });
      else expect(redirect).toMatchObject({ options: { to: "/$lang", params: { lang: "es-MX" } } });
    },
  );
});
