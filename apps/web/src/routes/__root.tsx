// The bundler resolves this to the content-hashed /assets URL of the Latin
// variable Inter subset — the one the UI actually paints (the other subsets
// stay gated behind their unicode-range). Used to <link rel="preload"> it so it
// downloads in parallel with the CSS instead of being discovered only after the
// stylesheet parses (which puts it at the tail of the critical request chain).
import interLatinUrl from "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?url";
import type { QueryClient } from "@tanstack/react-query";
import { ReactQueryDevtools } from "@tanstack/react-query-devtools";
import {
  createRootRouteWithContext,
  HeadContent,
  Outlet,
  Scripts,
  useRouterState,
} from "@tanstack/react-router";
import { TanStackRouterDevtools } from "@tanstack/react-router-devtools";
import { THEME_INIT_SCRIPT } from "@ws-model-proxy/config/theme-init";
import { env } from "@ws-model-proxy/env/web";
import { Toaster } from "@ws-model-proxy/ui/components/sileo";
import { cn } from "@ws-model-proxy/ui/lib/utils";
import { Activity, type ReactNode } from "react";
import { I18nextProvider, useTranslation } from "react-i18next";
import BottomNav from "@/components/bottom-nav";
import ErrorState from "@/components/error-state";
import { FileDropGuard } from "@/components/file-drop-guard";
import Header from "@/components/header";
import { PageSkeleton } from "@/components/page-skeleton";
import { ShellSkeleton } from "@/components/shell-skeleton";
import { ThemeColorSync } from "@/components/theme-color-sync";
import { ThemeProvider } from "@/components/theme-provider";
import { UiLabelsBridge } from "@/components/ui-labels-bridge";
import { useAppUpdate } from "@/hooks/use-app-update";
import { useAuthSession, useIdentityUnverified } from "@/hooks/use-auth-session";
import { useDocumentLang } from "@/hooks/use-document-lang";
import { useHashTargetScroll } from "@/hooks/use-hash-target-scroll";
import { useMobileKeyboard } from "@/hooks/use-mobile-keyboard";
import { useMountEffect } from "@/hooks/use-mount-effect";
import { useNodeLiveUpdates } from "@/hooks/use-node-live-updates";
import { useReloadOnIdentityChange } from "@/hooks/use-reload-on-identity-change";
import { useStaleBuildRecovery } from "@/hooks/use-stale-build-recovery";
import { useUserLocaleSync } from "@/hooks/use-user-locale-sync";
import i18n from "@/i18n";
import { DEFAULT_LOCALE, isSupportedLocale } from "@/i18n/config";
import { I18nReady } from "@/i18n/I18nReady";
import { markAppShellHydrated } from "@/lib/app-shell-hydration";
import { MAIN_SCROLLER_ID } from "@/lib/main-scroller";
import { useAppChrome } from "@/stores/app-chrome";
import { orpc } from "@/utils/orpc";

import "../index.css";

export interface RouterAppContext {
  orpc: typeof orpc;
  queryClient: QueryClient;
}

const APP_NAME = env.VITE_APP_NAME;

export const Route = createRootRouteWithContext<RouterAppContext>()({
  // SPA by default. Individual routes can opt into SSR with `ssr: true` or
  // `ssr: "data-only"`. Keeping the
  // default as SPA avoids running `beforeLoad` auth checks on the server
  // (where browser cookies aren't available) and keeps dashboard data
  // fetching client-side with skeleton loaders.
  ssr: false,
  // shellComponent renders the document (`<html>`/`<head>`/`<body>`/`<Scripts />`)
  // server-side. It's the only piece of the root that runs on the server when
  // `ssr: false` — react-router wraps `component` in `<ClientOnly>` for ssr:false
  // routes (Match.js), so anything inside `RootComponent` is client-only. Without
  // a shellComponent, the SSR response is just a Suspense fallback with no script
  // tag, and hydration never happens.
  shellComponent: RootShell,
  // The server's HTML for an SPA route is this pending state: the shell's geometry, never a bare
  // skeleton, so the first paint is already the app's frame.
  pendingComponent: ShellSkeleton,
  component: RootComponent,
  errorComponent: ErrorState,
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      {
        name: "viewport",
        content: "width=device-width, initial-scale=1.0, viewport-fit=cover",
      },
      { name: "apple-mobile-web-app-capable", content: "yes" },
      { name: "apple-mobile-web-app-status-bar-style", content: "black" },
      { name: "mobile-web-app-capable", content: "yes" },
      // NOTE: `theme-color` is intentionally NOT declared here. It is managed
      // imperatively so it tracks the RESOLVED app theme (next-themes) rather
      // than the OS prefers-color-scheme — THEME_INIT_SCRIPT creates it on the
      // first frame and `useThemeColorMeta` updates it on in-app toggles. A
      // static media-keyed meta here would fight that and reintroduce the
      // white-status-bar-in-dark-mode bug when the OS and app themes disagree.
      {
        title: APP_NAME,
      },
      {
        name: "description",
        content: i18n.t("errors:pageDescription", { appName: APP_NAME }),
      },
    ],
    links: [
      // Preload the Latin Inter subset to pull it out of the critical request
      // chain (HTML → CSS → @font-face → font). `crossOrigin` is required even
      // same-origin: fonts fetch in CORS mode, and an attribute mismatch with
      // the @font-face request would cause a duplicate download.
      {
        rel: "preload",
        href: interLatinUrl,
        as: "font",
        type: "font/woff2",
        crossOrigin: "anonymous",
      },
      {
        rel: "icon",
        href: "/favicon.ico",
      },
      { rel: "manifest", href: "/manifest.webmanifest" },
      { rel: "apple-touch-icon", sizes: "180x180", href: "/apple-touch-icon-180x180.png" },
    ],
  }),
});

function RootShell({ children }: { children: ReactNode }) {
  const lang = useRouterState({
    select: (state) => {
      const segment = state.location.pathname.split("/")[1];
      return isSupportedLocale(segment) ? segment : DEFAULT_LOCALE;
    },
  });

  return (
    <html lang={lang} style={{ colorScheme: "dark light" }}>
      <head>
        {/* Blocking anti-FOUC theme script, inlined (not an external request) so
            it runs before first paint with zero added latency on the critical
            render path. Allowed under `script-src 'self' 'nonce-…'` via a CSP
            sha256 hash derived from THEME_INIT_SCRIPT at server startup — see
            apps/server/src/index.ts. Must stay first in <head> and must NOT be
            async/defer. */}
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}

function RootComponent() {
  const { t } = useTranslation("nav");
  useReloadOnIdentityChange();
  useAppUpdate();
  useStaleBuildRecovery();
  useDocumentLang();
  useHashTargetScroll();
  useUserLocaleSync();
  // The loaded shell renders only after the skeleton hydrated: report it too, so no guard waits on
  // a skeleton that is gone (lib/app-shell-hydration.ts).
  useMountEffect(markAppShellHydrated);
  // One node event stream per signed-in tab; it survives navigation (app and admin pages alike).
  const { state: authState } = useAuthSession();
  // Keyed by the session, so signing in again (or impersonating) opens a fresh stream.
  const liveSession = authState.session;
  useNodeLiveUpdates(liveSession ? (liveSession.session?.id ?? liveSession.user.id) : null);
  const mobileKeyboardOpen = useMobileKeyboard();
  // A page that took the whole viewport (the maximized terminal) hides the chrome; safe areas and
  // the keyboard inset still apply.
  const chromeHidden = useAppChrome((state) => state.hidden);
  // Another tab's identity change is unchecked here. The matched page may be the previous
  // account's (an error reset re-renders retained matches without their guards), so show a
  // skeleton until the watcher confirms the account or replaces the document. Activity preserves
  // route state (including a reset token removed from the URL) while hiding UI and pausing effects.
  const identityUnverified = useIdentityUnverified();

  return (
    <I18nextProvider i18n={i18n}>
      <I18nReady>
        <UiLabelsBridge>
          <ThemeProvider
            attribute="class"
            defaultTheme="system"
            enableSystem
            disableTransitionOnChange
            storageKey="vite-ui-theme"
          >
            <a
              href="#main-content"
              onClick={(event) => {
                event.preventDefault();
                const main = document.getElementById("main-content");
                if (main) {
                  main.scrollTop = 0;
                  main.focus({ preventScroll: true });
                }
              }}
              className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:inline-flex focus:min-h-11 focus:items-center focus:bg-background focus:px-4 focus:text-foreground focus:ring-2 focus:ring-ring"
            >
              {t("skipToContent")}
            </a>
            <div
              className={cn(
                "grid h-svh min-w-0 grid-cols-[minmax(0,1fr)]",
                chromeHidden
                  ? // The keyboard covers the bottom safe area: the two overlap, never add up.
                    "grid-rows-[1fr] pb-[max(0px,calc(var(--safe-area-bottom)-var(--keyboard-inset,0px)))]"
                  : [
                      "grid-rows-[auto_1fr_auto] md:grid-rows-[auto_1fr] md:pb-0",
                      !mobileKeyboardOpen && "pb-[calc(3.5rem_+_var(--safe-area-bottom))]",
                    ],
              )}
              style={{
                paddingTop: "var(--safe-area-top)",
                paddingLeft: "var(--safe-area-left)",
                paddingRight: "var(--safe-area-right)",
              }}
            >
              {chromeHidden ? null : <Header />}
              {/* The only page scroller. [container-type:size] lets the sidebar use 100cqh; fixed
                descendants must be portaled. `relative` makes main the containing block of
                absolutely positioned page content (sr-only labels and live regions), so it scrolls
                and clips with the page instead of extending the document below the viewport. The
                router saves and restores its scroll per history entry under this id and resets it
                to the top on new navigations (router.tsx `scrollToTopSelectors`). No
                `scrollbar-gutter: stable`: the sticky sub-navs and banners inside it are full-bleed.
                There is no footer: phones get the BottomNav. See docs/ui.md § Shell rules */}
              <main
                id="main-content"
                tabIndex={-1}
                data-scroll-restoration-id={MAIN_SCROLLER_ID}
                className="relative min-h-0 min-w-0 overflow-y-auto overflow-x-clip overscroll-contain outline-none [container-type:size]"
              >
                <Activity mode={identityUnverified ? "hidden" : "visible"}>
                  <Outlet />
                </Activity>
                {identityUnverified && <PageSkeleton />}
              </main>
              <BottomNav hidden={mobileKeyboardOpen || chromeHidden} />
            </div>
            <ThemeColorSync />
            <Toaster />
            <FileDropGuard />
            {/* Opt-in: plain `vite dev` stays devtool-free; set VITE_DEVTOOLS=1
                to get the router + query inspectors. The static imports stay —
                Vite tree-shakes the dead branch (and the devtools chunk) out of
                production builds. */}
            {import.meta.env.DEV && import.meta.env.VITE_DEVTOOLS === "1" && (
              <>
                <TanStackRouterDevtools position="bottom-left" />
                <ReactQueryDevtools position="bottom" buttonPosition="bottom-right" />
              </>
            )}
          </ThemeProvider>
        </UiLabelsBridge>
      </I18nReady>
    </I18nextProvider>
  );
}
