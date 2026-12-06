import { useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, notFound, redirect, useRouter } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import {
  isForbiddenError,
  TwoFactorSetupRequired,
} from "@/components/auth/two-factor-setup-required";
import { InlineRetry } from "@/components/inline-retry";
import { McpConsentPage } from "@/components/mcp/mcp-consent-page";
import { McpPageSkeleton } from "@/components/mcp/mcp-page-skeleton";
import { mcpPageHref } from "@/lib/mcp-oauth-search";
import { resolveRouteSession } from "@/lib/route-session";
import { decideMcpConsentRouteAccess } from "@/lib/route-session-access";
import { getMcpWebAvailability } from "@/server/mcp-availability";
import { getRawRequestSearch } from "@/server/raw-request-search";
import { orpc } from "@/utils/orpc";

/**
 * MCP OAuth consent page (Phase 6) — `packages/auth/src/mcp-config.ts`
 * `MCP_CONSENT_PAGE_PATH_DEFAULT`.
 *
 * Requires a browser session (unauthenticated visitors are sent to the MCP
 * login page with the signed query preserved byte-identically) and a usable
 * signed OAuth transaction in the URL. The UI lives in
 * `@/components/mcp/mcp-consent-page` (DOM-testable without a router).
 */
export const Route = createFileRoute("/$lang/mcp-consent")({
  // Pass the ENTIRE search through unchanged: the signed OAuth parameters are
  // the transaction (consent re-validates them from the forwarded
  // oauth_query).
  validateSearch: (search: Record<string, unknown>) => search,
  beforeLoad: async ({ params }) => {
    const availability = await getMcpWebAvailability();
    if (!availability.enabled) throw notFound();
    const decision = decideMcpConsentRouteAccess(await resolveRouteSession());
    if (decision.kind === "error") throw new Error("Route session unavailable");
    if (decision.kind === "redirect-to-mcp-login") {
      // The signed OAuth query must survive this transition BYTE-IDENTICALLY.
      // TanStack Router reserializes search on every navigation (installed
      // router-core dist router.js buildLocation/buildAndCommitLocation —
      // `search: true`, href navigations, and even `location.searchStr` are
      // parse→stringify round trips), which collapses Better Auth's REPEATED
      // `ba_param` keys and kills the signature (R83/R84 F1). The href is
      // therefore built from the RAW query — `window.location.search` in the
      // browser, the raw request URL on the server — and `reloadDocument:
      // true` makes the client execute it as a document navigation
      // (`window.location.href = href`, raw string; the server serves the
      // 302 with the same raw Location). Probe-pinned in
      // mcp-page-transition.dom.test.ts.
      const rawSearch =
        typeof window === "undefined" ? await getRawRequestSearch() : window.location.search;
      throw redirect({
        href: mcpPageHref(params.lang, "mcp-login", rawSearch),
        reloadDocument: true,
      });
    }
    return { session: decision.session };
  },
  pendingComponent: McpPageSkeleton,
  component: ConsentRouteComponent,
});

function ConsentRouteComponent() {
  const { session } = Route.useRouteContext();
  const search = Route.useSearch() as Record<string, unknown>;
  const router = useRouter();
  const queryClient = useQueryClient();
  const { t } = useTranslation(["dashboard"]);
  const has2FA = session.user.twoFactorEnabled === true;
  const probe = useQuery({
    ...orpc.settings.get.queryOptions(),
    enabled: !has2FA,
    retry: false,
    meta: { skipGlobalErrorToast: true },
  });

  if (!has2FA) {
    if (probe.isPending) return <McpPageSkeleton />;
    if (probe.isError) {
      if (isForbiddenError(probe.error)) {
        return (
          <TwoFactorSetupRequired
            logPrefix="mcp-consent.twoFactor"
            onVerified={() => {
              void queryClient.invalidateQueries();
              void router.invalidate();
            }}
          />
        );
      }
      return (
        <div className="container mx-auto max-w-4xl px-4">
          <InlineRetry
            className="py-12"
            message={t("dashboard:appSettingsLoadFailed")}
            onRetry={() => probe.refetch()}
          />
        </div>
      );
    }
  }

  return <McpConsentPage search={search} />;
}
