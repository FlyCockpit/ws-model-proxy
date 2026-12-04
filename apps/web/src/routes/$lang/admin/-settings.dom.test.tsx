// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import en from "@/locales/en-US/admin.json";
import es from "@/locales/es-MX/admin.json";

const state = vi.hoisted(() => ({
  enabled: true,
  update: vi.fn(),
  language: "en-US" as "en-US" | "es-MX",
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (options: { component: ComponentType }) => ({
    options,
    useRouteContext: () => ({ session: { user: { twoFactorEnabled: true } } }),
  }),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => {
      const settings = (state.language === "en-US" ? en : es).settings;
      if (key === "settings.deviceLoginStatusEnabled") return settings.deviceLoginStatusEnabled;
      if (key === "settings.deviceLoginStatusDisabled") return settings.deviceLoginStatusDisabled;
      return key;
    },
    i18n: { language: state.language },
  }),
}));
vi.mock("@ws-model-proxy/env/web", () => ({
  env: { VITE_SERVER_URL: "https://proxy.example.test" },
}));
vi.mock("@ws-model-proxy/ui/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/document-identity", () => ({
  fetchWithExpectedIdentity: async () => {
    throw new Error("media unavailable");
  },
}));
vi.mock("@/utils/orpc", () => ({
  orpc: {
    adminSettings: {
      get: {
        queryKey: () => ["settings"],
        queryOptions: () => ({
          queryKey: ["settings"],
          queryFn: async () => ({
            forceTwoFactor: false,
            signupEnabled: true,
            deviceLoginEnabled: state.enabled,
          }),
        }),
      },
      update: {
        mutationOptions: (options: Record<string, unknown>) => ({
          ...options,
          mutationFn: async (input: { deviceLoginEnabled: boolean }) => {
            await state.update(input);
            state.enabled = input.deviceLoginEnabled;
            return {
              forceTwoFactor: false,
              signupEnabled: true,
              deviceLoginEnabled: state.enabled,
            };
          },
        }),
      },
    },
    app: { config: { queryKey: () => ["config"] } },
  },
}));

import { Route } from "./settings";

const clients: QueryClient[] = [];
async function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(client);
  const Component = Route.options.component as ComponentType & { preload?: () => Promise<unknown> };
  await Component.preload?.();
  render(
    <QueryClientProvider client={client}>
      <Component />
    </QueryClientProvider>,
  );
}
beforeEach(() => {
  state.enabled = true;
  state.language = "en-US";
  state.update.mockResolvedValue(undefined);
});
afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  vi.resetAllMocks();
});
describe("Admin device login switch", () => {
  it("shows the server default on and explains that browser login keeps working", async () => {
    await mount();
    const control = await screen.findByRole("switch", { name: "settings.deviceLoginTitle" });
    expect(control.getAttribute("aria-checked")).toBe("true");
    expect(screen.getByText("settings.deviceLoginDescription")).toBeTruthy();
    expect(screen.getByText(en.settings.deviceLoginStatusEnabled)).toBeTruthy();
  });
  it.each(["en-US", "es-MX"] as const)(
    "shows the localized on/off status in %s",
    async (language) => {
      state.language = language;
      const settings = (language === "en-US" ? en : es).settings;
      await mount();
      expect(await screen.findByText(settings.deviceLoginStatusEnabled)).toBeTruthy();
      fireEvent.click(screen.getByRole("switch", { name: "settings.deviceLoginTitle" }));
      expect(await screen.findByText(settings.deviceLoginStatusDisabled)).toBeTruthy();
    },
  );
  it("updates deviceLoginEnabled and reflects the returned state", async () => {
    await mount();
    const control = await screen.findByRole("switch", { name: "settings.deviceLoginTitle" });
    fireEvent.click(control);
    await waitFor(() => expect(state.update).toHaveBeenCalledWith({ deviceLoginEnabled: false }));
    await waitFor(() => expect(control.getAttribute("aria-checked")).toBe("false"));
    expect(screen.getByText(en.settings.deviceLoginStatusDisabled)).toBeTruthy();
    fireEvent.click(control);
    await waitFor(() =>
      expect(state.update).toHaveBeenLastCalledWith({ deviceLoginEnabled: true }),
    );
    await waitFor(() => expect(control.getAttribute("aria-checked")).toBe("true"));
    expect(screen.getByText(en.settings.deviceLoginStatusEnabled)).toBeTruthy();
  });
});
