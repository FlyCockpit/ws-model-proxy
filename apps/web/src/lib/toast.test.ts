import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// The eager facade (`@ws-model-proxy/ui/lib/toast` -> `components/sileo`) must
// never pull `sileo` in eagerly; `sileo` loads only through `sileo-toaster`.
vi.mock("sileo", () => {
  throw new Error("sileo must only be loaded through the lazy sileo-toaster chunk");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

const createBackend = () => ({
  show: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
  action: vi.fn(),
  promise: vi.fn(),
  dismiss: vi.fn(),
  clear: vi.fn(),
});

describe("toast facade (@ws-model-proxy/ui/lib/toast)", () => {
  it("queues toasts fired before the viewport loads and flushes them on attach", async () => {
    vi.stubGlobal("window", {});
    const { toast } = await import("@ws-model-proxy/ui/lib/toast");
    const { invokeToastAction, toastQueue } = await import("@ws-model-proxy/ui/components/sileo");
    const onClick = vi.fn();

    toast.success("Saved");
    const errorId = toast.error("Failed", { duration: 5000, action: { label: "Retry", onClick } });
    toast.message("Heads up");
    expect(toastQueue.pendingCount).toBe(3);

    const real = createBackend();
    toastQueue.attach(real as never);

    expect(real.success).toHaveBeenCalledWith({ id: expect.any(String), title: "Saved" });
    expect(real.success.mock.calls[0]?.[0]).not.toHaveProperty("description");
    expect(real.success.mock.calls[0]?.[0]).not.toHaveProperty("button");

    const errorCall = real.error.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(errorCall).toMatchObject({
      id: errorId,
      title: "Failed",
      duration: 5000,
      autopilot: { expand: 0, collapse: 0 },
    });
    expect(errorCall).not.toHaveProperty("button");
    expect(errorCall).toHaveProperty("description");

    invokeToastAction(errorId);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(real.show).toHaveBeenCalledWith({ id: expect.any(String), title: "Heads up" });

    toast.clear();
    expect(real.clear).toHaveBeenCalledTimes(1);
    invokeToastAction(errorId);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("gives every toast its own id so two toasts stack instead of merging", async () => {
    vi.stubGlobal("window", {});
    const { toast } = await import("@ws-model-proxy/ui/lib/toast");
    const { toastQueue } = await import("@ws-model-proxy/ui/components/sileo");
    const real = createBackend();
    toastQueue.attach(real as never);

    const first = toast.error("That wasn't found.");
    const second = toast.error("That wasn't found.");

    expect(first).not.toBe(second);
    expect(real.error.mock.calls.map(([options]) => options.id)).toEqual([first, second]);
  });

  it("promotes a long message to description under a short status title and keeps action non-nested", async () => {
    vi.stubGlobal("window", {});
    const { toast } = await import("@ws-model-proxy/ui/lib/toast");
    const { toastQueue } = await import("@ws-model-proxy/ui/components/sileo");
    const real = createBackend();
    toastQueue.attach(real as never);

    // The provider page's warning after a refused key (D4 of e2e5-wmp): one line ran off both screen edges.
    const long =
      "Account added, but the key test failed: The provider refused the key. Copy the key again from the provider's site.";
    const onClick = vi.fn();
    const id = toast.warning(long, { duration: 8000, action: { label: "Retry", onClick } });
    const call = real.warning.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(call).toMatchObject({
      id,
      title: "Warning",
      duration: 8000,
      autopilot: { expand: 0, collapse: 0 },
    });
    expect(call).not.toHaveProperty("button");
    expect(call).toHaveProperty("description");

    toast.error(long);
    toast.info(long);
    toast.message(long);
    expect(real.error).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Error",
        description: long,
        autopilot: { expand: 0, collapse: 0 },
      }),
    );
    expect(real.info).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Info",
        description: long,
        autopilot: { expand: 0, collapse: 0 },
      }),
    );
    expect(real.show).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Notice",
        description: long,
        autopilot: { expand: 0, collapse: 0 },
      }),
    );
  });

  it("supports an explicit short title plus wrapped description", async () => {
    vi.stubGlobal("window", {});
    const { toast } = await import("@ws-model-proxy/ui/lib/toast");
    const { toastQueue } = await import("@ws-model-proxy/ui/components/sileo");
    const real = createBackend();
    toastQueue.attach(real as never);

    toast.error("Upload failed", { description: "File exceeds the 10 MB limit." });

    expect(real.error).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Upload failed",
        description: "File exceeds the 10 MB limit.",
        autopilot: { expand: 0, collapse: 0 },
      }),
    );
  });

  it("measures the title against the pill and viewport width, not just character count", async () => {
    const { pillTitleBudget, titleOverflowsPill } = await import("@ws-model-proxy/ui/lib/toast");
    const budget = pillTitleBudget(16);
    expect(budget).toBe(292);
    expect(pillTitleBudget(16, 1280)).toBe(292);
    expect(pillTitleBudget(16, 390)).toBe(292);
    expect(pillTitleBudget(16, 320)).toBe(238);
    expect(titleOverflowsPill("x", () => ({ width: budget * 0.9, budget }))).toBe(false);
    expect(titleOverflowsPill("x", () => ({ width: budget * 0.96, budget }))).toBe(true);
    // At a 320px phone width, the pill narrows from 350px to 296px.
    const at320 = (m: string) => ({ width: m.length * 6.5, budget: pillTitleBudget(16, 320) });
    expect(titleOverflowsPill("a".repeat(36), at320)).toBe(true);
    // A larger root (4K scaling) leaves less room for the same text.
    expect(pillTitleBudget(24)).toBeLessThan(budget);
    // Multi-line messages always promote to wrapped description.
    expect(titleOverflowsPill("Line 1\nLine 2", () => ({ width: 10, budget }))).toBe(true);
  });

  it("falls back to a length rule where nothing can be measured", async () => {
    const { titleOverflowsPill } = await import("@ws-model-proxy/ui/lib/toast");
    expect(titleOverflowsPill("a".repeat(40), () => null)).toBe(false);
    expect(titleOverflowsPill("a".repeat(41), () => null)).toBe(true);
  });

  it("drops toasts on the server instead of queueing them in the process", async () => {
    const { toast } = await import("@ws-model-proxy/ui/lib/toast");
    const { toastQueue } = await import("@ws-model-proxy/ui/components/sileo");
    toast.error("server-side");
    expect(toastQueue.pendingCount).toBe(0);
  });
});

describe("createDeferredQueue", () => {
  it("buffers, replays in order, bounds overflow, and replays each call once", async () => {
    const { createDeferredQueue } = await import("@ws-model-proxy/ui/lib/deferred-queue");
    const queue = createDeferredQueue<{ show: (msg: string) => void }>(2);
    const seen: string[] = [];
    for (const msg of ["a", "b", "c"]) queue.run((b) => b.show(msg));
    expect(queue.pendingCount).toBe(2);

    const backend = { show: (msg: string) => seen.push(msg) };
    queue.attach(backend);
    queue.attach(backend);
    expect(seen).toEqual(["b", "c"]);
    expect(queue.pendingCount).toBe(0);

    queue.run((b) => b.show("d"));
    expect(seen).toEqual(["b", "c", "d"]);
  });
});

describe("toast title row and card layout (globals.css)", () => {
  const css = readFileSync(
    resolve(import.meta.dirname, "../../../../packages/ui/src/styles/globals.css"),
    "utf8",
  );

  it("caps the header row to the pill and ends a long title with an ellipsis", () => {
    expect(css).toMatch(
      /\[data-sileo-viewport\] \[data-sileo-header-inner\] \{\s*max-width: calc\(var\(--sileo-width\) - 1rem - 10px\);/,
    );
    expect(css).toMatch(
      /\[data-sileo-header-inner\] \[data-sileo-title\] \{\s*min-width: 0;\s*overflow: hidden;\s*text-overflow: ellipsis;/,
    );
  });

  it("renders content-bearing toasts as stable popover cards with wrapped description", () => {
    expect(css).toMatch(
      /\[data-sileo-viewport\] \[data-sileo-toast\]:has\(\[data-sileo-content\]\) \{[\s\S]*?height: auto;[\s\S]*?background-color: var\(--popover\);/,
    );
    expect(css).toMatch(
      /\[data-sileo-viewport\] \[data-sileo-toast\]:has\(\[data-sileo-content\]\) \[data-sileo-description\] \{[\s\S]*?overflow-wrap: anywhere;[\s\S]*?content-visibility: visible;/,
    );
  });

  it("shows titles as written, not in sileo's Title Case", () => {
    expect(css).toMatch(/\[data-sileo-viewport\] \[data-sileo-title\] \{\s*text-transform: none;/);
  });

  it("highlights the action pill when the enclosing toast button is hovered or focused", () => {
    expect(css).toMatch(
      /\[data-sileo-viewport\]\s*\[data-sileo-toast\]:has\(\[data-sileo-button\]\):is\(:hover, :focus-visible\)\s*\[data-sileo-button\]/,
    );
  });
});
