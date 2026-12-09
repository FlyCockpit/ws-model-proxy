import { expect, it, vi } from "vitest";
import { AdapterError, adapterErrorDetail, logAdapterRejection } from "./errors.js";

it("formats a rejection without including its message", () => {
  expect(adapterErrorDetail(new AdapterError("unsupported_feature", "private input"))).toBe(
    "unsupported_feature",
  );
  expect(adapterErrorDetail(new AdapterError("BAD CODE", "private input", ""))).toBe("unknown");
  expect(adapterErrorDetail(new AdapterError("valid", "private input", "a\n\r\t\0☃👋~"))).toBe(
    "valid:a??????~",
  );
});

it("bounds the code and parameter to the database check", () => {
  const code = "a".repeat(64);
  const detail = adapterErrorDetail(new AdapterError(code, "private input", "p".repeat(200)));
  expect(detail).toBe(`${code}:${"p".repeat(127)}`);
  expect(detail).toHaveLength(192);
  expect(detail).toMatch(/^[a-z0-9_]{1,64}(:[ -~]{1,127})?$/u);
  expect(adapterErrorDetail(new AdapterError(code + "a", "private input"))).toBe("unknown");
});

it("records only adapter rejections, excluding cancellations", () => {
  const cancelled = new AdapterError("cancelled", "private input", "path");
  expect(adapterErrorDetail(cancelled)).toBeNull();
  expect(adapterErrorDetail(new Error("private input"))).toBeNull();
  const onRejection = vi.fn();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const direction = { source: "openai-chat", target: "openai-responses" } as const;
  try {
    logAdapterRejection(cancelled, direction, { onRejection });
    logAdapterRejection(new Error("private input"), direction, { onRejection });
    logAdapterRejection(new AdapterError("invalid_usage", "private input", "usage"), direction, {
      onRejection,
      relayRequestId: "request-1",
    });
    expect(onRejection).toHaveBeenCalledExactlyOnceWith("invalid_usage:usage");
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private input");
  } finally {
    warn.mockRestore();
  }
});
