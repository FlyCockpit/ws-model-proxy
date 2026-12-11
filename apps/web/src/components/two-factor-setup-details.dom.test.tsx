// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QRCodeSVG } from "qrcode.react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: { field: string }) => (options ? `${key}:${options.field}` : key),
  }),
}));
vi.mock("@ws-model-proxy/ui/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

import { TwoFactorSetupDetails } from "./two-factor-setup-details";

afterEach(cleanup);

it("keeps the TOTP QR visible and masks the setup key and backup codes", async () => {
  const writeText = vi.fn(async () => undefined);
  Object.assign(navigator, { clipboard: { writeText } });
  const seed = "JBSWY3DPEHPK3PXP";
  const totpURI = `otpauth://totp/Example?secret=${seed}`;
  const backupCodes = ["backup-code-a", "backup-code-b"];
  const { container } = render(
    <TwoFactorSetupDetails
      totpURI={totpURI}
      backupCodes={backupCodes}
      qrPrompt="Scan the QR code"
      manualPrompt="Enter the key manually"
      backupCodesLabel="Save these backup codes"
    />,
  );
  // The lazy QR encoder commits its SVG before either value is shown.
  const qr = await waitFor(() => {
    const svg = container.querySelector('svg[height="180"][width="180"]');
    if (!svg?.querySelector("path")) throw new Error("QR not rendered yet");
    return svg;
  });
  const reference = render(<QRCodeSVG value={totpURI} size={180} />);
  expect(qr.innerHTML).toEqual(reference.container.querySelector("svg")?.innerHTML);
  reference.unmount();
  expect(screen.getAllByText("••••••••")).toHaveLength(2);
  expect(container.textContent).not.toContain(seed);
  expect(container.textContent).not.toContain(backupCodes[0]);
  expect(container.textContent).not.toContain(backupCodes[1]);
  fireEvent.click(screen.getByRole("button", { name: "access:secret.copySetupKey" }));
  fireEvent.click(screen.getByRole("button", { name: "access:secret.copyBackupCodes" }));
  await waitFor(() => expect(screen.getAllByText("common:actions.copied")).toHaveLength(2));
  expect(writeText).toHaveBeenNthCalledWith(1, seed);
  expect(writeText).toHaveBeenNthCalledWith(2, backupCodes.join("\n"));

  fireEvent.click(
    screen.getByRole("button", {
      name: "access:secret.showNamed:access:secret.setupKey",
    }),
  );
  expect(screen.getByText(seed)).toBeTruthy();
  expect(container.textContent).not.toContain(backupCodes[0]);
  fireEvent.click(
    screen.getByRole("button", {
      name: "access:secret.hideNamed:access:secret.setupKey",
    }),
  );
  fireEvent.click(
    screen.getByRole("button", {
      name: "access:secret.showNamed:access:secret.backupCodes",
    }),
  );
  expect(container.textContent).toContain(backupCodes.join("\n"));
  expect(container.textContent).not.toContain(seed);
  fireEvent.click(
    screen.getByRole("button", {
      name: "access:secret.hideNamed:access:secret.backupCodes",
    }),
  );
  expect(screen.getAllByText("••••••••")).toHaveLength(2);
  expect(qr.isConnected).toBe(true);
});
