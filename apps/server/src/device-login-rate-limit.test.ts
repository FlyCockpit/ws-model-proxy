import { expect, it, vi } from "vitest";

vi.mock("@ws-model-proxy/env/server", () => ({
  env: { WMP_RATE_LIMIT_SCALE: 1, TRUST_PROXY_HOPS: 0 },
}));
vi.mock("@ws-model-proxy/auth", () => ({ auth: {} }));

import { limitDeviceLogin } from "./device-login-rate-limit.js";

it("charges wrong codes to IP, user and code; successful reviews do not spend the budget", async () => {
  for (let i = 0; i < 20; i++)
    expect(await limitDeviceLogin("ip-success", "user-success", "code-success", false)).toBe(true);
  for (let i = 0; i < 10; i++)
    expect(await limitDeviceLogin("ip-fail", "user-fail", "code-fail", true)).toBe(true);
  expect(await limitDeviceLogin("ip-other", "user-fail", "code-other", false)).toBe(false);
  expect(await limitDeviceLogin("ip-fail", "user-other", "code-other", false)).toBe(false);
  expect(await limitDeviceLogin("ip-other", "user-other", "code-fail", false)).toBe(false);
  expect(await limitDeviceLogin("ip-other", "user-other", "code-other", false)).toBe(true);
});
