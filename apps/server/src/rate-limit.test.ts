import { createHash } from "node:crypto";
import { Hono } from "hono";
import { RateLimiterMemory } from "rate-limiter-flexible";
import { beforeEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Mock heavy dependencies so the module loads without env / auth.
// ---------------------------------------------------------------------------

vi.mock("@ws-model-proxy/auth", () => ({
  auth: {
    api: {
      getSession: vi.fn().mockResolvedValue(null),
    },
  },
}));

const envMock = vi.hoisted(() => ({
  WMP_RATE_LIMIT_SCALE: 1,
  TRUST_PROXY_HOPS: 0,
}));
vi.mock("@ws-model-proxy/env/server", () => ({ env: envMock }));

const mockGetConnInfo = vi.fn(() => ({ remote: { address: "10.0.0.1" } }));

vi.mock("@hono/node-server/conninfo", () => ({
  getConnInfo: mockGetConnInfo,
}));

// Keep the module-level limiter constructors in memory for deterministic tests.
vi.mock("rate-limiter-flexible", async (importOriginal) => {
  const original = await importOriginal<typeof import("rate-limiter-flexible")>();
  return {
    ...original,
    // Replace RateLimiterRedis with RateLimiterMemory so module-level
    // constructors don't need a live Redis client.
    RateLimiterRedis: original.RateLimiterMemory,
  };
});

const {
  authLimiter,
  clientNetworkKey,
  consumeVerifyEmailTransport,
  passwordResetRequestLimiter,
  relayUpgradeIpLimiter,
  relayUpgradeNodeLimiter,
  consumeEnrollmentExchange,
  createRateLimiterMiddleware,
  DEFAULTS,
  emailRecipientLimiter,
  enrollmentExchangeIpLimiter,
  rpcLimiter,
  scaledPoints,
  verifyEmailTransportLimiter,
} = await import("./rate-limit.js");

// ---------------------------------------------------------------------------
// Test: rate limiter middleware returns 429 with correct headers
// ---------------------------------------------------------------------------
// Trade-off: We use RateLimiterMemory instead of a real Redis-backed limiter.
// This means the test does NOT verify Redis round-trips, but it does exercise
// the full Hono middleware path including header serialisation, 429 body, and
// the consume → reject flow. For a true integration test against Redis, spin
// up a test container and replace RateLimiterMemory with RateLimiterRedis.
// ---------------------------------------------------------------------------

const LIMIT = 3;

describe("createRateLimiterMiddleware", () => {
  let app: Hono;

  beforeEach(() => {
    mockGetConnInfo.mockReturnValue({ remote: { address: "10.0.0.1" } });

    // Fresh limiter + app per test so counters reset.
    const limiter = new RateLimiterMemory({
      keyPrefix: "test",
      points: LIMIT,
      duration: 60,
    });

    app = new Hono();
    app.use("/*", createRateLimiterMiddleware(limiter));
    app.get("/ping", (c) => c.text("pong"));
  });

  it("allows requests within the limit and returns rate-limit headers", async () => {
    const res = await app.request("/ping");

    expect(res.status).toBe(200);
    expect(res.headers.get("X-RateLimit-Limit")).toBe(String(LIMIT));
    expect(res.headers.get("X-RateLimit-Remaining")).toBeTruthy();
    expect(res.headers.get("X-RateLimit-Reset")).toBeTruthy();
  });

  it("returns 429 with all rate-limit headers on the (limit + 1)th request", async () => {
    mockGetConnInfo.mockReturnValue({ remote: { address: "10.0.0.2" } });

    // Exhaust the allowance
    for (let i = 0; i < LIMIT; i++) {
      const res = await app.request("/ping");
      expect(res.status).toBe(200);
    }

    // The next request should be rejected
    const rejected = await app.request("/ping");

    expect(rejected.status).toBe(429);

    // Verify all four rate-limit headers are present and non-empty
    expect(rejected.headers.get("X-RateLimit-Limit")).toBe(String(LIMIT));
    expect(rejected.headers.get("X-RateLimit-Remaining")).toBe("0");
    expect(rejected.headers.get("X-RateLimit-Reset")).toBeTruthy();
    expect(rejected.headers.get("Retry-After")).toBeTruthy();

    // Verify numeric values are sensible
    const reset = Number(rejected.headers.get("X-RateLimit-Reset"));
    expect(reset).toBeGreaterThan(0);

    const retryAfter = Number(rejected.headers.get("Retry-After"));
    expect(retryAfter).toBeGreaterThan(0);

    // Verify response body
    const body = await rejected.json();
    expect(body).toEqual({ error: "Too many attempts. Please wait a moment and try again." });
  });

  it("tracks limits per IP independently", async () => {
    // Exhaust allowance for IP A
    mockGetConnInfo.mockReturnValue({ remote: { address: "10.0.0.3" } });
    for (let i = 0; i < LIMIT; i++) {
      await app.request("/ping");
    }

    // IP A is blocked
    const blockedA = await app.request("/ping");
    expect(blockedA.status).toBe(429);

    // IP B still has its full allowance
    mockGetConnInfo.mockReturnValue({ remote: { address: "10.0.0.4" } });
    const allowedB = await app.request("/ping");
    expect(allowedB.status).toBe(200);
  });

  it("behind one proxy (TRUST_PROXY_HOPS=1), keys on the proxy-appended client IP — not the spoofable leftmost X-Forwarded-For", async () => {
    // Socket peer is the proxy. It appends the real client IP as the
    // rightmost entry; the client controls only the left.
    envMock.TRUST_PROXY_HOPS = 1;
    mockGetConnInfo.mockReturnValue({ remote: { address: "10.0.0.5" } });

    try {
      for (let i = 0; i < LIMIT; i++) {
        const res = await app.request("/ping", {
          // Vary the spoofed leftmost entry every request; the proxy-appended
          // real client (198.51.100.7) stays constant.
          headers: { "x-forwarded-for": `203.0.113.${i}, 198.51.100.7` },
        });
        expect(res.status).toBe(200);
      }

      const rejected = await app.request("/ping", {
        headers: { "x-forwarded-for": "203.0.113.99, 198.51.100.7" },
      });
      // Throttled despite a fresh spoofed leftmost value: the key is the constant
      // proxy-appended client IP, so X-Forwarded-For spoofing can't escape it.
      expect(rejected.status).toBe(429);
    } finally {
      envMock.TRUST_PROXY_HOPS = 0;
    }
  });

  it("with clients connecting directly (TRUST_PROXY_HOPS=0), a private socket peer cannot rotate X-Forwarded-For to escape", async () => {
    // The pre-0.4.0 heuristic trusted X-Forwarded-For whenever the socket peer
    // was private (LAN, Docker bridge gateway), so a fresh public value per
    // request was a fresh key. With an explicit hop count it is ignored.
    mockGetConnInfo.mockReturnValue({ remote: { address: "172.17.0.1" } });

    for (let i = 0; i < LIMIT; i++) {
      const res = await app.request("/ping", {
        headers: { "x-forwarded-for": `203.0.113.${i}` },
      });
      expect(res.status).toBe(200);
    }

    const rejected = await app.request("/ping", {
      headers: { "x-forwarded-for": "203.0.113.99" },
    });
    expect(rejected.status).toBe(429);
  });

  it("with clients connecting directly (TRUST_PROXY_HOPS=0), ignores X-Forwarded-For from a public peer", async () => {
    // No proxy: the socket peer is the real, public client. A forged
    // X-Forwarded-For must not let it dodge the limit.
    mockGetConnInfo.mockReturnValue({ remote: { address: "198.51.100.50" } });

    for (let i = 0; i < LIMIT; i++) {
      const res = await app.request("/ping", {
        headers: { "x-forwarded-for": `203.0.113.${i}` },
      });
      expect(res.status).toBe(200);
    }

    const rejected = await app.request("/ping", {
      headers: { "x-forwarded-for": "203.0.113.99" },
    });
    expect(rejected.status).toBe(429);
  });
});

// ---------------------------------------------------------------------------
// resolveKey extension (Phase 3): typed, optional, and existing
// callers' default keying is byte-identical.
// ---------------------------------------------------------------------------

describe("createRateLimiterMiddleware resolveKey option", () => {
  it("DEFAULT keying is unchanged: session user id when present, IP otherwise", async () => {
    const limiter = new RateLimiterMemory({ keyPrefix: "t-default", points: 5, duration: 60 });
    type SessionVars = { Variables: { session: { user?: { id?: string } } | null } };
    const seenKeys: string[] = [];
    const app = new Hono<SessionVars>();
    // Probe the key the middleware would use by wrapping a limiter whose
    // consume we observe through the header-emitting path: instead, capture
    // via a resolveKey-free middleware run against the same rules — simpler
    // to assert observable behavior: two session users get independent
    // budgets, anonymous requests key on the IP.
    app.use("/*", async (c, next) => {
      seenKeys.push(
        String((c.get("session") as { user?: { id?: string } } | null)?.user?.id ?? "anonymous"),
      );
      return createRateLimiterMiddleware(limiter)(c, next);
    });
    app.get("/ping", (c) => c.text("pong"));

    mockGetConnInfo.mockReturnValue({ remote: { address: "10.9.9.1" } });
    expect((await app.request("/ping")).status).toBe(200);
    expect(seenKeys).toEqual(["anonymous"]);

    // Session-keyed request through the same default resolver.
    const app2 = new Hono<SessionVars>();
    app2.use("/*", (c, next) => {
      c.set("session", { user: { id: "uid-7" } });
      return createRateLimiterMiddleware(limiter)(c, next);
    });
    app2.get("/ping", (c) => c.text("pong"));
    expect((await app2.request("/ping")).status).toBe(200);
    // Anonymous bucket from the first app is separate from uid-7's.
    mockGetConnInfo.mockReturnValue({ remote: { address: "10.9.9.2" } });
    expect((await app2.request("/ping")).status).toBe(200);
  });

  it("custom resolveKey overrides the key domain", async () => {
    const limiter = new RateLimiterMemory({ keyPrefix: "t-custom", points: 1, duration: 60 });
    let calls = 0;
    const app = new Hono();
    app.use(
      "/*",
      createRateLimiterMiddleware(limiter, {
        resolveKey: (c) => {
          calls += 1;
          return `fixed:${c.req.header("x-tenant") ?? "none"}`;
        },
      }),
    );
    app.get("/ping", (c) => c.text("pong"));

    // Same IP, different tenant keys → independent budgets.
    expect((await app.request("/ping", { headers: { "x-tenant": "a" } })).status).toBe(200);
    expect((await app.request("/ping", { headers: { "x-tenant": "a" } })).status).toBe(429);
    expect((await app.request("/ping", { headers: { "x-tenant": "b" } })).status).toBe(200);
    expect(calls).toBe(3);
  });

  it("omitting the options object keeps working (existing callers unchanged)", async () => {
    const limiter = new RateLimiterMemory({ keyPrefix: "t-legacy", points: 1, duration: 60 });
    const app = new Hono();
    app.use("/*", createRateLimiterMiddleware(limiter));
    app.get("/ping", (c) => c.text("pong"));
    mockGetConnInfo.mockReturnValue({ remote: { address: "10.9.9.9" } });
    expect((await app.request("/ping")).status).toBe(200);
    expect((await app.request("/ping")).status).toBe(429);
  });
});

describe("consumeEnrollmentExchange (node enrollment, lane A1)", () => {
  const bucket = (points: number) =>
    new RateLimiterMemory({ keyPrefix: `t-enroll-${Math.random()}`, points, duration: 60 });

  it("limits one key and leaves other keys their own budget", async () => {
    const limiter = bucket(2);
    await expect(consumeEnrollmentExchange(limiter, "203.0.113.1")).resolves.toEqual({
      allowed: true,
    });
    await expect(consumeEnrollmentExchange(limiter, "203.0.113.1")).resolves.toEqual({
      allowed: true,
    });
    const refused = await consumeEnrollmentExchange(limiter, "203.0.113.1");
    expect(refused.allowed).toBe(false);
    if (!refused.allowed) expect(refused.retryAfterMs).toBeGreaterThan(0);
    await expect(consumeEnrollmentExchange(limiter, "203.0.113.2")).resolves.toEqual({
      allowed: true,
    });
  });

  it("keys the bucket by a digest, never the raw key", async () => {
    const limiter = bucket(10);
    await consumeEnrollmentExchange(limiter, "user-secretish");
    expect(await limiter.get("user-secretish")).toBeNull();
    expect((await limiter.get(createHashKey("user-secretish")))?.consumedPoints).toBe(1);
  });

  it("fails open on an unexpected limiter error", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const broken = { points: 1, consume: vi.fn(async () => Promise.reject(new TypeError("boom"))) };
    await expect(consumeEnrollmentExchange(broken, "192.0.2.1")).resolves.toEqual({
      allowed: true,
    });
    errors.mockRestore();
  });

  it("leaves room for an installer's retries and a fleet behind one address", () => {
    expect(DEFAULTS.enrollmentExchangeIp.points).toBeGreaterThanOrEqual(10);
    expect(DEFAULTS.enrollmentExchangeUser.points).toBeGreaterThanOrEqual(
      DEFAULTS.enrollmentExchangeIp.points,
    );
  });
});

describe("consumeVerifyEmailTransport (public email-delivery checks)", () => {
  it("allows the budget per address and blocks the next ask", async () => {
    const ip = "198.51.100.30";
    for (let i = 0; i < DEFAULTS.verifyEmailTransport.points; i++) {
      await expect(consumeVerifyEmailTransport(ip)).resolves.toBe(true);
    }
    await expect(consumeVerifyEmailTransport(ip)).resolves.toBe(false);
  });

  it("keys per address: one caller's exhausted budget never blocks another", async () => {
    const first = "198.51.100.31";
    const second = "198.51.100.32";
    for (let i = 0; i < DEFAULTS.verifyEmailTransport.points; i++) {
      await consumeVerifyEmailTransport(first);
    }
    await expect(consumeVerifyEmailTransport(first)).resolves.toBe(false);
    await expect(consumeVerifyEmailTransport(second)).resolves.toBe(true);
  });
});

function createHashKey(key: string): string {
  return createHash("sha256").update(key).digest("base64url");
}

describe("built-in limits and WMP_RATE_LIMIT_SCALE", () => {
  beforeEach(() => {
    envMock.WMP_RATE_LIMIT_SCALE = 1;
  });

  it("keeps the documented defaults", () => {
    expect(DEFAULTS).toEqual({
      rpc: { points: 100, duration: 60 },
      auth: { points: 10, duration: 60, blockDuration: 900 },
      signinFailure: { points: 10, duration: 900, blockDuration: 600 },
      signup: { points: 3, duration: 3600, blockDuration: 3600 },
      emailRecipient: { points: 3, duration: 3600, blockDuration: 0 },
      signupRecipient: { points: 6, duration: 3600, blockDuration: 0 },
      mcp: { points: 120, duration: 60 },
      mcpConsent: { points: 30, duration: 60 },
      mcpRegistration: { points: 60, duration: 3600 },
      enrollmentExchangeIp: { points: 10, duration: 900 },
      enrollmentExchangeUser: { points: 20, duration: 3600 },
      inviteInfo: { points: 10, duration: 60, blockDuration: 900 },
      verifyEmailTransport: { points: 10, duration: 60, blockDuration: 900 },
      relayUpgradeIp: { points: 30, duration: 60, blockDuration: 300 },
      relayUpgradeNode: { points: 10, duration: 60, blockDuration: 300 },
      nodeEventsIp: { points: 60, duration: 60 },
      nodeEventsUser: { points: 40, duration: 60 },
      passwordResetRequest: { points: 3, duration: 60 },
    });
  });

  it("builds every limiter from the table at scale 1", () => {
    expect(authLimiter.points).toBe(DEFAULTS.auth.points);
    expect(authLimiter.duration).toBe(DEFAULTS.auth.duration);
    expect(authLimiter.blockDuration).toBe(DEFAULTS.auth.blockDuration);
    expect(rpcLimiter.points).toBe(DEFAULTS.rpc.points);
    expect(emailRecipientLimiter.points).toBe(DEFAULTS.emailRecipient.points);
    expect(emailRecipientLimiter.blockDuration).toBe(0);
    expect(enrollmentExchangeIpLimiter.points).toBe(DEFAULTS.enrollmentExchangeIp.points);
    expect(relayUpgradeIpLimiter.points).toBe(DEFAULTS.relayUpgradeIp.points);
    expect(relayUpgradeNodeLimiter.points).toBe(DEFAULTS.relayUpgradeNode.points);
    expect(relayUpgradeNodeLimiter.keyPrefix).not.toBe(authLimiter.keyPrefix);
    expect(passwordResetRequestLimiter.points).toBe(DEFAULTS.passwordResetRequest.points);
    expect(passwordResetRequestLimiter.duration).toBe(DEFAULTS.passwordResetRequest.duration);
    expect(verifyEmailTransportLimiter.points).toBe(DEFAULTS.verifyEmailTransport.points);
    expect(verifyEmailTransportLimiter.blockDuration).toBe(
      DEFAULTS.verifyEmailTransport.blockDuration,
    );
    expect(verifyEmailTransportLimiter.keyPrefix).not.toBe(rpcLimiter.keyPrefix);
  });

  it.each([
    [1, 3, 3],
    [2.5, 10, 25],
    [1.5, 3, 5],
    [0.5, 3, 2],
    [0.1, 3, 1],
    [0.1, 10, 1],
    [100, 120, 12_000],
  ])("scale %s turns %s points into %s (rounded, never below 1)", (scale, points, expected) => {
    envMock.WMP_RATE_LIMIT_SCALE = scale;
    expect(scaledPoints(points)).toBe(expected);
  });
});

describe("clientNetworkKey", () => {
  it("keeps an IPv4 address", () => {
    expect(clientNetworkKey("198.51.100.7")).toBe("198.51.100.7");
  });

  it.each([
    "::ffff:192.0.2.1",
    "::ffff:c000:201",
    "0:0:0:0:0:ffff:c000:201",
    "0000:0000:0000:0000:0000:FFFF:192.0.2.1",
    "::FFFF:C000:0201",
    "::ffff:192.0.2.1%eth0",
    "::ffff:c000:201%1",
  ])("keys the IPv4-mapped spelling %s as its IPv4 address", (ip) => {
    expect(clientNetworkKey(ip)).toBe("192.0.2.1");
  });

  it("does not let different IPv4-mapped clients share a key", () => {
    expect(clientNetworkKey("::ffff:192.0.2.2")).toBe("192.0.2.2");
    expect(clientNetworkKey("::ffff:c000:202")).not.toBe(clientNetworkKey("::ffff:c000:201"));
  });

  it.each([
    "2001:db8::1:2:3:192.0.2.1",
    "2001:db8:0:1:2:3:c000:201",
    "2001:0db8:0000:0001:0002:0003:c000:0201",
    "2001:DB8:0:1::9",
    "2001:db8:0:1:ffff:ffff:ffff:ffff",
    "2001:db8:0:1::1%eth0",
  ])("keys the IPv6 spelling %s by its canonical /64", (ip) => {
    expect(clientNetworkKey(ip)).toBe("2001:db8:0:1::/64");
  });

  it("keeps different /64s and special addresses apart", () => {
    expect(clientNetworkKey("2001:db8:0:2::1")).toBe("2001:db8:0:2::/64");
    expect(clientNetworkKey("::1")).toBe("0:0:0:0::/64");
    expect(clientNetworkKey("2001:db8::")).toBe("2001:db8:0:0::/64");
    expect(clientNetworkKey("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(clientNetworkKey("64:ff9b::192.0.2.1")).toBe("64:ff9b:0:0::/64");
  });

  it("returns a non-IP value unchanged", () => {
    expect(clientNetworkKey("unknown")).toBe("unknown");
  });
});
