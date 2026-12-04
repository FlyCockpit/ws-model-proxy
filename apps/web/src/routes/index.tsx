import { createFileRoute, redirect } from "@tanstack/react-router";
import { getInitialLocale } from "@/i18n";
import { appShellHydrated } from "@/lib/app-shell-hydration";

/**
 * Bare `/` lands the visitor at `/${detected-locale}/`. The actual home page
 * lives at `routes/$lang/index.tsx`; this file exists solely to bounce the
 * locale-less URL through the i18n detection chain (URL → localStorage →
 * navigator → DEFAULT_LOCALE).
 */
export const Route = createFileRoute("/")({
  beforeLoad: async () => {
    // The detected locale can change the shell's language and geometry.
    await appShellHydrated();
    throw redirect({
      to: "/$lang",
      params: { lang: getInitialLocale() },
      replace: true,
    });
  },
});
