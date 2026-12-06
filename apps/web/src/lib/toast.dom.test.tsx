// @vitest-environment jsdom

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { Toaster } from "@ws-model-proxy/ui/components/sileo";
import { toast } from "@ws-model-proxy/ui/lib/toast";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("sileo/styles.css", () => ({}));

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

async function renderToaster() {
  const rendered = render(<Toaster />);
  await act(async () => {
    await import("@ws-model-proxy/ui/components/sileo-toaster");
  });
  return rendered;
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", StubResizeObserver);
  vi.stubGlobal("matchMedia", () => ({
    matches: false,
    media: "",
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
  act(() => {
    toast.clear();
  });
});

afterEach(() => {
  act(() => {
    toast.clear();
  });
  cleanup();
  vi.unstubAllGlobals();
});

describe("Toaster + @ws-model-proxy/ui/lib/toast integration", () => {
  it("renders the action as a non-interactive span inside the toast button without nested interactive controls", async () => {
    const onClick = vi.fn();
    const { container } = await renderToaster();

    act(() => {
      toast.error("Sync failed", { action: { label: "Retry", onClick } });
    });

    const toastButton = container.querySelector("[data-sileo-toast]");
    expect(toastButton).toBeTruthy();
    expect(toastButton?.tagName).toBe("BUTTON");
    expect(toastButton?.getAttribute("aria-label")).toBe("Sync failed — Retry");
    expect(toastButton?.querySelectorAll("a, button, [role='button']")).toHaveLength(0);

    const actionPill = toastButton?.querySelector("[data-sileo-button][data-toast-action-id]");
    expect(actionPill?.tagName).toBe("SPAN");
    expect(actionPill?.textContent).toBe("Retry");

    fireEvent.click(actionPill as Element);
    expect(onClick).toHaveBeenCalledTimes(1);

    toastButton?.setAttribute("data-exiting", "true");
    fireEvent.click(actionPill as Element);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("promotes only a long message to description under a short status title", async () => {
    const { container } = await renderToaster();
    const longMsg = "This command cannot be typed safely. The terminal tab explains why.";
    act(() => {
      toast.warning(longMsg);
      toast.info("Saved");
    });
    const toasts = [...container.querySelectorAll("[data-sileo-toast]")];
    const title = (el?: Element) => el?.querySelector("[data-sileo-title]")?.textContent;
    const desc = (el?: Element) => el?.querySelector("[data-sileo-description]")?.textContent;
    const long = toasts.find((el) => title(el) === "Warning");
    const short = toasts.find((el) => title(el) === "Saved");
    expect(desc(long)).toBe(longMsg);
    expect(short?.querySelector("[data-sileo-description]")).toBeNull();
  });

  it("keeps a promoted message readable across timers without collapsing", async () => {
    const { container } = await renderToaster();
    vi.useFakeTimers();
    try {
      const longMsg = "This command cannot be typed safely. The terminal tab explains why.";
      act(() => {
        toast.warning(longMsg, { duration: 10_000 });
      });
      const el = () => container.querySelector("[data-sileo-toast]");
      for (const ms of [200, 4_000, 1_500]) {
        act(() => {
          vi.advanceTimersByTime(ms);
        });
        expect(el()?.querySelector("[data-sileo-description]")?.textContent).toBe(longMsg);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores clicks after toast.clear() clears the action registry", async () => {
    const onClick = vi.fn();
    const { container } = await renderToaster();

    act(() => {
      toast.warning("Connection lost", { action: { label: "Reconnect", onClick } });
    });

    const actionPill = container.querySelector("[data-toast-action-id]");
    expect(actionPill).toBeTruthy();

    act(() => {
      toast.clear();
    });

    fireEvent.click(actionPill as Element);
    expect(onClick).not.toHaveBeenCalled();
  });
});
