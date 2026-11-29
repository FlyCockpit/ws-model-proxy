// @vitest-environment jsdom
import { act } from "@testing-library/react";
import type { ReactNode } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ pathname: "/en-US/login" }));

vi.mock("@tanstack/react-router", () => ({
  useRouterState: ({
    select,
  }: {
    select: (s: { location: { pathname: string }; matches: unknown[] }) => unknown;
  }) => select({ location: { pathname: state.pathname }, matches: [] }),
  useMatch: ({ select }: { select: (match: { routeId: string }) => unknown }) =>
    select({ routeId: "__root__" }),
  Link: ({ children }: { children: ReactNode }) => <a href="/">{children}</a>,
}));

import i18n from "@/i18n";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "@/i18n/config";
import { ShellSkeleton } from "./shell-skeleton";

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
  vi.restoreAllMocks();
  await i18n.changeLanguage(DEFAULT_LOCALE);
});

describe("pending shell hydration", () => {
  it.each(
    SUPPORTED_LOCALES.flatMap((locale) =>
      SUPPORTED_LOCALES.flatMap((browserLocale) =>
        ["login", "nodes", "admin", "missing"].map((page) => ({ locale, browserLocale, page })),
      ),
    ),
  )(
    "hydrates /$locale/$page with browser language $browserLocale",
    async ({ locale, browserLocale, page }) => {
      state.pathname = `/${locale}/${page}`;
      // The server singleton has no request-specific language. The browser can
      // already have the URL locale loaded when it hydrates the same shell.
      await i18n.changeLanguage(DEFAULT_LOCALE);
      const html = renderToString(<ShellSkeleton />);
      // The namespaces used in SSR are eager; the other namespaces stay lazy.
      expect(i18n.hasResourceBundle(locale, "nav")).toBe(true);
      expect(i18n.hasResourceBundle(locale, "common")).toBe(true);
      await i18n.changeLanguage(browserLocale);
      container = document.createElement("div");
      container.innerHTML = html;
      const serverSkip = container.querySelector('a[href="#main-content"]')?.textContent;
      expect(serverSkip).toBe(i18n.t("nav:skipToContent", { lng: locale }));
      document.body.append(container);
      const errors: unknown[] = [];
      const consoleError = vi.spyOn(console, "error");
      await act(async () => {
        if (!container) throw new Error("missing hydration container");
        root = hydrateRoot(container, <ShellSkeleton />, {
          onRecoverableError: (error) => errors.push(error),
        });
      });
      expect(errors).toEqual([]);
      expect(consoleError).not.toHaveBeenCalled();
      expect(container.querySelector('a[href="#main-content"]')?.textContent).toBe(
        i18n.t("nav:skipToContent", { lng: locale }),
      );
      if (page !== "login") {
        expect(container.querySelector('[role="status"]')?.textContent).toBe(
          i18n.t("common:loading", { lng: locale }),
        );
      }
    },
  );

  it("still loads the non-shell namespaces of a non-default locale", async () => {
    for (const locale of SUPPORTED_LOCALES) {
      await i18n.changeLanguage(locale);
      await vi.waitFor(() => expect(i18n.hasResourceBundle(locale, "auth")).toBe(true));
    }
  });
});
