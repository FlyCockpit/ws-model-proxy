// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const { fetchMock } = vi.hoisted(() => {
  const fetchMock = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", fetchMock);
  return { fetchMock };
});
vi.mock("@ws-model-proxy/env/web", () => ({ env: { VITE_SERVER_URL: "https://app.test" } }));
vi.mock("@/i18n", () => ({ default: { language: "en-US" } }));

// Use the real auth client and installed fetch plugins: mocking consent hides
// the default redirect plugin's extra navigation before the hook can own it.
import { authClient } from "@/lib/auth-client";
import { useMcpConsentSubmit } from "./use-mcp-consent-submit";

const navigations = vi.fn();
beforeEach(() => {
  navigations.mockReset();
  fetchMock.mockClear();
  vi.stubGlobal("location", {
    search: "?client_id=cockpit-code&ba_param=client_id&sig=test",
    assign: navigations,
    set href(url: string) {
      navigations(url);
    },
  });
});
afterEach(() => {
  cleanup();
  authClient.$store.atoms.session?.off();
  vi.unstubAllGlobals();
});

it.each([
  ["MCP", true],
  ["MCP", false],
  ["model", true],
  ["model", false],
] as const)("%s consent accept=%s makes exactly one navigation", async (kind, accept) => {
  const url = `http://127.0.0.1:45123/callback?${accept ? "code=test" : "error=access_denied"}`;
  fetchMock.mockImplementation(async () => Response.json({ redirect: true, url }));
  const { result } = renderHook(() => useMcpConsentSubmit());
  await act(() =>
    result.current.submit(
      accept,
      kind === "model"
        ? { modelAccess: { poolIds: null, expiresInDays: 90 } }
        : { scopes: ["read"], nodeIds: null },
    ),
  );
  expect(navigations).toHaveBeenCalledExactlyOnceWith(url);
});

it("an unmounted consent transaction cannot navigate on a late response", async () => {
  let finish = (_response: Response) => {};
  fetchMock.mockImplementation(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  const { result, unmount } = renderHook(() => useMcpConsentSubmit());
  let submission: Promise<void>;
  act(() => {
    submission = result.current.submit(true);
  });
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  unmount();
  await act(async () => {
    finish(Response.json({ redirect: true, url: "http://127.0.0.1:45123/callback?code=test" }));
    await submission;
  });
  expect(navigations).not.toHaveBeenCalled();
});

it("ignores duplicate concurrent submits while one consent request is in flight", async () => {
  let finish = (_response: Response) => {};
  fetchMock.mockImplementation(
    () =>
      new Promise<Response>((resolve) => {
        finish = resolve;
      }),
  );
  const { result } = renderHook(() => useMcpConsentSubmit());
  let first: Promise<void>;
  let second: Promise<void>;
  act(() => {
    first = result.current.submit(true);
    second = result.current.submit(false);
  });
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await act(async () => {
    finish(Response.json({ redirect: true, url: "http://127.0.0.1:45123/callback?code=once" }));
    await Promise.all([first, second]);
  });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(navigations).toHaveBeenCalledExactlyOnceWith("http://127.0.0.1:45123/callback?code=once");
});

it.each(["email", "totp", "otp"])(
  "%s sign-in continuation leaves navigation to the caller",
  async (method) => {
    fetchMock.mockImplementation(async () =>
      Response.json({ redirect: true, url: "https://app.test/en-US/mcp-consent" }),
    );
    const result =
      method === "email"
        ? await authClient.signIn.email({ email: "caller@example.test", password: "test-password" })
        : method === "totp"
          ? await authClient.twoFactor.verifyTotp({ code: "123456" })
          : await authClient.twoFactor.verifyOtp({ code: "123456" });
    expect(result.error).toBeNull();
    expect(result.data).toMatchObject({ redirect: true });
    expect(navigations).not.toHaveBeenCalled();
  },
);
