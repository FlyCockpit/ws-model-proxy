// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  consent: vi.fn(),
  publicClient: vi.fn(),
  assign: vi.fn(),
  mcpList: vi.fn(),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { count?: number }) => (opts?.count ? `${key}:${opts.count}` : key),
    i18n: { language: "en-US" },
  }),
}));
vi.mock("@/lib/auth-client", () => ({
  authClient: { oauth2: { consent: mocks.consent, publicClient: mocks.publicClient } },
}));
vi.mock("@/utils/orpc", () => ({
  orpc: {
    pools: {
      list: {
        queryOptions: () => ({
          queryKey: ["pools"],
          queryFn: async () => ({
            pools: [{ id: "pool", callableIds: ["me/model"], slug: "model" }],
            sharedWithMe: [],
          }),
        }),
      },
    },
    access: {
      oauthGrants: {
        list: { queryOptions: () => ({ queryKey: ["connections"], queryFn: mocks.mcpList }) },
      },
    },
  },
}));

import { McpConsentPage } from "@/components/mcp/mcp-consent-page";

const clients: QueryClient[] = [];
function mount(
  options: { machineSigned?: boolean; scope?: string; machine?: string; duplicate?: string } = {},
) {
  const search = {
    client_id: "cockpit-code",
    scope: options.scope ?? "models:invoke offline_access",
    machine_name: options.machine ?? "workstation",
    redirect_uri: "http://127.0.0.1:3456/callback",
    sig: "signature",
  };
  const params = new URLSearchParams(search);
  if (options.duplicate) params.append("machine_name", options.duplicate);
  for (const name of [
    "client_id",
    "scope",
    "redirect_uri",
    ...(options.machineSigned === false ? [] : ["machine_name"]),
  ])
    params.append("ba_param", name);
  vi.stubGlobal("location", { search: `?${params}`, assign: mocks.assign });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(client);
  render(
    <QueryClientProvider client={client}>
      <McpConsentPage search={search} />
    </QueryClientProvider>,
  );
}
beforeEach(() => {
  mocks.publicClient.mockResolvedValue({
    data: { client_id: "cockpit-code", client_name: "Cockpit Code" },
    error: null,
  });
  mocks.consent.mockResolvedValue({
    data: { redirect: true, url: "http://127.0.0.1:3456/callback?code=opaque" },
    error: null,
  });
});
afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});
describe("Cockpit Code OAuth consent", () => {
  it("shows the shared model-only review and machine note, and posts modelAccess", async () => {
    mount();
    expect(await screen.findByText("workstation")).toBeTruthy();
    expect(screen.getByText("modelLogin.machineNote")).toBeTruthy();
    expect(screen.getByText("modelLogin.permissions")).toBeTruthy();
    expect(mocks.mcpList).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "modelLogin.approve" }));
    await waitFor(() =>
      expect(mocks.consent).toHaveBeenCalledWith({
        accept: true,
        modelAccess: { poolIds: null, expiresInDays: 90 },
      }),
    );
    await waitFor(() =>
      expect(mocks.assign).toHaveBeenCalledWith("http://127.0.0.1:3456/callback?code=opaque"),
    );
  });
  it("shows the server's sanitized first signed machine value, including code-point truncation", async () => {
    const clean = "😀".repeat(63) + "x";
    mount({
      machine: ` \u202e\u2066${clean}extra\u2069\u200b\u2028\u2029\u0000 `,
      duplicate: "another-machine",
    });
    expect(await screen.findByText(clean)).toBeTruthy();
    expect(screen.queryByText("another-machine")).toBeNull();
  });
  it("sends chosen pools and expiry", async () => {
    mount();
    fireEvent.click(await screen.findByRole("radio", { name: "modelLogin.selectedPools" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: "me/model" }));
    fireEvent.click(screen.getByRole("radio", { name: "modelLogin.days:365" }));
    fireEvent.click(screen.getByRole("button", { name: "modelLogin.approve" }));
    await waitFor(() =>
      expect(mocks.consent).toHaveBeenCalledWith({
        accept: true,
        modelAccess: { poolIds: ["pool"], expiresInDays: 365 },
      }),
    );
  });
  it("does not trust an unsigned machine name", async () => {
    mount({ machineSigned: false });
    expect(await screen.findByText("modelLogin.unknownMachine")).toBeTruthy();
    expect(screen.queryByText("workstation")).toBeNull();
  });
  it("denies through the existing signed-query consent client", async () => {
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "modelLogin.deny" }));
    await waitFor(() => expect(mocks.consent).toHaveBeenCalledWith({ accept: false }));
  });
  it("refuses to describe unexpected scopes as model-only", async () => {
    mount({ scope: "models:invoke mcp:read" });
    expect(await screen.findByText("auth:mcpConsent.invalidTitle")).toBeTruthy();
    expect(mocks.consent).not.toHaveBeenCalled();
  });
});
