import { describe, expect, it, vi } from "vitest";
import { NO_RUNTIME_COMPAT } from "./runtime-compat.js";

vi.mock("@ws-model-proxy/db", async () => {
  const { mockDeep } = await import("vitest-mock-extended");
  return { default: mockDeep() };
});

const { normalizeNativeResponse } = await import("./send.js");

describe("normalizeNativeResponse cancellation", () => {
  it("cancels the active peek reader when cancelled mid-peek", async () => {
    let upstreamCancelled = false;
    let releaseRead: (() => void) | null = null;
    const body = new ReadableStream<Uint8Array>({
      pull() {
        return new Promise<void>((resolve) => {
          releaseRead = resolve;
        });
      },
      cancel() {
        upstreamCancelled = true;
        releaseRead?.();
      },
    });

    const stream = normalizeNativeResponse({
      body,
      contentType: "application/json",
      family: "chat.completions",
      launch: {
        key: { userId: "u1", runtimeId: "rt1", launchHash: "h1" },
        runtime: NO_RUNTIME_COMPAT,
      },
      estimate: null,
    });

    const reader = stream.getReader();
    const pendingRead = reader.read();
    await Promise.resolve();
    await reader.cancel("client_abort");
    await pendingRead.catch(() => undefined);
    expect(upstreamCancelled).toBe(true);
  });
});
