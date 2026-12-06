import { createHash } from "node:crypto";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { expect, vi } from "vitest";

type Row = Record<string, unknown>;
const state = vi.hoisted(() => ({
  memory: {} as Record<string, Row[]>,
  grants: [] as Row[],
  enabled: true,
  force2fa: false,
}));
vi.mock("@ws-model-proxy/env/server", () => ({
  env: {
    BETTER_AUTH_URL: "https://proxy.example.test",
    BETTER_AUTH_SECRET: "model-login-test-secret-at-least-thirty-two-characters",
    WMP_MCP_ENABLED: true,
  },
}));
vi.mock("@ws-model-proxy/db", () => {
  const matches = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([key, value]) => {
      if (key === "OR" && Array.isArray(value))
        return value.some((condition) => matches(row, condition as Row));
      if (key === "clientId_resourceId" || key === "userId_clientId_referenceId")
        return matches(row, value as Row);
      if (value === null) return row[key] == null;
      if (value && typeof value === "object" && !Array.isArray(value) && !(value instanceof Date)) {
        const op = value as Row;
        const actual = row[key];
        if ("not" in op && (op.not === null ? actual == null : actual === op.not)) return false;
        if (
          "gt" in op &&
          !(actual instanceof Date && op.gt instanceof Date
            ? actual > op.gt
            : typeof actual === "string" && typeof op.gt === "string" && actual > op.gt)
        )
          return false;
        if ("lte" in op && !(actual instanceof Date && op.lte instanceof Date && actual <= op.lte))
          return false;
        if (Array.isArray(op.in) && !op.in.includes(actual)) return false;
        if (key === "oauthAccessTokens" && "every" in op)
          return (state.memory.oauthAccessToken ?? [])
            .filter((child) => child.refreshId === row.id)
            .every((child) => matches(child, op.every as Row));
        if ("not" in op || "gt" in op || "lte" in op || "in" in op) return true;
      }
      return row[key] === value;
    });
  const rows = (model: string) => (model === "apiKey" ? state.grants : (state.memory[model] ?? []));
  const table = (model: string) => ({
    findUnique: vi.fn(async ({ where }: { where: Row }) => {
      const row = rows(model).find((row) => matches(row, where));
      return row && model === "apiKey"
        ? { ...row, User: state.memory.user?.find((user) => user.id === row.userId) }
        : (row ?? null);
    }),
    findFirst: vi.fn(
      async ({ where }: { where: Row }) => rows(model).find((row) => matches(row, where)) ?? null,
    ),
    findMany: vi.fn(async ({ where = {} }: { where?: Row } = {}) =>
      rows(model).filter((row) => matches(row, where)),
    ),
    updateMany: vi.fn(async ({ where, data }: { where: Row; data: Row }) => {
      const selected = rows(model).filter((row) => matches(row, where));
      for (const row of selected) Object.assign(row, data);
      return { count: selected.length };
    }),
    deleteMany: vi.fn(async ({ where }: { where: Row }) => {
      const before = rows(model);
      const remaining = before.filter((row) => !matches(row, where));
      if (model === "apiKey") state.grants = remaining;
      else state.memory[model] = remaining;
      return { count: before.length - remaining.length };
    }),
    createMany: vi.fn(async ({ data }: { data: Row[] }) => {
      for (const value of data)
        rows(model).push({
          id: `${model}-${rows(model).length}`,
          revokedAt: null,
          Nodes: [],
          ...value,
        });
      return { count: data.length };
    }),
    create: vi.fn(async ({ data }: { data: Row }) => {
      if (model === "apiKey" && state.grants.some((row) => row.oauthBinding === data.oauthBinding))
        throw Object.assign(new Error("duplicate binding"), { code: "P2002" });
      const row = {
        id: `${model}-${rows(model).length}`,
        revokedAt: null,
        oauthIssuedAt: null,
        ...data,
      };
      rows(model).push(row);
      return row;
    }),
    upsert: vi.fn(async ({ where, create, update }: { where: Row; create: Row; update: Row }) => {
      const row = rows(model).find((row) => matches(row, where));
      if (row) {
        Object.assign(row, update);
        return row;
      }
      const made = { id: `seed-${rows(model).length}`, ...create };
      rows(model).push(made);
      return made;
    }),
  });
  const db = {
    agentToken: table("agentToken"),
    auditEvent: table("auditEvent"),
    mcpGrantNode: table("mcpGrantNode"),
    mcpGrant: table("mcpGrant"),
    nodeCredential: table("nodeCredential"),
    nodeEnrollmentCode: table("nodeEnrollmentCode"),
    verification: table("verification"),
    apiKey: table("apiKey"),
    user: table("user"),
    session: table("session"),
    deviceCode: table("deviceCode"),
    pool: table("pool"),
    oauthClient: table("oauthClient"),
    oauthClientAssertion: table("oauthClientAssertion"),
    oauthResource: table("oauthResource"),
    oauthClientResource: table("oauthClientResource"),
    oauthRefreshToken: table("oauthRefreshToken"),
    oauthAccessToken: table("oauthAccessToken"),
    oauthConsent: table("oauthConsent"),
    queuedNodeCommand: table("queuedNodeCommand"),
    claimReleaseRequest: table("claimReleaseRequest"),
    appSetting: {
      findUnique: vi.fn(async (args?: { where?: { key?: string } }) => {
        if (args?.where?.key === "force2fa") return { value: String(state.force2fa) };
        return { value: String(state.enabled) };
      }),
    },
    $queryRaw: vi.fn(async () => [{ acquired: true }]),
    $executeRaw: vi.fn(async () => 1),
    $transaction: vi.fn(async <T>(work: (tx: unknown) => Promise<T>) => work(db)),
  };
  return { default: db };
});

import { invalidateForceTwoFactorPolicyCache } from "./force-two-factor-policy";
import { resolveMcpPlugins } from "./mcp-plugins";
import { seedModelClient } from "./model-client";
import { DEVICE_GRANT_TYPE, MODEL_CLIENT_ID, MODEL_SCOPES } from "./model-login-config";

const BASE = "https://proxy.example.test";
const VERIFIER = "v".repeat(64);
const REDIRECT = "http://127.0.0.1:45123/callback";
let serial = 0;
async function fixture() {
  state.memory = Object.fromEntries(
    [
      "user",
      "session",
      "account",
      "verification",
      "oauthClient",
      "oauthClientAssertion",
      "oauthResource",
      "oauthClientResource",
      "oauthAccessToken",
      "oauthRefreshToken",
      "oauthConsent",
      "deviceCode",
      "jwks",
      "mcpGrant",
      "auditEvent",
      "mcpGrantNode",
    ].map((model) => [model, []]),
  );
  state.grants = [];
  state.enabled = true;
  state.force2fa = false;
  invalidateForceTwoFactorPolicyCache();
  const auth = betterAuth({
    baseURL: BASE,
    secret: "model-login-test-secret-at-least-thirty-two-characters",
    database: memoryAdapter(state.memory),
    emailAndPassword: { enabled: true },
    plugins: resolveMcpPlugins({ enabled: true, baseUrl: BASE }),
    logger: { disabled: true },
  });
  await auth.$context;
  await seedModelClient(BASE);
  const signup = await auth.api.signUpEmail({
    body: {
      name: "Model Caller",
      email: `caller-${serial++}@example.test`,
      password: "test-password-123",
    },
    asResponse: true,
  });
  expect(signup.status).toBe(200);
  const cookie = signup.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const form = (path: string, body: Record<string, string>) =>
    auth.handler(
      new Request(`${BASE}/api/auth/${path}`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(body),
      }),
    );
  const authorize = (extra: Record<string, string> = {}) =>
    auth.handler(
      new Request(
        `${BASE}/api/auth/oauth2/authorize?${new URLSearchParams({ response_type: "code", client_id: MODEL_CLIENT_ID, redirect_uri: REDIRECT, scope: MODEL_SCOPES.join(" "), resource: `${BASE}/v1`, code_challenge: createHash("sha256").update(VERIFIER).digest("base64url"), code_challenge_method: "S256", state: "random-state", machine_name: " My Laptop\n ", ...extra })}`,
        { headers: { cookie } },
      ),
    );
  const login = async (extra: Record<string, string> = {}) => {
    const initial = await authorize(extra);
    expect(initial.status).toBe(302);
    const consentUrl = new URL(initial.headers.get("location")!, BASE);
    expect(consentUrl.pathname).toBe("/en-US/mcp-consent");
    const oauth_query = consentUrl.searchParams.toString();
    const consent = await auth.handler(
      new Request(`${BASE}/api/auth/oauth2/consent`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie, origin: BASE },
        body: JSON.stringify({
          accept: true,
          oauth_query,
          modelAccess: { poolIds: null, expiresInDays: 90 },
        }),
      }),
    );
    const result = (await consent.json()) as { url: string };
    expect(consent.status, JSON.stringify(result)).toBe(200);
    const code = new URL(result.url).searchParams.get("code")!;
    const response = await form("oauth2/token", {
      grant_type: "authorization_code",
      client_id: extra.client_id ?? MODEL_CLIENT_ID,
      redirect_uri: REDIRECT,
      code_verifier: VERIFIER,
      code,
      resource: extra.resource ?? `${BASE}/v1`,
    });
    const tokens = (await response.json()) as Record<string, string>;
    expect(response.status, JSON.stringify(tokens)).toBe(200);
    return Object.assign(tokens, { authorizationCode: code });
  };
  const raw = (
    path: string,
    body: string,
    type = "application/x-www-form-urlencoded",
    authorization?: string,
  ) =>
    auth.handler(
      new Request(`${BASE}/api/auth/${path}`, {
        method: "POST",
        headers: { "content-type": type, ...(authorization ? { authorization } : {}) },
        body,
      }),
    );
  return { auth, form, raw, authorize, login, cookie };
}

export {
  BASE,
  DEVICE_GRANT_TYPE,
  fixture,
  MODEL_CLIENT_ID,
  MODEL_SCOPES,
  REDIRECT,
  state,
  VERIFIER,
};
