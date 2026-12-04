// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ apps: [] as Array<Record<string, unknown>>, revoke: vi.fn() }));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (options: { component: ComponentType }) => ({ options }),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { client?: string; machine?: string }) =>
      opts?.client ? `${key}:${opts.client}:${opts.machine}` : key,
    i18n: { language: "en-US" },
  }),
}));
vi.mock("@ws-model-proxy/ui/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/utils/orpc", () => ({
  orpc: {
    access: {
      connectedApps: {
        list: {
          key: () => ["apps"],
          queryOptions: () => ({ queryKey: ["apps"], queryFn: async () => ({ apps: state.apps }) }),
        },
        revoke: {
          mutationOptions: (options: Record<string, unknown>) => ({
            ...options,
            mutationFn: async (input: { id: string }) => {
              state.revoke(input);
              state.apps = state.apps.filter((app) => app.id !== input.id);
              return { ok: true };
            },
          }),
        },
      },
    },
  },
}));

import { Route } from "./apps";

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
  return client;
}
function app(overrides: Record<string, unknown> = {}) {
  return {
    id: "grant",
    clientId: "cockpit-code",
    clientName: "Cockpit Code",
    machineName: "workstation",
    scopes: ["models:invoke", "offline_access"],
    allPools: true,
    pools: [],
    createdAt: new Date("2026-12-01T00:00:00Z"),
    lastUsedAt: null,
    expiresAt: new Date("2027-03-01T00:00:00Z"),
    ...overrides,
  };
}
afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  state.apps = [];
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
describe("Connected apps", () => {
  it("lists client, self-reported machine, model scope, pools and dates", async () => {
    state.apps = [
      app(),
      app({
        id: "selected",
        machineName: null,
        allPools: false,
        pools: [{ id: "pool", modelId: "me/model", name: "My pool" }],
        lastUsedAt: new Date(),
        expiresAt: null,
      }),
    ];
    await mount();
    expect(await screen.findByText("workstation")).toBeTruthy();
    expect(screen.getAllByText("modelLogin.machineNote")).toHaveLength(2);
    expect(screen.getAllByText("apps.callModels")).toHaveLength(2);
    for (const key of [
      "apps.allPools",
      "apps.created",
      "apps.lastUsed",
      "apps.neverUsed",
      "apps.noExpiry",
      "modelLogin.unknownMachine",
    ])
      expect(screen.getAllByText(key).length).toBeGreaterThan(0);
    expect(screen.getByText("My pool")).toBeTruthy();
  });
  it("requires confirmation, then revokes and refreshes the list", async () => {
    state.apps = [app()];
    const client = await mount();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    fireEvent.click(await screen.findByRole("button", { name: "revoke.action" }));
    const dialog = await screen.findByRole("alertdialog", {
      name: "apps.revokeTitle:Cockpit Code:workstation",
    });
    expect(within(dialog).getByText("apps.revokeDescription")).toBeTruthy();
    expect(state.revoke).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole("button", { name: "common:actions.cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(state.revoke).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "revoke.action" }));
    fireEvent.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: "revoke.action" }),
    );
    await waitFor(() => expect(state.revoke).toHaveBeenCalledWith({ id: "grant" }));
    expect(await screen.findByText("apps.empty")).toBeTruthy();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["apps"] });
  });
  it("explains CLI and TUI login and copies the exact instance origin", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    await mount();
    expect(await screen.findByText("apps.empty")).toBeTruthy();
    expect(screen.getByText(`cockpit-code login wsmp ${window.location.origin}`)).toBeTruthy();
    expect(screen.getByText(`/login wsmp ${window.location.origin}`)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "apps.copyOrigin" }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(window.location.origin));
    fireEvent.click(screen.getByRole("button", { name: "apps.copyCommand" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(`cockpit-code login wsmp ${window.location.origin}`),
    );
  });
});
