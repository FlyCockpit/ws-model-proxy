import { useRouterState } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";

import { RouteContentSkeleton } from "@/components/route-content-skeleton";
import { DEFAULT_LOCALE, isSupportedLocale } from "@/i18n/config";

/**
 * The content area of a page that is still loading, in the page's own shape (its route's
 * `staticData`: list, detail, form or dashboard; lib/pending-layout.ts). It goes where the page
 * goes (inside the app frame), never in place of the frame, so the sidebar, header and bottom nav
 * are on screen from the first frame.
 */
export function PageSkeleton({ pageContainer = false }: { pageContainer?: boolean }) {
  const segment = useRouterState({ select: (state) => state.location.pathname.split("/")[1] });
  const lang = isSupportedLocale(segment) ? segment : DEFAULT_LOCALE;
  // This status is also in the SSR shell, before the route's language effect.
  const { t } = useTranslation("common", { lng: lang });
  return (
    <div data-page-skeleton="" className="flex min-w-0 flex-col">
      <span role="status" className="sr-only">
        {t("common:loading")}
      </span>
      <RouteContentSkeleton pageContainer={pageContainer} />
    </div>
  );
}
