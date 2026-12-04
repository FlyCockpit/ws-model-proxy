// @vitest-environment jsdom
import { focusManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createBrowserHistory,
  createRootRoute,
  createRoute,
  createRouter,
  RouterProvider,
} from "@tanstack/react-router";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  lookup: vi.fn(),
  approve: vi.fn(),
  deny: vi.fn(),
  status: vi.fn(),
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  createFileRoute:
    () => (options: { component: ComponentType; validateSearch: (value: unknown) => unknown }) => ({
      options,
    }),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { count?: number }) => (opts?.count ? `${key}:${opts.count}` : key),
    i18n: { language: "en-US" },
  }),
}));
vi.mock("@/utils/orpc", () => ({
  orpc: {
    deviceLogin: {
      status: { queryOptions: () => ({ queryKey: ["status"], queryFn: mocks.status }) },
      lookup: { mutationOptions: () => ({ mutationFn: mocks.lookup }) },
      approve: { mutationOptions: () => ({ mutationFn: mocks.approve }) },
      deny: { mutationOptions: () => ({ mutationFn: mocks.deny }) },
    },
    access: { connectedApps: { list: { key: () => ["apps"] } } },
    pools: {
      list: {
        queryOptions: () => ({
          queryKey: ["pools"],
          queryFn: async () => ({
            pools: [{ id: "own", slug: "own-pool", callableIds: ["me/model"] }],
            sharedWithMe: [
              { poolId: "shared", canUse: true, callableIds: ["other/shared"] },
              { poolId: "blocked", canUse: false, callableIds: ["other/blocked"] },
            ],
          }),
        }),
      },
    },
  },
}));

import { Route } from "./device";

const clients: QueryClient[] = [];
async function mount(routed = false) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  clients.push(client);
  const Component = Route.options.component as ComponentType & { preload?: () => Promise<unknown> };
  await Component.preload?.();
  const root = createRootRoute();
  const device = createRoute({
    getParentRoute: () => root,
    path: "/$lang/device",
    beforeLoad: (context) => {
      const guard = Route.options.beforeLoad;
      if (typeof guard === "function") return guard(context as never);
    },
    validateSearch: Route.options.validateSearch,
    component: () => <Component />,
  });
  const router = createRouter({
    routeTree: root.addChildren([device]),
    history: createBrowserHistory(),
  });
  render(
    <QueryClientProvider client={client}>
      {routed ? <RouterProvider router={router} /> : <Component />}
    </QueryClientProvider>,
  );
  return client;
}
async function lookup() {
  const input = await screen.findByLabelText("codeLogin.code");
  fireEvent.change(input, { target: { value: "wdjbmjht" } });
  fireEvent.click(screen.getByRole("button", { name: "codeLogin.continue" }));
}
beforeEach(() => {
  mocks.status.mockResolvedValue({ enabled: true });
  mocks.lookup.mockResolvedValue({
    userCode: "WDJB-MJHT",
    clientId: "cockpit-code",
    clientName: "Cockpit Code",
    machineName: "workstation",
    scopes: ["models:invoke", "offline_access"],
    expiresAt: new Date(),
  });
  mocks.approve.mockResolvedValue({ ok: true });
  mocks.deny.mockResolvedValue({ ok: true });
});
afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  vi.resetAllMocks();
  window.history.replaceState({}, "", "/");
});
describe("device login", () => {
  it("never prefills a URL code and formats lowercase, dashed or pasted codes", async () => {
    window.history.replaceState({}, "", "/en-US/device?user_code=BCDF-GHJK&keep=yes#review");
    const historyLength = window.history.length;
    const validateSearch = Route.options.validateSearch;
    if (typeof validateSearch !== "function") throw new Error("Device search validator missing");
    expect(validateSearch({ user_code: "BCDF-GHJK" })).toEqual({});
    await mount(true);
    await waitFor(() => expect(window.location.search).toBe("?keep=yes"));
    expect(window.location.hash).toBe("#review");
    expect(window.history.length).toBe(historyLength);
    const input = await screen.findByLabelText<HTMLInputElement>("codeLogin.code");
    expect(input.value).toBe("");
    for (const value of ["wdjbmjht", "wdjb-mjht", "  wdjb mjht\n"]) {
      fireEvent.change(input, { target: { value } });
      expect(input.value).toBe("WDJB-MJHT");
    }
    expect(mocks.lookup).not.toHaveBeenCalled();
  });
  it("requires eight characters without submitting a partial code", async () => {
    await mount();
    const input = await screen.findByLabelText("codeLogin.code");
    fireEvent.change(input, { target: { value: "BCDF" } });
    fireEvent.click(screen.getByRole("button", { name: "codeLogin.continue" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(mocks.lookup).not.toHaveBeenCalled();
  });
  it.each([
    ["NOT_FOUND", "unknown", "wrong"],
    ["CONFLICT", "used", "used"],
    ["BAD_REQUEST", "expired", "expired"],
    ["FORBIDDEN", "device_login_disabled", "disabled"],
    ["TOO_MANY_REQUESTS", "limit", "limited"],
    ["INTERNAL_SERVER_ERROR", "failure", "failed"],
  ])("shows %s with the next step", async (code, message, key) => {
    mocks.lookup.mockRejectedValue({ code, message });
    await mount();
    await lookup();
    expect((await screen.findByRole("alert")).textContent).toBe(`codeLogin.errors.${key}`);
    expect(screen.queryByRole("button", { name: "modelLogin.approve" })).toBeNull();
    expect(mocks.lookup).toHaveBeenCalledTimes(1);
  });
  it("shows the disabled explanation before entry", async () => {
    mocks.status.mockResolvedValue({ enabled: false });
    await mount();
    expect((await screen.findByRole("alert")).textContent).toBe("codeLogin.errors.disabled");
    expect(screen.queryByLabelText("codeLogin.code")).toBeNull();
  });
  it("rechecks disabled approval and looks up the kept code to return directly to review", async () => {
    mocks.approve.mockRejectedValueOnce({ code: "FORBIDDEN", message: "device_login_disabled" });
    await mount();
    await lookup();
    fireEvent.click(await screen.findByRole("button", { name: "modelLogin.approve" }));
    expect((await screen.findByRole("alert")).textContent).toBe("codeLogin.errors.disabled");
    mocks.status.mockResolvedValueOnce({ enabled: false });
    fireEvent.click(screen.getByRole("button", { name: "common:actions.retry" }));
    await waitFor(() => expect(mocks.status).toHaveBeenCalledTimes(2));
    expect(screen.queryByLabelText("codeLogin.code")).toBeNull();
    await waitFor(() =>
      expect(
        screen.getByRole<HTMLButtonElement>("button", { name: "common:actions.retry" }).disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "common:actions.retry" }));
    expect(await screen.findByText("workstation")).toBeTruthy();
    expect(mocks.lookup).toHaveBeenCalledTimes(2);
    expect(mocks.lookup).toHaveBeenLastCalledWith({ userCode: "WDJB-MJHT" }, expect.anything());
    expect(screen.queryByLabelText("codeLogin.code")).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "modelLogin.approve" }));
    expect(await screen.findByText("codeLogin.done")).toBeTruthy();
  });
  it("inline retry clears a disabled approval error and rechecks the kept code after status failure", async () => {
    mocks.approve.mockRejectedValueOnce({ code: "FORBIDDEN", message: "device_login_disabled" });
    await mount();
    await lookup();
    fireEvent.click(await screen.findByRole("button", { name: "modelLogin.approve" }));
    expect((await screen.findByRole("alert")).textContent).toBe("codeLogin.errors.disabled");
    mocks.status.mockRejectedValueOnce(new Error("network unavailable"));
    fireEvent.click(screen.getByRole("button", { name: "common:actions.retry" }));
    expect(await screen.findByText("codeLogin.statusFailed")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "actions.tryAgain" }));
    expect(await screen.findByText("workstation")).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(mocks.lookup).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "modelLogin.approve" }));
    expect(await screen.findByText("codeLogin.done")).toBeTruthy();
  });
  it("refetches status on window focus even with a fresh cached status", async () => {
    mocks.status.mockResolvedValueOnce({ enabled: false });
    const client = await mount();
    client.setQueryDefaults(["status"], { staleTime: Infinity });
    expect(await screen.findByRole("alert")).toBeTruthy();
    focusManager.setFocused(false);
    focusManager.setFocused(true);
    expect(await screen.findByLabelText("codeLogin.code")).toBeTruthy();
    expect(mocks.status).toHaveBeenCalledTimes(2);
    focusManager.setFocused(undefined);
  });
  it("approves all pools with 90-day default and clears the entry", async () => {
    const client = await mount();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    await lookup();
    expect(await screen.findByText("workstation")).toBeTruthy();
    expect(screen.getByText("modelLogin.machineNote")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "modelLogin.approve" }));
    await waitFor(() =>
      expect(mocks.approve).toHaveBeenCalledWith(
        { userCode: "WDJB-MJHT", poolIds: null, expiresInDays: 90 },
        expect.anything(),
      ),
    );
    expect(await screen.findByText("codeLogin.done")).toBeTruthy();
    expect(screen.queryByText("workstation")).toBeNull();
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["apps"] });
  });
  it("requires a selected pool and sends owned and usable shared pools with chosen expiry", async () => {
    await mount();
    await lookup();
    fireEvent.click(await screen.findByRole("radio", { name: "modelLogin.selectedPools" }));
    fireEvent.click(screen.getByRole("button", { name: "modelLogin.approve" }));
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "modelLogin.approve" }).disabled,
    ).toBe(true);
    expect(mocks.approve).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("checkbox", { name: "me/model" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "other/shared" }));
    expect(screen.queryByRole("checkbox", { name: "other/blocked" })).toBeNull();
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "modelLogin.approve" }).disabled,
    ).toBe(false);
    fireEvent.click(screen.getByRole("radio", { name: "modelLogin.days:7" }));
    fireEvent.click(screen.getByRole("button", { name: "modelLogin.approve" }));
    await waitFor(() =>
      expect(mocks.approve).toHaveBeenCalledWith(
        { userCode: "WDJB-MJHT", poolIds: ["own", "shared"], expiresInDays: 7 },
        expect.anything(),
      ),
    );
  });
  it("shows expiry if approval races the code lifetime", async () => {
    mocks.approve.mockRejectedValue({ code: "BAD_REQUEST", message: "expired" });
    await mount();
    await lookup();
    fireEvent.click(await screen.findByRole("button", { name: "modelLogin.approve" }));
    expect((await screen.findByRole("alert")).textContent).toBe("codeLogin.errors.expired");
    expect(screen.queryByText("codeLogin.done")).toBeNull();
  });
  it.each(["approve", "deny"] as const)(
    "retries the same code after a transient %s failure",
    async (action) => {
      mocks[action].mockRejectedValueOnce({ code: "INTERNAL_SERVER_ERROR", message: "try again" });
      await mount();
      await lookup();
      fireEvent.click(await screen.findByRole("button", { name: `modelLogin.${action}` }));
      expect((await screen.findByRole("alert")).textContent).toBe("codeLogin.errors.failed");
      // Submit unchanged: onChange must not be needed to clear the old error.
      fireEvent.click(screen.getByRole("button", { name: "codeLogin.continue" }));
      expect(await screen.findByText("workstation")).toBeTruthy();
      expect(screen.queryByRole("alert")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: `modelLogin.${action}` }));
      expect(await screen.findByText("codeLogin.done")).toBeTruthy();
      expect(mocks.lookup).toHaveBeenCalledTimes(2);
    },
  );
  it("denies without granting model access", async () => {
    await mount();
    await lookup();
    fireEvent.click(await screen.findByRole("button", { name: "modelLogin.deny" }));
    await waitFor(() =>
      expect(mocks.deny).toHaveBeenCalledWith({ userCode: "WDJB-MJHT" }, expect.anything()),
    );
    expect(await screen.findByText("codeLogin.denied")).toBeTruthy();
    expect(screen.getByText("codeLogin.done")).toBeTruthy();
    expect(mocks.approve).not.toHaveBeenCalled();
  });
});
