import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./relay/cli-commands.js", () => ({
  startCliCommand: vi.fn(),
  waitCliCommand: vi.fn(),
  snapshotCliCommand: vi.fn(),
  cancelCommandsForToken: vi.fn(),
  startSupervisedCommand: vi.fn(),
  snapshotSupervisedCommand: vi.fn(),
  listPendingSupervised: vi.fn(() => []),
  submitSupervisedOutput: vi.fn(),
}));
vi.mock("./relay/cli-file-ops.js", () => ({
  runFileOp: vi.fn(),
  cancelFileOpsForToken: vi.fn(),
  sweepExpiredFileOps: vi.fn(),
  auditRefusedFileInput: vi.fn(),
}));

/**
 * PRODUCTION-REGISTRATION ORDERING CONTRACT TESTS (ledger L24, Part E pass 3;
 * env contract narrowed + configuration-consistency regression, pass 4 / L25).
 *
 * These tests mount the REAL output of `createApp()` from ./app.ts — the same
 * factory index.ts calls at boot — with only the process dependencies mocked
 * (env, Prisma via mockDeep, the shared auth instance, conninfo). NO
 * hand-built middleware chains: if the alias registration inside app.ts moves
 * below the CORS / global body-limit blocks, or the MCP OAuth flag-on block
 * drifts from the general limiter, THESE TESTS FAIL (mutation-verified).
 *
 * ENV SEAM (L25): createApp deliberately has NO env option — it reads the
 * shared `@ws-model-proxy/env/server` module env, the SAME source every
 * mounted consumer reads (the authorize guard and alias gates at
 * request/construction time; the rate-limit buckets at import time). Tests
 * control configuration the established suite way: vi.mock the env module
 * with a hoisted MUTABLE object and set `WMP_MCP_ENABLED` before each
 * createApp call (the mcp-authorize-scope-guard.test.ts / client-ip.test.ts
 * pattern). Bucket sizes come from the built-in table in rate-limit.ts
 * (mocked below) and are captured at import, never mutated mid-run.
 *
 * The pure unit tests for the matcher/redaction helpers and the forwarder
 * live in mcp-discovery.test.ts / mcp-oauth-rate-limit.test.ts /
 * request-log-redaction.test.ts and stay as-is.
 */

// Mutable env mock — the SINGLE shared env source for the factory AND every
// mounted consumer (L25 narrowed contract; see the file header). Only the
// flag is mutated per build; bucket values stay at their hoisted values.
const envMock = vi.hoisted(() => ({
  NODE_ENV: "test",
  WMP_MCP_ENABLED: true,
  BETTER_AUTH_URL: "https://proxy.example.com",
  BETTER_AUTH_SECRET: "contract-test-secret-at-least-thirty-two-characters",
  // CORS_ORIGIN is SET so the cors() middleware is mounted: the OPTIONS probe
  // is only meaningful if a misplaced alias would let CORS answer 204.
  CORS_ORIGIN: "https://app.example.com",
  WMP_RATE_LIMIT_SCALE: 1,
  TRUST_PROXY_HOPS: 0,
  MEDIA_MAX_UPLOAD_BYTES: 5 * 1024 * 1024,
  MODEL_API_TRANSCRIPTION_MAX_MULTIPART_BYTES: 1024 * 1024,
  WMP_PUBLIC_PROVIDER_EGRESS_ENABLED: false,
  SSR_CACHE_TTL_SECONDS: 0,
}));
vi.mock("@ws-model-proxy/env/server", () => ({ env: envMock }));

// Bucket sizes that let the contract tests tell the limiters apart by their
// X-RateLimit-Limit header: a generous general auth bucket (500) and RPC
// bucket (1000), and small MCP/registration buckets (2) that a few requests
// exhaust. The MCP limiter modules read the DEFAULTS table at import; the
// limiters built inside rate-limit.ts itself are replaced as exports.
vi.mock("./rate-limit.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./rate-limit.js")>();
  const { RateLimiterMemory } = await import("rate-limiter-flexible");
  return {
    ...actual,
    DEFAULTS: {
      ...actual.DEFAULTS,
      mcp: { points: 2, duration: 60 },
      mcpConsent: { points: 2, duration: 60 },
    },
    authLimiter: new RateLimiterMemory({ keyPrefix: "rl:auth", points: 500, duration: 60 }),
    rpcLimiter: new RateLimiterMemory({ keyPrefix: "rl:rpc", points: 1000, duration: 60 }),
    mcpClientRegistrationLimiter: new RateLimiterMemory({
      keyPrefix: "rl:mcp-registration",
      points: 2,
      duration: 60,
    }),
  };
});

// Mock @ws-model-proxy/db so importing the full appRouter graph never
// touches Postgres (same pattern as packages/api/src/routers/index.test.ts).
vi.mock("@ws-model-proxy/db", async () => {
  const { mockDeep } = await import("vitest-mock-extended");
  return { default: mockDeep() };
});

// @ws-model-proxy/auth builds the Better-Auth instance at import time — stub
// it; the contract tests inject a REAL memory-adapter instance into createApp.
vi.mock("@ws-model-proxy/auth", () => ({
  auth: { api: { getSession: vi.fn().mockResolvedValue(null) } },
}));

// @ws-model-proxy/mailer would open SMTP — stub the surface the graph uses.
// Mocked by SOURCE PATH: the specifier is not a direct dependency of
// apps/server (pnpm strict node_modules), so a specifier-keyed mock never
// matches the id that packages/api resolves.
vi.mock("../../../packages/mailer/src/index", () => ({
  sendEmail: vi.fn(),
  renderInviteUser: vi.fn(() => ({ subject: "", html: "" })),
  verifyTransport: vi.fn(async () => false),
}));

const mockGetConnInfo = vi.hoisted(() => vi.fn(() => ({ remote: { address: "10.0.0.1" } })));
vi.mock("@hono/node-server/conninfo", () => ({ getConnInfo: mockGetConnInfo }));

import prismaDefault from "@ws-model-proxy/db";
import type { DeepMockProxy } from "vitest-mock-extended";
import { resolveMcpPlugins } from "../../../packages/auth/src/mcp-plugins";
import { createApp } from "./app";
import { MCP_WELL_KNOWN_PATHS } from "./mcp-discovery";
import { MCP_OAUTH_RATE_LIMITED_ROUTES } from "./mcp-oauth-route-match";
import { mcpClientRegistrationLimiter } from "./rate-limit";
import { getUserDeletionSweepHealth, startUserDeletionSweep } from "./user-deletion-sweep";

const prismaMock = prismaDefault as unknown as DeepMockProxy<typeof prismaDefault>;

const BASE = "https://proxy.example.com";
const ISSUER = `${BASE}/api/auth`;
const CANONICAL = `${BASE}/mcp`;
/**
 * Direct Host header for GET requests through the alias forwarders —
 * hand-built undici Requests carry none, and the canonical-authority
 * boundary (Part F pass 2) requires one, as real wire requests always do.
 */
const HOST = { host: "proxy.example.com" } as const;
const OVERSIZED_BODY = "x".repeat(11 * 1024 * 1024); // > the global 10 MB cap
const CORS_HEADERS = {
  origin: "https://app.example.com",
  "access-control-request-method": "GET",
};

/** Real installed handler + memory adapter (parity-test pattern). */
const memoryAuth = betterAuth({
  baseURL: BASE,
  secret: "contract-test-secret-at-least-thirty-two-characters",
  database: memoryAdapter({
    oauthAccessToken: [],
    oauthRefreshToken: [],
    oauthConsent: [],
    oauthClientAssertion: [],
    jwks: [],
    oauthResource: [],
    oauthClientResource: [],
    user: [],
    session: [],
    account: [],
    verification: [],
    oauthClient: [],
  }),
  emailAndPassword: { enabled: true },
  logger: { disabled: true },
  plugins: resolveMcpPlugins({ enabled: true, baseUrl: BASE }),
});

/** The REAL production app with the MCP flag toggled per build. */
async function buildApp(mcpEnabled: boolean) {
  // Flip the SHARED env module mock BEFORE construction so the factory's
  // alias gates, the flag-on MCP OAuth block, the general-limiter exemption,
  // AND the request-time authorize guard all read the same value (L25).
  envMock.WMP_MCP_ENABLED = mcpEnabled;
  const { app } = await createApp({ auth: memoryAuth });
  return app;
}

let logSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  // Silence the production request-log wrapper (and capture for redaction
  // assertions where needed).
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  mockGetConnInfo.mockReturnValue({ remote: { address: "10.0.0.1" } });
});

afterEach(() => {
  logSpy.mockRestore();
  mcpClientRegistrationLimiter.delete("mcp:oauth:registration:global");
});

const ROOT_ALIASES = MCP_WELL_KNOWN_PATHS.filter((p) => !p.startsWith("/api/auth"));

describe("createApp registration contract — discovery gates own every method (L24)", () => {
  it("flag ON: OPTIONS on every alias → 405 Allow: GET, HEAD (CORS never answers 204)", async () => {
    const app = await buildApp(true);
    for (const alias of MCP_WELL_KNOWN_PATHS) {
      const res = await app.request(`${BASE}${alias}`, {
        method: "OPTIONS",
        headers: CORS_HEADERS,
      });
      expect(res.status, alias).toBe(405);
      expect(res.headers.get("allow"), alias).toBe("GET, HEAD");
    }
  });

  it("flag OFF: OPTIONS on every alias → 404 (CORS never answers 204)", async () => {
    const app = await buildApp(false);
    for (const alias of MCP_WELL_KNOWN_PATHS) {
      const res = await app.request(`${BASE}${alias}`, {
        method: "OPTIONS",
        headers: CORS_HEADERS,
      });
      expect(res.status, alias).toBe(404);
    }
  });

  it("flag ON: oversized POST on every alias → 405 Allow (body limiter never answers 413)", async () => {
    const app = await buildApp(true);
    for (const alias of MCP_WELL_KNOWN_PATHS) {
      const res = await app.request(`${BASE}${alias}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: OVERSIZED_BODY,
      });
      expect(res.status, alias).toBe(405);
      expect(res.headers.get("allow"), alias).toBe("GET, HEAD");
    }
  });

  it("flag OFF: oversized POST on every alias → 404 (body limiter never answers 413)", async () => {
    const app = await buildApp(false);
    for (const alias of MCP_WELL_KNOWN_PATHS) {
      const res = await app.request(`${BASE}${alias}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: OVERSIZED_BODY,
      });
      expect(res.status, alias).toBe(404);
    }
  });

  it("controls: CORS preflight (204) and the global 10 MB body limiter (413) still answer OFF the alias paths", async () => {
    const app = await buildApp(true);
    const preflight = await app.request(`${BASE}/some/other/path`, {
      method: "OPTIONS",
      headers: CORS_HEADERS,
    });
    expect(preflight.status).toBe(204);
    const oversize = await app.request(`${BASE}/some/other/path`, {
      method: "POST",
      body: OVERSIZED_BODY,
    });
    expect(oversize.status).toBe(413);
  });

  it("GET metadata parity with the installed handler still intact (all four aliases)", async () => {
    const app = await buildApp(true);
    for (const alias of [
      "/.well-known/oauth-authorization-server/api/auth",
      "/api/auth/.well-known/oauth-authorization-server",
    ] as const) {
      const res = await app.request(`${BASE}${alias}`, { headers: HOST });
      expect(res.status, alias).toBe(200);
      const doc = (await res.json()) as Record<string, unknown>;
      expect(doc.issuer, alias).toBe(ISSUER);
      expect(doc.token_endpoint, alias).toBe(`${ISSUER}/oauth2/token`);
      expect(doc.registration_endpoint, alias).toBe(`${ISSUER}/oauth2/register`);
    }
    for (const alias of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ] as const) {
      const res = await app.request(`${BASE}${alias}`, { headers: HOST });
      expect(res.status, alias).toBe(200);
      const doc = (await res.json()) as Record<string, unknown>;
      expect(doc.resource, alias).toBe(CANONICAL);
      expect(doc.authorization_servers, alias).toEqual([ISSUER]);
    }
  });
});

describe("createApp registration contract — live transcription upgrade (/v1/realtime)", () => {
  it("is answered by the realtime upgrade middleware, ahead of the /v1 model routes", async () => {
    const app = await buildApp(false);
    const plain = await app.request(`${BASE}/v1/realtime?intent=transcription`, { headers: HOST });
    expect(plain.status).toBe(426);
    expect(await plain.json()).toMatchObject({ error: { code: "upgrade_required" } });
    const unauthenticated = await app.request(`${BASE}/v1/realtime?intent=transcription`, {
      headers: { ...HOST, Upgrade: "websocket" },
    });
    expect(unauthenticated.status).toBe(401);
    expect(await unauthenticated.json()).toMatchObject({ error: { code: "invalid_api_key" } });
    const keyInUrl = await app.request(
      `${BASE}/v1/realtime?intent=transcription&api_key=wsmp_model_x`,
      { headers: { ...HOST, Upgrade: "websocket" } },
    );
    expect(keyInUrl.status).toBe(400);
  });
});

describe("createApp registration contract — MCP OAuth limiter selection (L24)", () => {
  it("flag ON: `%61uth`-encoded spellings of ALL NINE pairs keep the GENERAL limiter (never the MCP buckets)", async () => {
    const app = await buildApp(true);
    for (const [method, path] of MCP_OAUTH_RATE_LIMITED_ROUTES) {
      const encoded = path.replace("/api/auth/", "/api/%61uth/");
      // Three hits: the MCP buckets hold 2 points, so a third unconstrained
      // request proves no MCP consumption; every request must carry the
      // GENERAL authLimiter headers (limit 500 in the env mock).
      for (let i = 0; i < 3; i++) {
        const res = await app.request(`${BASE}${encoded}`, {
          method,
          headers:
            method === "GET" ? undefined : { "content-type": "application/x-www-form-urlencoded" },
          body: method === "GET" ? undefined : "a=1",
        });
        expect(res.status, `${method} ${encoded} #${i}`).not.toBe(429);
        expect(res.headers.get("x-ratelimit-limit"), `${method} ${encoded}`).toBe("500");
      }
    }
  });

  it("control: the UNENCODED GET /api/auth/jwks pair is exempt from the general limiter and served by the MCP bucket (limit 2)", async () => {
    const app = await buildApp(true);
    const res = await app.request(`${BASE}/api/auth/jwks`);
    expect(res.status).toBe(200);
    expect(res.headers.get("x-ratelimit-limit")).toBe("2");
  });

  it("DCR has a whole-service budget, so rotating client IPs cannot multiply persistent registrations", async () => {
    const app = await buildApp(true);
    const register = (suffix: number, ip: string) =>
      app.request(`${BASE}/api/auth/oauth2/register`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-forwarded-for": ip,
        },
        body: JSON.stringify({
          client_name: `dcr-${suffix}`,
          redirect_uris: [`https://client-${suffix}.example.com/callback`],
        }),
      });

    expect((await register(1, "198.51.100.1")).status).toBe(201);
    expect((await register(2, "198.51.100.2")).status).toBe(201);
    const blocked = await register(3, "198.51.100.3");
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("x-ratelimit-limit")).toBe("2");
  });
});

describe("createApp registration contract — root-alias request-log redaction (L24)", () => {
  it.each([
    ["flag ON (metadata served)", true, 200],
    ["flag OFF (reserved 404)", false, 404],
  ])("%s: query with OAuth values never reaches a log line", async (_label, flag, status) => {
    const rootAlias = ROOT_ALIASES[0];
    if (!rootAlias) throw new Error("root alias missing from MCP_WELL_KNOWN_PATHS");
    const app = await buildApp(flag);
    const QUERY = `?state=st-SECRET-state&code_challenge=cc-SECRET-challenge&code=SECRET-code`;
    const res = await app.request(`${BASE}${rootAlias}${QUERY}`, { headers: HOST });
    expect(res.status).toBe(status);
    const lines: string[] = logSpy.mock.calls.flat().map(String);
    expect(lines.some((l) => l.includes(rootAlias))).toBe(true);
    for (const line of lines) {
      expect(line).not.toContain("?");
      expect(line).not.toContain("state=");
      expect(line).not.toContain("code_challenge");
      expect(line).not.toContain("SECRET");
    }
  });

  it.each([
    ["flag ON", true, "/es-MX/mcp-login"],
    ["flag OFF (gate 404 — the log wrapper still runs first)", false, "/es-MX/mcp-login"],
    ["flag ON", true, "/es-MX/mcp-consent"],
    ["flag OFF (gate 404 — the log wrapper still runs first)", false, "/es-MX/mcp-consent"],
  ])(
    "MCP login/consent PAGES: non-default-locale signed query never reaches a log line (%s %s)",
    async (_label, flag, page) => {
      // Part H pass 2 (R83/R84 F2): /es-MX/mcp-login and /es-MX/mcp-consent
      // carry the SIGNED OAuth query; the request-log wrapper runs BEFORE
      // the availability gate, so the query is stripped in BOTH flag states.
      const app = await buildApp(flag);
      const QUERY = `?client_id=c-1&state=st-SECRET-state&code_challenge=cc-SECRET-challenge&sig=SECRET-sig&ba_param=client_id&ba_param=scope`;
      const res = await app.request(`${BASE}${page}${QUERY}`, { headers: HOST });
      // flag-on reaches the SSR handler (any status is fine for the log
      // assertion); flag-off is the gate's 404.
      if (!flag) expect(res.status).toBe(404);
      const lines: string[] = logSpy.mock.calls.flat().map(String);
      expect(lines.some((l) => l.includes(page))).toBe(true);
      for (const line of lines) {
        expect(line).not.toContain("?");
        expect(line).not.toContain("state=");
        expect(line).not.toContain("code_challenge");
        expect(line).not.toContain("sig=");
        expect(line).not.toContain("SECRET");
      }
    },
  );
  it("the FOURTH alias (under /api/auth) logs the TRUNCATED auth path — never the query", async () => {
    const app = await buildApp(true);
    const fourth = "/api/auth/.well-known/oauth-authorization-server";
    const res = await app.request(`${BASE}${fourth}?state=st-SECRET-state`, { headers: HOST });
    expect(res.status).toBe(200);
    const lines: string[] = logSpy.mock.calls.flat().map(String);
    expect(lines.some((l) => l.includes("/api/auth/.well-known"))).toBe(true);
    for (const line of lines) {
      expect(line).not.toContain("?");
      expect(line).not.toContain("state=");
      expect(line).not.toContain("SECRET");
    }
  });
});

describe("createApp configuration consistency — ONE shared env source for every consumer (L25)", () => {
  // R49/R50 convergent finding: per-construction env overrides could never
  // reach the import-time consumers (limiter buckets) or the request-time
  // readers (authorize guard), so a factory override could contradict the
  // module env (probe: override MCP off + module flag on → guard still 400;
  // overridden MCP bucket sizes silently ignored). The contract is NARROWED:
  // createApp reads the shared env module, and these regressions prove the
  // factory, the authorize guard, BOTH MCP OAuth buckets, and the alias
  // gates all consult the SAME mocked env object in a given mounted app —
  // any future seam reintroduction (one consumer reading a different env
  // than another) makes these assertions disagree and FAIL.

  it("flag ON: guard active, alias gates on, and BOTH MCP buckets match the mocked MCP bucket sizes in one mounted app", async () => {
    const app = await buildApp(true);

    // Alias gates: flag-on GET forwards to the installed handler (served).
    const metadata = await app.request(`${BASE}/.well-known/oauth-protected-resource`, {
      headers: HOST,
    });
    expect(metadata.status).toBe(200);

    // Authorize guard + MCP protocol bucket in ONE request: the guard's
    // local invalid_scope 400 (flag read at request time from the shared
    // mock) AND the protocol bucket's mocked DEFAULTS.mcp.points (2,
    // captured at import from the SAME mock).
    const authorize = await app.request(`${BASE}/api/auth/oauth2/authorize`);
    expect(authorize.status).toBe(400);
    expect(await authorize.json()).toMatchObject({ error: "invalid_scope" });
    expect(authorize.headers.get("x-ratelimit-limit")).toBe("2");

    // MCP consent/continue bucket: mocked DEFAULTS.mcpConsent.points (2).
    const consent = await app.request(`${BASE}/api/auth/oauth2/consent`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "a=1",
    });
    expect(consent.headers.get("x-ratelimit-limit")).toBe("2");
  });

  it("flag OFF: guard inactive, alias gates off, and BOTH paths answer from the GENERAL bucket in one mounted app", async () => {
    const app = await buildApp(false);

    // Alias gates: flag-off reserved 404 for every method (OPTIONS probe —
    // the shape CORS would answer 204 on if the gate disagreed).
    const metadata = await app.request(`${BASE}/.well-known/oauth-protected-resource`, {
      method: "OPTIONS",
      headers: CORS_HEADERS,
    });
    expect(metadata.status).toBe(404);

    // MCP OAuth flag-off 404 gate (Phase 9 / invariant 13): authorization
    // stays flag-gated even though this parity instance carries the FULL
    // plugin set (the pre-Phase-9 behavior was the provider's own 302
    // redirected error). The gate owns the path BEFORE the general limiter,
    // so the 404 carries NO x-ratelimit-limit header (contrast the near-miss
    // rows in the flag-off OAuth gate describe below, which keep the general
    // limiter's 500).
    const authorize = await app.request(`${BASE}/api/auth/oauth2/authorize`);
    expect(authorize.status).toBe(404);
    expect(authorize.headers.get("location")).toBeNull();
    expect(authorize.headers.get("x-ratelimit-limit")).toBeNull();

    // JWKS + consent are gated the same way (MCP buckets NOT consulted
    // flag-off; the gate answers before the general limiter too).
    const jwks = await app.request(`${BASE}/api/auth/jwks`);
    expect(jwks.status).toBe(404);
    expect(jwks.headers.get("x-ratelimit-limit")).toBeNull();
    const consent = await app.request(`${BASE}/api/auth/oauth2/consent`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "a=1",
    });
    expect(consent.status).toBe(404);
    expect(consent.headers.get("x-ratelimit-limit")).toBeNull();
  });
});

describe("createApp registration contract — MCP OAuth flag-off 404 gate (Phase 9, invariant 13)", () => {
  // The full registered OAuth family of the installed provider (verified
  // against @better-auth/oauth-provider@1.7.3 + @better-auth/mcp@1.7.3 dists)
  // plus the jwt() JWKS endpoint. The gate matches the raw /api/auth/oauth2/
  // PREFIX + exact JWKS path, so every present and future provider endpoint
  // is covered while the flag is off.
  const OAUTH_FAMILY_PATHS = [
    "/api/auth/oauth2/authorize",
    "/api/auth/oauth2/token",
    "/api/auth/oauth2/consent",
    "/api/auth/oauth2/continue",
    "/api/auth/oauth2/revoke",
    "/api/auth/oauth2/introspect",
    "/api/auth/oauth2/public-client",
    "/api/auth/oauth2/public-client-prelogin",
    "/api/auth/oauth2/delete-consent",
    "/api/auth/oauth2/register",
    "/api/auth/oauth2/userinfo",
    "/api/auth/oauth2/create-client",
    "/api/auth/oauth2/get-client",
    "/api/auth/oauth2/get-clients",
    "/api/auth/oauth2/update-client",
    "/api/auth/oauth2/delete-client",
    "/api/auth/oauth2/client/rotate-secret",
    "/api/auth/oauth2/get-consent",
    "/api/auth/oauth2/get-consents",
    "/api/auth/oauth2/update-consent",
    "/api/auth/oauth2/end-session",
    "/api/auth/oauth2/end-session/confirm",
    "/api/auth/jwks",
  ] as const;

  it("flag OFF: EVERY registered MCP OAuth family path returns a REAL 404 for every method, before the general limiter", async () => {
    const app = await buildApp(false);
    for (const path of OAUTH_FAMILY_PATHS) {
      for (const method of ["GET", "POST", "PUT", "DELETE", "PATCH", "OPTIONS", "HEAD"] as const) {
        const res = await app.request(`${BASE}${path}`, {
          method,
          ...(method === "POST" || method === "PUT" || method === "PATCH"
            ? {
                headers: { "content-type": "application/x-www-form-urlencoded" },
                body: "a=1",
              }
            : {}),
        });
        expect(res.status, `${method} ${path}`).toBe(404);
        // The gate owns the path BEFORE the general auth limiter: a gated 404
        // never consumes or exposes limiter budget.
        expect(res.headers.get("x-ratelimit-limit"), `${method} ${path}`).toBeNull();
        expect(res.headers.get("location"), `${method} ${path}`).toBeNull();
      }
    }
  });

  it("flag OFF: oversized POSTs on family paths get the gate's 404 (the global 10 MB body limiter never answers 413)", async () => {
    const app = await buildApp(false);
    for (const path of ["/api/auth/oauth2/authorize", "/api/auth/oauth2/token", "/api/auth/jwks"]) {
      const res = await app.request(`${BASE}${path}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: OVERSIZED_BODY,
      });
      expect(res.status, path).toBe(404);
    }
  });

  it("flag OFF: near-miss raw spellings keep stock behavior (general limiter header present; downstream better-call 404, never the gate)", async () => {
    const app = await buildApp(false);
    for (const path of [
      "/api/%61uth/oauth2/token",
      "/api/auth/oauth2%2Ftoken",
      "/api/auth/oauth2x/token",
    ]) {
      const res = await app.request(`${BASE}${path}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "a=1",
      });
      // L18: the gate compares RAW pathnames only — encoded spellings and
      // prefix near-misses fall through to the general limiter (header 500 =
      // mocked authLimiter points) and the provider's own routing.
      expect(res.headers.get("x-ratelimit-limit"), path).toBe("500");
    }
  });

  it("flag ON: the gate is a pure pass-through — CORS preflight on authorize answers 204, jwks serves 200 from the MCP bucket", async () => {
    // Bucket hygiene: the MCP protocol limiter is a module singleton — give
    // this test a unique connection IP so earlier jwks consumption in the
    // file cannot 429 the control.
    mockGetConnInfo.mockReturnValue({ remote: { address: "203.0.113.99" } });
    const app = await buildApp(true);
    const preflight = await app.request(`${BASE}/api/auth/oauth2/authorize`, {
      method: "OPTIONS",
      headers: CORS_HEADERS,
    });
    // Flag-on the gate never answers; CORS handles the preflight (contrast
    // the flag-off 404 on the identical request above).
    expect(preflight.status).toBe(204);
    const jwks = await app.request(`${BASE}/api/auth/jwks`);
    expect(jwks.status).toBe(200);
    expect(jwks.headers.get("x-ratelimit-limit")).toBe("2");
  });
});

describe("createApp readiness probe — GET /ready through the real route (#79 item 3)", () => {
  /**
   * Runs the REAL sweep loop with an injected tick that always fails, until
   * its health turns "failing" (the escalation threshold), so the route reads
   * the same singleton the production loop publishes.
   */
  async function startFailingSweep() {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const stop = startUserDeletionSweep({
      prisma: prismaMock,
      intervalMs: 5,
      sweep: async () => {
        throw new Error("connect timeout");
      },
    });
    await vi.waitFor(() => expect(getUserDeletionSweepHealth()).toBe("failing"));
    return async () => {
      await stop();
      errors.mockRestore();
    };
  }

  afterEach(() => {
    prismaMock.$queryRaw.mockReset();
  });

  it("Postgres up, no sweep loop: 200, not degraded, sweep not_running", async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ "?column?": 1 }]);
    const app = await buildApp(true);
    const res = await app.request(`${BASE}/ready`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      degraded: false,
      commit: null,
      checks: { postgres: true, userDeletionSweep: "not_running" },
    });
  });

  it("reports the build's commit only when BUILD_VERSION is a full 40-hex SHA", async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ "?column?": 1 }]);
    const sha = "0123456789abcdef0123456789abcdef01234567";
    try {
      for (const [buildVersion, commit] of [
        [sha, sha],
        ["wt-fa1c7aad-84e64fde104f", null],
        ["v1.0.0", null],
        [sha.toUpperCase(), null],
        [`${sha}0`, null],
      ] as const) {
        Object.assign(envMock, { BUILD_VERSION: buildVersion });
        const app = await buildApp(true);
        const res = await app.request(`${BASE}/ready`);
        expect(res.status).toBe(200);
        expect(((await res.json()) as { commit: unknown }).commit).toBe(commit);
      }
    } finally {
      Reflect.deleteProperty(envMock, "BUILD_VERSION");
    }
  });

  it("Postgres up, sweep failing: still 200, but degraded with the coarse sweep state", async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ "?column?": 1 }]);
    const app = await buildApp(true);
    const stop = await startFailingSweep();
    try {
      const res = await app.request(`${BASE}/ready`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        ok: true,
        degraded: true,
        commit: null,
        checks: { postgres: true, userDeletionSweep: "failing" },
      });
    } finally {
      await stop();
    }
    // Stopping the loop withdraws its health.
    const after = await app.request(`${BASE}/ready`);
    expect(((await after.json()) as { checks: unknown }).checks).toEqual({
      postgres: true,
      userDeletionSweep: "not_running",
    });
  });

  it("Postgres down: 503 whatever the sweep reports, and the body stays coarse", async () => {
    prismaMock.$queryRaw.mockRejectedValue(
      new Error("ECONNREFUSED 10.0.0.5:5432 password=hunter2"),
    );
    const app = await buildApp(true);
    const stop = await startFailingSweep();
    try {
      const res = await app.request(`${BASE}/ready`);
      expect(res.status).toBe(503);
      const text = await res.text();
      expect(JSON.parse(text)).toEqual({
        ok: false,
        degraded: false,
        commit: null,
        checks: { postgres: false, userDeletionSweep: "failing" },
      });
      // No error detail from the failed check reaches the unauthenticated body.
      expect(text).not.toContain("ECONNREFUSED");
    } finally {
      await stop();
    }
  });
});

describe("createApp registration contract — human procedures need the CSRF header", () => {
  // A person's approval (minting an enrollment code is the approval of a new node).
  const humanPath = "nodes/enrollmentCodes/create";
  const humanBody = JSON.stringify({ json: {} });
  // A same-origin deployment: no CORS_ORIGIN, so only the human procedures check the
  // CSRF header (read by createApp at construction).
  let savedCorsOrigin: string | undefined;
  beforeEach(() => {
    savedCorsOrigin = envMock.CORS_ORIGIN;
    Reflect.deleteProperty(envMock, "CORS_ORIGIN");
  });
  afterEach(() => {
    if (savedCorsOrigin !== undefined) envMock.CORS_ORIGIN = savedCorsOrigin;
  });

  it("refuses a headerless human call (a no-preflight cross-origin POST) before any auth or write", async () => {
    const app = await buildApp(false);
    for (const contentType of [undefined, "application/json", "text/plain"]) {
      // A browser on a sibling origin: refused by the same-origin guard.
      const crossSite = await app.request(`${BASE}/rpc/${humanPath}`, {
        method: "POST",
        headers: {
          ...HOST,
          origin: "https://evil.example.com",
          ...(contentType ? { "content-type": contentType } : {}),
        },
        body: new TextEncoder().encode(humanBody),
      });
      expect(crossSite.status, String(contentType)).toBe(403);
      expect(await crossSite.json()).toEqual({ error: "Cross-site request blocked." });
      // No browser provenance at all: still refused by the CSRF header check.
      const headerless = await app.request(`${BASE}/rpc/${humanPath}`, {
        method: "POST",
        headers: { ...HOST, ...(contentType ? { "content-type": contentType } : {}) },
        body: new TextEncoder().encode(humanBody),
      });
      expect(headerless.status, String(contentType)).toBe(403);
      expect(await headerless.json()).toMatchObject({ json: { code: "CSRF_TOKEN_MISMATCH" } });
    }
  });

  it("refuses any cross-site browser mutation on /rpc and /api-reference, whatever the procedure or encoding", async () => {
    const app = await buildApp(false);
    for (const [path, headers] of [
      // A procedure that does not need the header, through a same-site sibling (Lax cookie sent).
      ["/rpc/pools/update", { origin: "https://sibling.proxy.example.com" }],
      ["/rpc/access/shares/create", { "sec-fetch-site": "same-site" }],
      ["/api-reference/access/shares/create", { "sec-fetch-site": "cross-site" }],
    ] as const) {
      const res = await app.request(`${BASE}${path}`, {
        method: "POST",
        headers: { ...HOST, ...headers, "content-type": "application/x-www-form-urlencoded" },
        body: "id=attacker-offer",
      });
      expect(res.status, path).toBe(403);
      expect(await res.json()).toEqual({ error: "Cross-site request blocked." });
    }
    // The app's own origin passes the guard and reaches the session check.
    const sameOrigin = await app.request(`${BASE}/rpc/${humanPath}`, {
      method: "POST",
      headers: {
        ...HOST,
        origin: BASE,
        "content-type": "application/json",
        "x-csrf-token": "orpc",
      },
      body: humanBody,
    });
    expect(sameOrigin.status).toBe(401);
  });

  it.each([
    "nodes/enrollmentCodes/create",
    "nodes/lowerTrust",
    "nodes/setHold",
    "nodes/setTemporary",
    "nodes/terminals/openTicket",
    "access/shares/create",
    "access/agentTokens/create",
    "nodes/queued/run",
  ])("refuses a headerless %s before any auth or write", async (path) => {
    const app = await buildApp(false);
    // Headerless (no Origin, no Sec-Fetch-Site): the per-procedure CSRF check refuses it.
    const res = await app.request(`${BASE}/rpc/${path}`, {
      method: "POST",
      headers: { ...HOST, "content-type": "text/plain" },
      body: JSON.stringify({ json: {} }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ json: { code: "CSRF_TOKEN_MISMATCH" } });
  });

  it("refuses it inside a batch too, even when the inner request names the header", async () => {
    const app = await buildApp(false);
    const res = await app.request(`${BASE}/rpc/__batch__`, {
      method: "POST",
      headers: { ...HOST, "content-type": "application/json", "x-orpc-batch": "buffered" },
      body: JSON.stringify([
        {
          url: `${BASE}/rpc/${humanPath}`,
          headers: { "x-csrf-token": "orpc" },
          body: JSON.parse(humanBody),
        },
      ]),
    });
    const text = await res.text();
    expect(text).toContain("CSRF_TOKEN_MISMATCH");
    expect(text).not.toContain("UNAUTHORIZED");
  });

  it("lets a request with the header reach the procedure (the session check answers)", async () => {
    const app = await buildApp(false);
    const res = await app.request(`${BASE}/rpc/${humanPath}`, {
      method: "POST",
      headers: { ...HOST, "content-type": "application/json", "x-csrf-token": "orpc" },
      body: humanBody,
    });
    expect(res.status).toBe(401);
  });

  it("leaves a headerless agent-level call alone on a same-origin deployment", async () => {
    const app = await buildApp(false);
    const res = await app.request(`${BASE}/rpc/nodes/list`, {
      method: "POST",
      headers: { ...HOST, "content-type": "application/json" },
      body: JSON.stringify({ json: {} }),
    });
    // Not refused for CSRF: the procedure's own access check answers (no caller).
    expect(res.status).toBe(401);
  });
});

describe("Better Auth sees only the resolved client IP", () => {
  async function seenForwardedFor(path: string, hops: number, xff: string) {
    const seen: Array<string | null> = [];
    envMock.TRUST_PROXY_HOPS = hops;
    try {
      const { app } = await createApp({
        auth: {
          handler: async (request: Request) => {
            seen.push(request.headers.get("x-forwarded-for"));
            return new Response(null, { status: 204 });
          },
        },
      });
      await app.request(`${BASE}${path}`, {
        headers: { ...HOST, "x-forwarded-for": xff, "x-real-ip": "203.0.113.50" },
      });
    } finally {
      envMock.TRUST_PROXY_HOPS = 0;
    }
    return seen;
  }

  it("rewrites X-Forwarded-For on /api/auth/* to the TRUST_PROXY_HOPS client IP", async () => {
    // Better Auth trusts a single-entry X-Forwarded-For verbatim for its own
    // rate limiter, so a direct client must not reach it with a header it chose.
    expect(await seenForwardedFor("/api/auth/ok", 0, "203.0.113.1")).toEqual(["10.0.0.1"]);
    expect(await seenForwardedFor("/api/auth/ok", 1, "203.0.113.1, 198.51.100.7")).toEqual([
      "198.51.100.7",
    ]);
  });

  it("gives the MCP discovery forwards the resolved client IP too", async () => {
    envMock.WMP_MCP_ENABLED = true;
    const alias = ROOT_ALIASES[0];
    if (!alias) throw new Error("no root discovery alias");
    expect(await seenForwardedFor(alias, 1, "203.0.113.1, 198.51.100.7")).toEqual(["198.51.100.7"]);
  });
});

describe("admin plugin allowlist owns unsupported methods before CORS", () => {
  it.each(["OPTIONS", "GET", "HEAD", "PUT", "PATCH", "DELETE"])(
    "refuses %s on supported and unknown admin paths",
    async (method) => {
      const app = await buildApp(false);
      for (const path of ["impersonate-user", "stop-impersonating", "update-user", "future-path"]) {
        const response = await app.request(`${BASE}/api/auth/admin/${path}`, {
          method,
          headers: { ...HOST, ...CORS_HEADERS },
        });
        expect(response.status, `${method} ${path}`).toBe(403);
        if (method !== "HEAD")
          expect(await response.json()).toMatchObject({ error: "USE_ORPC_USER_MANAGEMENT" });
      }
    },
  );
});
