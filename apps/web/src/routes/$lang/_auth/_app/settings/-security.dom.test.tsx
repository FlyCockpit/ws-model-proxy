// @vitest-environment jsdom
//
// Disable2FASection's inline-error contract: the copy, `aria-invalid`, and the
// `role="alert"` paragraph are keyed off `disableInlineErrorKey`, so a
// `generic` failure (server 500, timeout, unexpected throw) renders NO inline
// error — no rate-limit copy, no red box — and keeps the `couldNotDisable`
// toast. The state-machine tests cannot see this: they only pin the kind
// plumbing, not which copy the component paints.

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  disableResult: { error: null } as { error: unknown },
  disableThrows: null as unknown,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-router")>();
  return {
    ...actual,
    createFileRoute: () => (options: { component: ComponentType }) => ({
      options,
      useRouteContext: () => ({ session: { user: { id: "u1", twoFactorEnabled: true } } }),
    }),
  };
});

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en-US" } }),
}));

vi.mock("@ws-model-proxy/ui/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@/lib/auth-client", () => ({
  authClient: {
    twoFactor: {
      disable: vi.fn(async () => {
        if (state.disableThrows !== null) throw state.disableThrows;
        return state.disableResult;
      }),
    },
  },
}));

// `passwordCapabilities` renders a card below the 2FA card; stubbed so the
// route component mounts as-is.
vi.mock("@/utils/orpc", () => ({
  orpc: {
    auth: {
      passwordCapabilities: {
        queryOptions: () => ({
          queryKey: ["auth", "passwordCapabilities"],
          queryFn: async () => ({ canChangePassword: false }),
        }),
      },
    },
  },
}));

import { toast } from "@ws-model-proxy/ui/lib/toast";
import { Route } from "./security";

// The Start plugin wraps route components in a lazy loader; `preload()` must
// resolve before the component can render (same as `-index.dom.test.tsx`).
const Component = Route.options.component as ComponentType & {
  preload?: () => Promise<unknown>;
};

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <Component />
    </QueryClientProvider>,
  );
}

/** Open the disable flow and submit the given password once. */
async function submitPassword(password: string) {
  await Component.preload?.();
  mount();
  fireEvent.click(screen.getByRole("button", { name: "settings:security.disable2FA" }));
  const box = screen.getByLabelText("auth:fields.password");
  fireEvent.change(box, { target: { value: password } });
  fireEvent.click(screen.getByRole("button", { name: "settings:security.disable" }));
  return box as HTMLInputElement;
}

afterEach(() => {
  cleanup();
  state.disableResult = { error: null };
  state.disableThrows = null;
  vi.mocked(toast.error).mockClear();
  vi.mocked(toast.success).mockClear();
  vi.restoreAllMocks();
});

describe("Disable2FASection inline errors", () => {
  it("bug: a generic failure shows no inline error and no aria-invalid — toast only", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    state.disableThrows = new Error("boom");
    const box = await submitPassword("pw");

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("settings:security.couldNotDisable"),
    );
    expect(screen.queryByText("errors:friendly.rateLimited")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("settings:security.disableInvalidPasswordMsg")).toBeNull();
    expect(box.getAttribute("aria-invalid")).not.toBe("true");
    expect(box.getAttribute("aria-describedby")).toBeNull();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("bug: an invalid password renders the inline copy with aria-invalid and no toast", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    state.disableResult = { error: { code: "INVALID_PASSWORD", status: 401 } };
    const box = await submitPassword("wrong");

    const alert = await screen.findByText("settings:security.disableInvalidPasswordMsg");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.id).toBe("disable-password-error");
    expect(box.getAttribute("aria-invalid")).toBe("true");
    expect(box.getAttribute("aria-describedby")).toBe("disable-password-error");
    expect(toast.error).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
  });

  it("a rate limit renders the friendly rate-limited copy inline, not the invalid-password copy", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    state.disableResult = { error: { status: 429 } };
    const box = await submitPassword("pw");

    const alert = await screen.findByText("errors:friendly.rateLimited");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(box.getAttribute("aria-invalid")).toBe("true");
    expect(screen.queryByText("settings:security.disableInvalidPasswordMsg")).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
    expect(errorSpy).toHaveBeenCalled();
  });
});
