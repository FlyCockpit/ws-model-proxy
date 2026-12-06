import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { AppFrame } from "@/components/app-frame";
import {
  isForbiddenError,
  TwoFactorSetupRequired,
} from "@/components/auth/two-factor-setup-required";
import { InlineRetry } from "@/components/inline-retry";
import { PageSkeleton } from "@/components/page-skeleton";
import { resolveRouteSession } from "@/lib/route-session";
import { decideProtectedRouteAccess } from "@/lib/route-session-access";
import { orpc } from "@/utils/orpc";

export const Route = createFileRoute("/$lang/_auth")({
  beforeLoad: async ({ location, params }) => {
    const decision = decideProtectedRouteAccess(await resolveRouteSession());
    if (decision.kind === "error") throw new Error("Route session unavailable");
    if (decision.kind === "redirect-to-login") {
      throw redirect({
        to: "/$lang/login",
        params: { lang: params.lang },
        // Never carry a supplied device code into a sign-in return URL.
        search: {
          redirectTo:
            location.pathname.replace(/\/+$/, "") === `/${params.lang}/device`
              ? location.pathname
              : location.href,
        },
      });
    }
    return { session: decision.session };
  },
  // While the session check runs (a client navigation into the app), the app frame is already
  // drawn and only the page is a skeleton.
  pendingComponent: AuthPending,
  // At once: the default waits a second first, showing nothing where the frame belongs.
  pendingMs: 0,
  component: AuthLayout,
});

function AuthPending() {
  const { lang } = Route.useParams();
  return (
    <AppFrame lang={lang}>
      <PageSkeleton />
    </AppFrame>
  );
}

function AuthLayout() {
  const { session } = Route.useRouteContext();
  const has2FA = session.user.twoFactorEnabled === true;
  // With forced 2FA, every signed-in procedure refuses a person without a second factor
  // (FORBIDDEN). One cheap read tells the layout whether to show the setup instead.
  const probe = useQuery({
    ...orpc.settings.get.queryOptions(),
    enabled: !has2FA,
    retry: false,
    meta: { skipGlobalErrorToast: true },
  });
  const { t } = useTranslation(["common", "dashboard"]);

  if (has2FA) return <Outlet />;

  // The same frame the app draws once the probe answers: only the page is a skeleton.
  if (probe.isPending) return <AuthPending />;

  if (probe.isError) {
    if (isForbiddenError(probe.error)) {
      return <TwoFactorSetupRequired onVerified={() => window.location.reload()} />;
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

  return <Outlet />;
}
