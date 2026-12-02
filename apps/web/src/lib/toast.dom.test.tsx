// @vitest-environment jsdom

import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { Toaster } from "@ws-model-proxy/ui/components/sileo";
import { toast } from "@ws-model-proxy/ui/lib/toast";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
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

describe("Toaster + toast single-control action", () => {
  it("renders the action as a non-interactive span inside the toast button without nested interactive controls", () => {
    const onClick = vi.fn();
    const { container } = render(<Toaster />);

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

  it("marks only the title of a long message as repeated", () => {
    vi.useFakeTimers();
    try {
      const { container } = render(<Toaster />);
      act(() => {
        toast.warning("This command cannot be typed safely. The terminal tab explains why.");
      });
      act(() => {
        toast.info("Saved");
      });
      const toasts = [...container.querySelectorAll("[data-sileo-toast]")];
      const title = (el?: Element) => el?.querySelector("[data-sileo-title]");
      const long = toasts.find((el) => title(el)?.textContent?.startsWith("This command"));
      const short = toasts.find((el) => title(el)?.textContent === "Saved");
      expect(title(long)?.classList.contains("toast-title-repeated")).toBe(true);
      expect(title(short)?.classList.contains("toast-title-repeated")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not collapse a long message on its own before it leaves", () => {
    vi.useFakeTimers();
    try {
      const { container } = render(<Toaster />);
      act(() => {
        toast.warning("This command cannot be typed safely. The terminal tab explains why.");
      });
      const el = () => container.querySelector("[data-sileo-toast]");
      for (const ms of [200, 4_000, 1_500]) {
        act(() => {
          vi.advanceTimersByTime(ms);
        });
        expect(el()?.getAttribute("data-expanded")).toBe("true");
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores clicks after toast.clear() clears the action registry", () => {
    const onClick = vi.fn();
    const { container } = render(<Toaster />);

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
