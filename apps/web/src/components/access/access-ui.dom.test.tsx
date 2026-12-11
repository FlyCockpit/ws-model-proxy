// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: "en-US" } }),
}));
vi.mock("@ws-model-proxy/ui/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

import { credentialStatus, expiryFromChoice } from "./credential-meta-utils";
import { SecretReveal } from "./secret-reveal";

afterEach(cleanup);

describe("SecretReveal", () => {
  it("starts masked, copies the secret, toggles visibility and closes on I copied it", async () => {
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    const onDone = vi.fn();
    render(<SecretReveal value="wsmp_key_secret" onDone={onDone} />);
    const status = screen.getByRole("status");
    expect(status.textContent).toBe("");
    expect(screen.getByText("••••••••")).toBeTruthy();
    expect(screen.queryByText("wsmp_key_secret")).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "access:secret.copy" }));
    });
    expect(writeText).toHaveBeenCalledWith("wsmp_key_secret");
    expect(status.textContent).toBe("common:actions.copied");
    const firstAnnouncement = status.firstChild;
    expect(screen.queryByText("wsmp_key_secret")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "access:secret.show" }));
    expect(
      screen.getByText("wsmp_key_secret").closest("pre")?.classList.contains("select-all"),
    ).toBe(true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "access:secret.copy" }));
    });
    expect(writeText).toHaveBeenNthCalledWith(2, "wsmp_key_secret");
    expect(screen.getByRole("status")).toBe(status);
    expect(status.textContent).toBe("common:actions.copied");
    expect(status.firstChild).not.toBe(firstAnnouncement);
    fireEvent.click(screen.getByRole("button", { name: "access:secret.hide" }));
    expect(screen.queryByText("wsmp_key_secret")).toBeNull();
    expect(screen.getByText("••••••••")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "access:secret.done" }));
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it("explains manual copy after clipboard failure and keeps a replacement masked", async () => {
    const pendingCopy = Promise.withResolvers<void>();
    const denied = new Error("clipboard denied");
    const writeText = vi
      .fn<Clipboard["writeText"]>()
      .mockRejectedValueOnce(denied)
      .mockRejectedValueOnce(denied)
      .mockReturnValueOnce(pendingCopy.promise);
    Object.assign(navigator, { clipboard: { writeText } });
    const onDone = vi.fn();
    const { rerender } = render(<SecretReveal value="initial-secret" onDone={onDone} />);
    const copy = screen.getByRole("button", { name: "access:secret.copy" });
    await act(async () => {
      fireEvent.click(copy);
    });
    expect(screen.getByRole("status").textContent).toBe("access:secret.copyFailed");
    expect(screen.queryByText("initial-secret")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "access:secret.show" }));
    await act(async () => {
      fireEvent.click(copy);
    });
    expect(screen.getByRole("status").textContent).toBe("access:secret.copyFailed");
    expect(screen.getByText("initial-secret")).toBeTruthy();

    fireEvent.click(copy);
    rerender(<SecretReveal value="replacement-secret" onDone={onDone} />);
    expect(screen.getByText("••••••••")).toBeTruthy();
    await act(async () => {
      pendingCopy.reject(denied);
    });
    expect(screen.getByRole("status").textContent).toBe("");
    expect(screen.queryByText("replacement-secret")).toBeNull();
  });

  it.each([true, false])("reports the latest copy outcome (success: %s)", async (success) => {
    const firstCopy = Promise.withResolvers<void>();
    const writeText = vi.fn<Clipboard["writeText"]>().mockReturnValueOnce(firstCopy.promise);
    if (success) writeText.mockResolvedValueOnce(undefined);
    else writeText.mockRejectedValueOnce(new Error("clipboard denied"));
    Object.assign(navigator, { clipboard: { writeText } });
    render(<SecretReveal value="private-key" onDone={vi.fn()} />);
    const copy = screen.getByRole("button", { name: "access:secret.copy" });
    fireEvent.click(copy);
    await act(async () => {
      fireEvent.click(copy);
    });
    await act(async () => {
      if (success) firstCopy.reject(new Error("clipboard denied"));
      else firstCopy.resolve();
    });
    expect(writeText).toHaveBeenNthCalledWith(2, "private-key");
    expect(screen.getByRole("status").textContent).toBe(
      success ? "common:actions.copied" : "access:secret.copyFailed",
    );
    expect(screen.queryByText("private-key")).toBeNull();
  });
});

describe("credential helpers", () => {
  const base = { createdAt: "2026-01-01T00:00:00Z", lastUsedAt: null };
  it("derives the status", () => {
    const now = Date.parse("2026-06-01T00:00:00Z");
    expect(credentialStatus({ ...base, expiresAt: null, revokedAt: null }, now)).toBe("active");
    expect(
      credentialStatus({ ...base, expiresAt: "2026-05-01T00:00:00Z", revokedAt: null }, now),
    ).toBe("expired");
    expect(
      credentialStatus({ ...base, expiresAt: null, revokedAt: "2026-02-01T00:00:00Z" }, now),
    ).toBe("revoked");
    // A no-expiry agent token refused while the server disallows no-expiry tokens.
    expect(
      credentialStatus({ ...base, expiresAt: null, revokedAt: null, blockedByPolicy: true }, now),
    ).toBe("blocked");
    expect(
      credentialStatus(
        { ...base, expiresAt: null, revokedAt: "2026-02-01T00:00:00Z", blockedByPolicy: true },
        now,
      ),
    ).toBe("revoked");
  });

  it("keeps a one-year expiry inside the server's 365-day cap", () => {
    const now = Date.parse("2026-01-01T00:00:00Z");
    const year = Date.parse(expiryFromChoice("y1", now) ?? "") - now;
    expect(year).toBeLessThan(365 * 86_400_000);
    expect(expiryFromChoice("never", now)).toBeNull();
  });
});
