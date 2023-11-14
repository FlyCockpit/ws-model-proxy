import { beforeEach, describe, expect, it, vi } from "vitest";

// The singleton's default probe imports the mailer (whose env validation needs
// DATABASE_URL); the cache under test takes `verify` injected anyway.
vi.mock("@ws-model-proxy/mailer", () => ({ verifyTransport: vi.fn(async () => true) }));

import {
  createEmailTransportHealth,
  EMAIL_TRANSPORT_HEALTH_TTL_MS,
  getEmailTransportHealth,
  resetEmailTransportHealthForTest,
} from "./email-transport-health";

describe("createEmailTransportHealth", () => {
  let clock = 0;
  const now = () => clock;

  beforeEach(() => {
    clock = 0;
  });

  it("probes once and serves the verdict from the cache for the TTL", async () => {
    const verify = vi.fn(async () => true);
    const health = createEmailTransportHealth({ verify, now });

    expect(await health()).toBe(true);
    expect(await health()).toBe(true);
    clock += EMAIL_TRANSPORT_HEALTH_TTL_MS - 1;
    expect(await health()).toBe(true);

    expect(verify).toHaveBeenCalledTimes(1);
  });

  it("probes again once the TTL has passed", async () => {
    const verify = vi.fn(async () => true);
    const health = createEmailTransportHealth({ verify, now });

    await health();
    clock += EMAIL_TRANSPORT_HEALTH_TTL_MS;
    await health();

    expect(verify).toHaveBeenCalledTimes(2);
  });

  it("single-flights: concurrent callers share one probe", async () => {
    let release!: (ok: boolean) => void;
    const verify = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          release = resolve;
        }),
    );
    const health = createEmailTransportHealth({ verify, now });

    const first = health();
    const second = health();
    const third = health();
    release(true);
    const [a, b, c] = await Promise.all([first, second, third]);

    expect([a, b, c]).toEqual([true, true, true]);
    expect(verify).toHaveBeenCalledTimes(1);
    // Late callers inside the fresh window also ride the one probe.
    expect(await health()).toBe(true);
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it("caches a false verdict too (a broken SMTP host is not retried within the window)", async () => {
    const verify = vi.fn(async () => false);
    const health = createEmailTransportHealth({ verify, now });

    expect(await health()).toBe(false);
    expect(await health()).toBe(false);
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it("maps a rejected probe to false and still caches it (never throws, never wedges)", async () => {
    const verify = vi.fn(async () => {
      throw new TypeError("handshake exploded");
    });
    const health = createEmailTransportHealth({ verify, now });

    await expect(health()).resolves.toBe(false);
    await expect(health()).resolves.toBe(false);
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it("clears the flight when the probe fails so the next call starts a new one", async () => {
    let fails = true;
    const verify = vi.fn(async () => {
      if (fails) throw new Error("down");
      return true;
    });
    const health = createEmailTransportHealth({ verify, now });

    await expect(health()).resolves.toBe(false);
    fails = false;
    clock += EMAIL_TRANSPORT_HEALTH_TTL_MS;
    await expect(health()).resolves.toBe(true);
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it("isFresh tracks the window without probing", async () => {
    const verify = vi.fn(async () => true);
    const health = createEmailTransportHealth({ verify, now });

    expect(health.isFresh()).toBe(false);
    await health();
    expect(health.isFresh()).toBe(true);
    clock += EMAIL_TRANSPORT_HEALTH_TTL_MS;
    expect(health.isFresh()).toBe(false);
    expect(verify).toHaveBeenCalledTimes(1);
  });
});

describe("getEmailTransportHealth singleton", () => {
  beforeEach(resetEmailTransportHealthForTest);

  it("hands every caller the same instance so they share one verdict", async () => {
    expect(getEmailTransportHealth()).toBe(getEmailTransportHealth());
  });

  it("resetEmailTransportHealthForTest installs a fresh instance", () => {
    const first = getEmailTransportHealth();
    resetEmailTransportHealthForTest();
    expect(getEmailTransportHealth()).not.toBe(first);
  });
});
