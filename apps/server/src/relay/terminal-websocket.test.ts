import { once } from "node:events";
import type { WebSocketLike } from "@hono/node-server";
import {
  NODE_NEEDS_UPDATE_MESSAGE,
  NODE_UPDATE_ACCESS_SELECT,
} from "@ws-model-proxy/api/lib/node-update-access";
import type { Session } from "@ws-model-proxy/auth";
import {
  TERMINAL_BROWSER_JSON_BUDGET,
  TERMINAL_BROWSER_JSON_LIMIT,
  TERMINAL_BROWSER_JSON_WINDOW_MS,
  TERMINAL_BROWSER_TEXT_PENDING_LIMIT,
} from "@ws-model-proxy/config/terminal-socket-policy";
import { type Context, Hono } from "hono";
import type { WSEvents } from "hono/ws";
import { WSContext } from "hono/ws";
import type { MockInstance } from "vitest";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { generateTestHelloIdentity } from "./hello-identity.js";
import type { NodeIdentity } from "./node-credential-auth.js";
import { encodeRelayBinaryFrame, RELAY_PROTOCOL_VERSION } from "./protocol.js";

const identityRejections = vi.hoisted(() => ({
  closes: [] as { code?: number; reason?: string }[],
}));
vi.mock("@hono/node-server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hono/node-server")>()),
  upgradeWebSocket: (factory: (c: Context) => WSEvents<WebSocketLike>) => (c: Context) => {
    const events = factory(c);
    const ws = new WSContext<WebSocketLike>({
      readyState: 1,
      send: () => {},
      close: (code, reason) => {
        identityRejections.closes.push({ code, reason });
      },
    });
    events.onOpen?.(new Event("open"), ws);
    events.onMessage?.(new MessageEvent("message", { data: '{"type":"list"}' }), ws);
    return c.text("identity_rejected");
  },
}));

const limiterState = vi.hoisted(() => ({ fail: false }));
const twoFactorPolicy = vi.hoisted(() => ({ required: vi.fn(async () => false) }));
const sessions = vi.hoisted(() => ({
  getSession: vi.fn(),
}));

vi.mock("@ws-model-proxy/env/server", () => ({
  env: {
    BETTER_AUTH_URL: "https://proxy.example.com",
    CORS_ORIGIN: "http://localhost:3001",
    MODEL_API_TRANSCRIPTION_MAX_UPLOAD_BYTES: 1024 * 1024,
    MODEL_API_TRANSCRIPTION_MAX_SPOOL_BYTES: 4 * 1024 * 1024,
    MODEL_API_TRANSCRIPTION_MAX_CONCURRENT_UPLOADS: 4,
    MODEL_API_TRANSCRIPTION_MIN_FREE_BYTES: 0,
    MODEL_API_TRANSCRIPTION_UPLOAD_TIMEOUT_MS: 30_000,
    MODEL_API_TRANSCRIPTION_STALE_SPOOL_MS: 24 * 60 * 60 * 1000,
    WMP_TERMINAL_USER_LIMIT: 8,
    WMP_TERMINAL_CLI_LIMIT: 4,
  },
}));

vi.mock("@ws-model-proxy/db", async () => {
  const { mockDeep } = await import("vitest-mock-extended");
  return { default: mockDeep() };
});

vi.mock("@ws-model-proxy/auth", () => ({
  auth: { api: { getSession: sessions.getSession } },
}));

vi.mock("@ws-model-proxy/auth/force-two-factor-policy", () => ({
  isForceTwoFactorRequired: twoFactorPolicy.required,
}));

const audit = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock("./node-audit.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./node-audit.js")>()),
  recordNodeAuditEvent: audit.record,
}));

vi.mock("../rate-limit.js", () => ({
  rpcLimiter: {},
  createRateLimiterMiddleware:
    () =>
    async (c: { json: (body: unknown, status: number) => Response }, next: () => Promise<void>) => {
      if (limiterState.fail) {
        return c.json({ error: "Too many attempts. Please wait a moment and try again." }, 429);
      }
      await next();
    },
}));

const { default: prisma } = await import("@ws-model-proxy/db");
const { env } = await import("@ws-model-proxy/env/server");
const { relaySessionManager } = await import("./session-manager.js");
const {
  admitBrowserConnection,
  classifyTerminalAvailability,
  createTerminalWebsocketMiddleware,
  terminalBrowserHub,
  TERMINAL_PING_INTERVAL_MS,
  TERMINAL_PONG_TIMEOUT_MS,
  terminalSocketEvents,
} = await import("./terminal-websocket.js");
const { settleSocketHandler } = await import("./socket-handler.js");
const { terminalTicketStore } = await import("./terminal-tickets.js");

/** A ticket as `nodes.terminals.openTicket` mints it (for the test browser's session). */
function ticketFor(nodeId: string, userId = "user-id", sessionId = "session-id"): string {
  return terminalTicketStore.mint({ userId, sessionId, nodeId }).ticket;
}

const db = prisma as unknown as {
  $transaction: MockInstance;
  nodeCredential: { findUnique: MockInstance; update: MockInstance; updateMany: MockInstance };
  node: {
    update: MockInstance;
    updateMany: MockInstance;
    findFirst: MockInstance;
    findMany: MockInstance;
    findUnique: MockInstance;
  };
  runtimeInstance: { findMany: MockInstance; findFirst: MockInstance };
  executionTarget: { findMany: MockInstance; updateMany: MockInstance };
  session: { findUnique: MockInstance };
  user: { findUnique: MockInstance };
};

const now = new Date("2026-01-01T00:00:00.000Z");
/** Connection generations only grow (the manager remembers the highest per node). */
let generation = 0;
/**
 * The stored node rows the trust path reads and writes (a hello's update, `node.state`'s
 * conditional update, the trust read): enough of the database for the session's trust to follow
 * what is stored.
 */
function storedNodes(userId: string) {
  const rows = new Map<string, Record<string, unknown>>();
  const row = (id: string) => {
    const found = rows.get(id) ?? {
      id,
      userId,
      trust: null,
      trustLowerRequestedAt: null,
      connectionGeneration: 0,
    };
    rows.set(id, found);
    return found;
  };
  const apply = (target: Record<string, unknown>, data: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(data)) {
      if (value && typeof value === "object" && "increment" in value)
        target[key] = Number(target[key] ?? 0) + Number((value as { increment: number }).increment);
      else target[key] = value;
    }
  };
  const matches = (target: Record<string, unknown>, where: Record<string, unknown>) =>
    Object.entries(where).every(([key, value]) =>
      value !== null && typeof value === "object" && !(value instanceof Date)
        ? true
        : value instanceof Date
          ? target[key] instanceof Date && (target[key] as Date).getTime() === value.getTime()
          : target[key] === value,
    );
  return {
    rows,
    update: async (args: { where: { id: string }; data: Record<string, unknown> }) => {
      const target = row(args.where.id);
      apply(target, args.data);
      return { ...target };
    },
    updateMany: async (args: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      const id = String(args.where.id ?? "");
      const target = row(id);
      if (!matches(target, args.where)) return { count: 0 };
      apply(target, args.data);
      return { count: 1 };
    },
    findUnique: async (args: { where: { id: string } }) => ({ ...row(args.where.id) }),
  };
}

const testIdentity = generateTestHelloIdentity();

/** The node credential a node named `slug` authenticated with (one node per slug). */
function identityFor(slug: string): NodeIdentity {
  return {
    credentialId: `cred-${slug}`,
    userId: "user-id",
    nodeId: slug,
    identityPublicKey: testIdentity.publicKey,
  };
}

class FakeSocket {
  readyState = 1;
  bufferedAmount = 0;
  sends: Array<string | ArrayBuffer> = [];
  closes: Array<{ code?: number; reason?: string }> = [];
  send(data: string | ArrayBuffer | Uint8Array) {
    if (data instanceof Uint8Array) {
      const copy = new Uint8Array(data.byteLength);
      copy.set(data);
      this.sends.push(copy.buffer);
      return;
    }
    this.sends.push(data);
  }
  close(code?: number, reason?: string) {
    this.readyState = 3;
    this.closes.push({ code, reason });
  }
  jsonSends() {
    return this.sends
      .filter((send): send is string => typeof send === "string")
      .map((send) => JSON.parse(send));
  }
}

function uncompressedKey(): string {
  const bytes = Buffer.alloc(65, 9);
  bytes[0] = 0x04;
  return bytes.toString("base64url");
}
function nonce(): string {
  return Buffer.alloc(16, 5).toString("base64url");
}

type CliFeatures = {
  /** false: the node reports Relay only (browser shells are refused there). */
  fullControl?: boolean;
  terminalSupported?: boolean;
  terminalApproval?: boolean;
  /** The node runs interactive steps in operator terminals. */
  operatorTerminals?: boolean;
};

/**
 * "current" speaks relay 4.0; "identified" adds the terminal identity proof; "below-minimum"
 * is a 2.x CLI the relay refuses.
 */
type CliKind = "current" | "identified" | "below-minimum";
const BELOW_MINIMUM_PROTOCOL = "3.0";

function challengeNonce(socket: FakeSocket): string {
  for (const send of socket.sends) {
    if (typeof send !== "string") continue;
    const parsed = JSON.parse(send) as { type?: string; nonce?: string };
    if (parsed.type === "hello.challenge" && typeof parsed.nonce === "string") {
      return parsed.nonce;
    }
  }
  throw new Error("expected hello.challenge");
}

function hello(socket: FakeSocket, slug: string, kind: CliKind, features?: CliFeatures) {
  if (kind === "below-minimum") {
    return JSON.stringify({
      type: "hello",
      id: `hello-${slug}`,
      protocolVersion: BELOW_MINIMUM_PROTOCOL,
      node: { slug, version: "0.4.3" },
    });
  }
  const full = features?.fullControl ?? true;
  return JSON.stringify({
    type: "hello",
    id: `hello-${slug}`,
    protocolVersion: RELAY_PROTOCOL_VERSION,
    node: {
      slug,
      hostname: `${slug}.local`,
      version: "9.9.9",
      identityPublicKey: testIdentity.publicKey,
      identitySignature: testIdentity.sign(
        challengeNonce(socket),
        slug,
        "https://proxy.example.com",
      ),
      terminalPublicKey: uncompressedKey(),
      build: { commit: null, target: "x86_64-unknown-linux-gnu", installMethod: "script" },
      ...(kind === "identified"
        ? {
            terminalIdentity: {
              publicKey: testIdentity.publicKey,
              signature: cliIdentity().signature,
            },
          }
        : {}),
    },
    trust: { value: full ? "full" : "relay", frozen: !full },
    features: {
      terminals: {
        supported: features?.terminalSupported ?? true,
        max: 4,
        approvalRequired: features?.terminalApproval ?? false,
      },
      operatorTerminals: features?.operatorTerminals ?? false,
      files: { roots: null, asRoot: false, source: "disabled" },
      runtimeHosts: [],
      mediaExpand: false,
      liveStt: false,
      secrets: [],
      jobReservations: true,
      rankIdle: true,
      selfUpdate: { strategies: ["self-replace"], instancesSurvive: true, remote: "allowed" },
    },
    definitions: [],
    heldMetricCommandsHash: null,
    heldPortRange: null,
    heldFabricsHash: null,
  });
}

/** Opaque to the relay: it stores and lists these without verifying them. */
function cliIdentity() {
  const publicKey = Buffer.alloc(65, 3);
  publicKey[0] = 0x04;
  return {
    publicKey: publicKey.toString("base64url"),
    signature: Buffer.alloc(64, 7).toString("base64url"),
  };
}

function device(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    slug: id,
    trust: "FULL",
    trustLowerRequestedAt: null,
    rejectedProtocolVersion: null,
    rejectedAt: null,
    protocolVersion: "4.0",
    connection: "OFFLINE",
    lastHeartbeatAt: null,
    ...overrides,
  };
}

function browserSession(cookieUser = "user-id", twoFactorEnabled = false) {
  return {
    user: { id: cookieUser, twoFactorEnabled },
    session: {
      id: "session-id",
      userId: cookieUser,
      expiresAt: new Date("2026-02-01T00:00:00.000Z"),
    },
  };
}

function middlewareApp() {
  const app = new Hono();
  app.use("/api/dashboard/terminal/ws", createTerminalWebsocketMiddleware());
  app.get("/api/dashboard/terminal/ws", (c) => c.text("upgraded"));
  return app;
}

async function connectCli(slug: string, kind: CliKind = "current", features?: CliFeatures) {
  const socket = new FakeSocket();
  relaySessionManager.acceptAuthenticatedSocket({ socket, identity: identityFor(slug), now });
  await relaySessionManager.handleTextFrame(socket, hello(socket, slug, kind, features), now);
  return socket;
}

describe("terminal websocket admission", () => {
  it.each(["a", "user-id&expectedUser=a"])(
    "rejects a mismatched document owner (%s) before admission",
    async (expected) => {
      identityRejections.closes = [];
      sessions.getSession.mockResolvedValue(browserSession());
      db.session.findUnique.mockClear();
      db.node.findMany.mockClear();
      const response = await middlewareApp().request(
        `/api/dashboard/terminal/ws?expectedUser=${expected}`,
        {
          headers: {
            upgrade: "websocket",
            cookie: "session=ok",
            origin: "https://proxy.example.com",
          },
        },
      );
      expect(identityRejections.closes).toEqual([{ code: 4409, reason: "identity_changed" }]);
      expect(await response.text()).toBe("identity_rejected");
      expect(db.session.findUnique).not.toHaveBeenCalled();
      expect(db.node.findMany).not.toHaveBeenCalled();
    },
  );

  it.each([
    "",
    "?expectedUser=",
    "?expectedUser=user-id",
    "?expectedUser=user-id&expectedUser=user-id",
  ])("admits a cookie client with no mismatched owner (%s)", async (ownerQuery) => {
    sessions.getSession.mockResolvedValue(browserSession());
    const response = await middlewareApp().request(`/api/dashboard/terminal/ws${ownerQuery}`, {
      headers: {
        upgrade: "websocket",
        cookie: "session=ok",
        origin: "https://proxy.example.com",
      },
    });
    expect(await response.text()).toBe("upgraded");
  });

  beforeEach(() => {
    limiterState.fail = false;
    sessions.getSession.mockReset();
    twoFactorPolicy.required.mockReset();
    twoFactorPolicy.required.mockResolvedValue(false);
  });

  it("rejects an unenrolled user before upgrade when two-factor is mandatory", async () => {
    twoFactorPolicy.required.mockResolvedValue(true);
    sessions.getSession.mockResolvedValue(browserSession("user-id", false));
    let continued = false;
    const app = new Hono();
    app.use("/api/dashboard/terminal/ws", createTerminalWebsocketMiddleware());
    app.get("/api/dashboard/terminal/ws", (c) => {
      continued = true;
      return c.text("upgraded");
    });
    const headers = {
      upgrade: "websocket",
      cookie: "session=ok",
      origin: "https://proxy.example.com",
    };
    const rejected = await app.request("/api/dashboard/terminal/ws?expectedUser=user-id", {
      headers,
    });
    expect(rejected.status).toBe(403);
    await expect(rejected.json()).resolves.toEqual({
      error: "Two-factor authentication setup is required.",
    });
    expect(continued).toBe(false);

    sessions.getSession.mockResolvedValue(browserSession("user-id", true));
    expect(
      (await app.request("/api/dashboard/terminal/ws?expectedUser=user-id", { headers })).status,
    ).toBe(200);
    expect(continued).toBe(true);
  });

  it("refuses a session an admin impersonates through before upgrade", async () => {
    const impersonated = browserSession();
    sessions.getSession.mockResolvedValue({
      ...impersonated,
      session: { ...impersonated.session, impersonatedBy: "admin-id" },
    });
    const response = await middlewareApp().request(
      "/api/dashboard/terminal/ws?expectedUser=user-id",
      {
        headers: {
          upgrade: "websocket",
          cookie: "session=ok",
          origin: "https://proxy.example.com",
        },
      },
    );
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      error: "Terminals are not available while impersonating a user.",
    });
  });

  it("admits an unenrolled user when two-factor is not mandatory", async () => {
    sessions.getSession.mockResolvedValue(browserSession("user-id", false));
    const response = await middlewareApp().request(
      "/api/dashboard/terminal/ws?expectedUser=user-id",
      {
        headers: {
          upgrade: "websocket",
          cookie: "session=ok",
          origin: "https://proxy.example.com",
        },
      },
    );
    expect(response.status).toBe(200);
  });

  it("rejects a missing upgrade, a missing session, and a bearer-only credential", async () => {
    sessions.getSession.mockImplementation(async ({ headers }: { headers: Headers }) => {
      if (headers.get("authorization") && !headers.get("cookie"))
        return browserSession("bearer-user");
      if (headers.get("cookie")?.includes("session=ok")) return browserSession();
      return null;
    });
    const app = middlewareApp();
    const upgrade = await app.request("/api/dashboard/terminal/ws?expectedUser=user-id", {
      headers: { cookie: "session=ok", origin: "https://proxy.example.com" },
    });
    expect(upgrade.status).toBe(426);

    const anonymous = await app.request("/api/dashboard/terminal/ws?expectedUser=user-id", {
      headers: { upgrade: "websocket", origin: "https://proxy.example.com" },
    });
    expect(anonymous.status).toBe(401);

    const bearer = await app.request("/api/dashboard/terminal/ws?expectedUser=user-id", {
      headers: {
        upgrade: "websocket",
        authorization: "Bearer secret",
        origin: "https://proxy.example.com",
      },
    });
    expect(bearer.status).toBe(401);
    await expect(bearer.json()).resolves.toEqual(await anonymous.json());
  });

  it("rejects a missing or foreign origin and allows the app and dev origins", async () => {
    sessions.getSession.mockResolvedValue(browserSession());
    const app = middlewareApp();
    const headers = { upgrade: "websocket", cookie: "session=ok" };
    expect(
      (await app.request("/api/dashboard/terminal/ws?expectedUser=user-id", { headers })).status,
    ).toBe(403);
    expect(
      (
        await app.request("/api/dashboard/terminal/ws?expectedUser=user-id", {
          headers: { ...headers, origin: "https://evil.example" },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await app.request("/api/dashboard/terminal/ws?expectedUser=user-id", {
          headers: { ...headers, origin: "https://proxy.example.com" },
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await app.request("/api/dashboard/terminal/ws?expectedUser=user-id", {
          headers: { ...headers, origin: "http://localhost:3001" },
        })
      ).status,
    ).toBe(200);
  });

  // The shutdown drain (RelaySessionManager.lifecycle) refuses a new
  // browser terminal upgrade with 503 before any session read, and stays set.
  it("refuses a browser terminal upgrade once the relay drain began, before authenticating", async () => {
    sessions.getSession.mockResolvedValue(browserSession());
    const app = middlewareApp();
    const headers = {
      upgrade: "websocket",
      cookie: "session=ok",
      origin: "https://proxy.example.com",
    };
    expect(
      (await app.request("/api/dashboard/terminal/ws?expectedUser=user-id", { headers })).status,
    ).toBe(200);
    expect(relaySessionManager.isDraining()).toBe(false);
    sessions.getSession.mockClear();
    relaySessionManager.beginDrain();
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const refused = await app.request("/api/dashboard/terminal/ws?expectedUser=user-id", {
          headers,
        });
        expect(refused.status).toBe(503);
        await expect(refused.json()).resolves.toEqual({ error: "Server is shutting down." });
      }
      // Refused before the session lookup, and the flag does not clear itself.
      expect(sessions.getSession).not.toHaveBeenCalled();
      expect(relaySessionManager.isDraining()).toBe(true);
    } finally {
      // Test hygiene only: production never clears the flag.
      Reflect.set(relaySessionManager, "lifecycle", "running");
    }
  });

  it("returns the limiter response instead of continuing the upgrade", async () => {
    limiterState.fail = true;
    sessions.getSession.mockResolvedValue(browserSession());
    let continued = false;
    const app = new Hono();
    app.use("/api/dashboard/terminal/ws", createTerminalWebsocketMiddleware());
    app.get("/api/dashboard/terminal/ws", (c) => {
      continued = true;
      return c.text("upgraded");
    });
    const response = await app.request("/api/dashboard/terminal/ws?expectedUser=user-id", {
      headers: { upgrade: "websocket", cookie: "session=ok", origin: "https://proxy.example.com" },
    });
    expect(response.status).toBe(429);
    expect(continued).toBe(false);
  });
});

describe("terminal browser hub", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.node.findMany.mockClear();
    // `clearAllMocks` keeps queued `...Once` values; a test that stops early
    // must not leak its admission reads into the next one.
    db.user.findUnique.mockReset();
    db.session.findUnique.mockReset();
    db.$transaction.mockImplementation(async (callback: (tx: typeof db) => unknown) =>
      callback(db),
    );
    db.nodeCredential.findUnique.mockImplementation(async (args: { where: { id: string } }) => {
      const slug = args.where.id.replace(/^cred-/, "");
      return {
        revokedAt: null,
        identityPublicKey: testIdentity.publicKey,
        User: { banned: false, banExpires: null, deletionRequestedAt: null },
        Node: { id: slug, userId: "user-id", slug, trust: "FULL", trustLowerRequestedAt: null },
      };
    });
    db.nodeCredential.update.mockResolvedValue({});
    const stored = storedNodes("user-id");
    db.node.update.mockImplementation(
      async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        // One generation counter across nodes, as before.
        generation += 1;
        return stored.update({
          ...args,
          data: { ...args.data, connectionGeneration: generation },
        });
      },
    );
    db.node.updateMany.mockImplementation(stored.updateMany);
    db.node.findUnique.mockImplementation(stored.findUnique);
    db.user.findUnique.mockResolvedValue({ slug: "owner" });
    db.node.findFirst.mockImplementation(
      async (args: { where: { id?: string; userId?: string } }) => {
        const id = args.where.id;
        if (!id || id === "missing" || id === "foreign") return null;
        if (args.where.userId && args.where.userId !== "user-id") return null;
        return device(id, id === "ungranted" ? { trust: "RELAY" } : {});
      },
    );
    db.node.findMany.mockResolvedValue([]);
    db.runtimeInstance.findMany.mockResolvedValue([]);
    db.executionTarget.findMany.mockResolvedValue([]);
    // Far ahead of every test's clock: each open and attach re-reads it (finding 2).
    db.session.findUnique.mockResolvedValue({
      userId: "user-id",
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
      user: { twoFactorEnabled: false, deletionRequestedAt: null, banned: null, banExpires: null },
    });
    twoFactorPolicy.required.mockReset();
    twoFactorPolicy.required.mockResolvedValue(false);
  });

  afterEach(async () => {
    terminalBrowserHub.closeAll();
    await relaySessionManager.closeRelaySessions();
    // Test hygiene only: closeRelaySessions sets the shutdown drain flag,
    // which production never clears, and a draining server refuses every
    // browser terminal registration.
    Reflect.set(relaySessionManager, "lifecycle", "running");
  });

  function attachBrowser() {
    const browser = new FakeSocket();
    terminalBrowserHub.accept({ socket: browser, userId: "user-id", sessionId: "session-id" });
    return browser;
  }

  async function open(browser: FakeSocket, cliDeviceId: string) {
    await terminalBrowserHub.handleText(
      browser,
      JSON.stringify({
        type: "open",
        ticket: ticketFor(cliDeviceId),
        cols: 80,
        rows: 24,
        publicKey: uncompressedKey(),
        nonce: nonce(),
      }),
    );
  }

  function openFrame(ticket: string, requestId = "open_1") {
    return JSON.stringify({
      type: "open",
      requestId,
      ticket,
      cols: 80,
      rows: 24,
      publicKey: uncompressedKey(),
      nonce: nonce(),
    });
  }

  it("opens the ticket's terminal id on the ticket's node, once", async () => {
    const cli = await connectCli("one");
    const browser = attachBrowser();
    const minted = terminalTicketStore.mint({
      userId: "user-id",
      sessionId: "session-id",
      nodeId: "one",
    });
    await terminalBrowserHub.handleText(browser, openFrame(minted.ticket));
    expect(browser.jsonSends()[0]).toMatchObject({
      type: "opening",
      terminalId: minted.terminalId,
      requestId: "open_1",
    });
    const opens = cli.jsonSends().filter((message) => message.type === "term.open");
    expect(opens).toEqual([expect.objectContaining({ terminalId: minted.terminalId })]);
    // Audited once the ticket became a terminal (not when it was minted).
    expect(audit.record.mock.calls.map(([event]) => event)).toEqual([
      expect.objectContaining({
        userId: "user-id",
        nodeId: "one",
        actor: "USER",
        kind: "browser_terminal",
        subject: `terminal:${minted.terminalId}`,
        outcome: "opened",
      }),
    ]);
    // The same ticket again: used up, nothing reaches the node.
    await terminalBrowserHub.handleText(browser, openFrame(minted.ticket, "open_2"));
    expect(browser.jsonSends().at(-1)).toMatchObject({
      type: "error",
      code: "ticket_invalid",
      requestId: "open_2",
    });
    expect(cli.jsonSends().filter((message) => message.type === "term.open")).toHaveLength(1);
  });

  it("attaches a step's ticket to its operator terminal, also on a Relay-only node", async () => {
    const cli = await connectCli("relay-op", "current", {
      fullControl: false,
      operatorTerminals: true,
    });
    const terminalId = Buffer.alloc(16, 4).toString("base64url");
    const step = {
      stepId: "step-1",
      instanceId: "inst-1",
      rank: 0,
      intentHash: "a".repeat(64),
      ownerEpoch: "e1:1",
    };
    expect(
      relaySessionManager.sendToNode("relay-op", {
        type: "runtime.job",
        ...step,
        runtimeId: "rt-1",
        launchVersionId: "v-1",
        launchHash: "b".repeat(64),
        generation: 1,
        nnodes: 1,
        phase: "start",
        handle: "i-abcdefabcdef",
        unitName: "wsmp-i-abcdefabcdef-r0",
        placeholders: { port: 30_000 },
        timeoutMs: 60_000,
        operator: { terminalId, commandAuthor: "agent" },
      }),
    ).toBe(true);
    await relaySessionManager.handleTextFrame(
      cli,
      JSON.stringify({
        type: "runtime.job.result",
        ...step,
        status: "awaiting_operator",
        stopped: false,
        terminalId,
      }),
    );
    const browser = attachBrowser();
    // A ticket naming another terminal of the step (an earlier dispatch) is refused.
    const stale = terminalTicketStore.mint({
      userId: "user-id",
      sessionId: "session-id",
      nodeId: "relay-op",
      attach: { stepId: "step-1", terminalId: Buffer.alloc(16, 8).toString("base64url") },
    });
    await terminalBrowserHub.handleText(browser, openFrame(stale.ticket, "open_stale"));
    expect(browser.jsonSends().at(-1)).toMatchObject({
      type: "error",
      code: "ticket_invalid",
      requestId: "open_stale",
    });
    const minted = terminalTicketStore.mint({
      userId: "user-id",
      sessionId: "session-id",
      nodeId: "relay-op",
      attach: { stepId: "step-1", terminalId },
    });
    await terminalBrowserHub.handleText(browser, openFrame(minted.ticket));
    expect(browser.jsonSends().at(-1)).toMatchObject({
      type: "opening",
      terminalId,
      requestId: "open_1",
    });
    // An attach, never a shell.
    expect(cli.jsonSends().filter((message) => message.type === "term.open")).toEqual([]);
    expect(cli.jsonSends().filter((message) => message.type === "term.attach")).toEqual([
      expect.objectContaining({ terminalId }),
    ]);
    // A browser `attach` naming the terminal directly, or a `close`, reaches nothing.
    await terminalBrowserHub.handleText(
      browser,
      JSON.stringify({ type: "close", requestId: "close_1", terminalId }),
    );
    expect(browser.jsonSends().at(-1)).toMatchObject({ type: "error", code: "not_found" });
    await terminalBrowserHub.handleText(browser, openFrame(minted.ticket, "open_again"));
    expect(browser.jsonSends().at(-1)).toMatchObject({ code: "ticket_invalid" });
  });

  it("refuses a ticket of another user or another session, and burns it", async () => {
    const cli = await connectCli("one");
    const browser = attachBrowser();
    const otherSession = ticketFor("one", "user-id", "session-other");
    const otherUser = ticketFor("one", "user-other", "session-id");
    await terminalBrowserHub.handleText(browser, openFrame(otherSession, "open_session"));
    await terminalBrowserHub.handleText(browser, openFrame(otherUser, "open_user"));
    await terminalBrowserHub.handleText(browser, openFrame("x".repeat(43), "open_unknown"));
    const errors = browser.jsonSends().filter((message) => message.type === "error");
    expect(errors.map((error) => [error.code, error.requestId])).toEqual([
      ["ticket_invalid", "open_session"],
      ["ticket_invalid", "open_user"],
      ["ticket_invalid", "open_unknown"],
    ]);
    expect(browser.jsonSends().some((message) => message.type === "opening")).toBe(false);
    expect(cli.jsonSends().some((message) => message.type === "term.open")).toBe(false);
    expect(audit.record).not.toHaveBeenCalled();
    // Shown once to the wrong session, the ticket is gone for the right one too.
    const owner = new FakeSocket();
    terminalBrowserHub.accept({ socket: owner, userId: "user-id", sessionId: "session-other" });
    await terminalBrowserHub.handleText(owner, openFrame(otherSession));
    expect(owner.jsonSends().at(-1)).toMatchObject({ code: "ticket_invalid" });
  });

  it("refuses an open that names a node instead of a ticket", async () => {
    const browser = attachBrowser();
    await terminalBrowserHub.handleText(
      browser,
      JSON.stringify({
        type: "open",
        requestId: "open_node",
        cliDeviceId: "one",
        cols: 80,
        rows: 24,
        publicKey: uncompressedKey(),
        nonce: nonce(),
      }),
    );
    expect(browser.jsonSends().at(-1)).toMatchObject({
      type: "error",
      code: "invalid",
      requestId: "open_node",
    });
  });

  it("returns the same not-found error for an unknown CLI and a foreign CLI", async () => {
    const browser = attachBrowser();
    await open(browser, "missing");
    await open(browser, "foreign");
    const errors = browser.jsonSends().filter((message) => message.type === "error");
    expect(errors).toHaveLength(2);
    expect(errors[0]).toMatchObject({
      type: "error",
      code: "not_found",
      message: "Node not found.",
    });
    expect(errors[1]).toMatchObject({
      type: "error",
      code: "not_found",
      message: "Node not found.",
    });
    expect(errors[0]?.terminalId).not.toBe(errors[1]?.terminalId);
    expect(typeof errors[0]?.terminalId).toBe("string");
    expect(JSON.stringify(errors)).not.toContain("Foreign");
  });

  it("refuses an old wsmp, a node stored at Relay only, a live Relay-only node and disabled terminals without sending frames", async () => {
    const old = await connectCli("old", "below-minimum");
    const ungranted = await connectCli("ungranted");
    const relayOnly = await connectCli("relay-only", "current", { fullControl: false });
    const disabled = await connectCli("disabled", "current", { terminalSupported: false });
    db.node.findFirst.mockImplementation(async (args: { where: { id?: string } }) => {
      if (args.where.id === "old")
        return device("old", { rejectedProtocolVersion: "2.9", rejectedAt: new Date() });
      if (args.where.id === "ungranted") return device("ungranted", { trust: "RELAY" });
      if (args.where.id === "relay-only") return device("relay-only");
      if (args.where.id === "disabled") return device("disabled");
      return null;
    });
    const browser = attachBrowser();
    await open(browser, "old");
    await open(browser, "ungranted");
    await open(browser, "relay-only");
    await open(browser, "disabled");
    expect(
      browser
        .jsonSends()
        .filter((message) => message.type === "error")
        .map((message) => message.code),
    ).toEqual(["cli_too_old", "not_granted", "not_granted", "unsupported"]);
    expect(browser.jsonSends().find((message) => message.code === "cli_too_old")?.message).toBe(
      "Upgrade wsmp on this node to use browser terminals.",
    );
    for (const socket of [old, ungranted, relayOnly, disabled]) {
      expect(socket.jsonSends().some((message) => String(message.type).startsWith("term."))).toBe(
        false,
      );
    }
  });

  it.each([
    [
      "live update-only marker",
      { connection: "ONLINE", rejectedProtocolVersion: "4.0" },
      "cli_too_old",
      NODE_NEEDS_UPDATE_MESSAGE,
    ],
    ["offline marker", { rejectedProtocolVersion: "4.0" }, "offline", "The node is offline."],
    [
      "stale marker",
      { connection: "ONLINE", lastHeartbeatAt: new Date(0), rejectedProtocolVersion: "4.0" },
      "offline",
      "The node is offline.",
    ],
    ["different protocol", { rejectedProtocolVersion: "3.0" }, "offline", "The node is offline."],
    [
      "historical refusal",
      { rejectedProtocolVersion: "3.0", rejectedAt: new Date() },
      "cli_too_old",
      "Upgrade wsmp on this node to use browser terminals.",
    ],
  ] as const)("terminal open with %s", async (_label, fields, code, message) => {
    db.node.findFirst.mockResolvedValue(device("remote", fields));
    const browser = attachBrowser();
    await open(browser, "remote");
    expect(browser.jsonSends().at(-1)).toMatchObject({ type: "error", code, message });
    expect(db.node.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining(NODE_UPDATE_ACCESS_SELECT),
      }),
    );
  });

  it.each(["full", "update_only"] as const)(
    "terminal access follows the local %s session",
    async (relayAccess) => {
      await connectCli("local");
      const live = relaySessionManager.getLiveNodeState("local");
      if (!live) throw new Error("Expected the connected local session.");
      expect(
        classifyTerminalAvailability({
          trust: "FULL",
          trustLowerPending: false,
          connection: "ONLINE",
          protocolVersion: "4.0",
          rejectedProtocolVersion: "4.0",
          rejectedAt: null,
          live: { ...live, relayAccess },
        }),
      ).toMatchObject(
        relayAccess === "full"
          ? { available: true, reason: "ok" }
          : { available: false, reason: "cli_too_old", needsUpdate: true },
      );
    },
  );

  it("enforces the default per-CLI (4) and per-user (8) terminal limits", async () => {
    const first = await connectCli("one");
    const second = await connectCli("two");
    const third = await connectCli("three");
    const browser = attachBrowser();
    for (let index = 0; index < 5; index += 1) await open(browser, "one");
    expect(browser.jsonSends().at(-1)).toMatchObject({
      code: "limit",
      message: "Terminal limit reached.",
    });
    expect(first.jsonSends().filter((message) => message.type === "term.open")).toHaveLength(4);

    for (let index = 0; index < 4; index += 1) await open(browser, "two");
    await open(browser, "three");
    expect(browser.jsonSends().at(-1)).toMatchObject({ code: "limit" });
    expect(third.jsonSends().some((message) => message.type === "term.open")).toBe(false);
    expect(second.jsonSends().filter((message) => message.type === "term.open")).toHaveLength(4);
  });

  it("applies configured terminal limits", async () => {
    const limits = env as { WMP_TERMINAL_USER_LIMIT: number; WMP_TERMINAL_CLI_LIMIT: number };
    limits.WMP_TERMINAL_CLI_LIMIT = 1;
    limits.WMP_TERMINAL_USER_LIMIT = 2;
    onTestFinished(() => {
      limits.WMP_TERMINAL_CLI_LIMIT = 4;
      limits.WMP_TERMINAL_USER_LIMIT = 8;
    });
    const first = await connectCli("one");
    const second = await connectCli("two");
    const third = await connectCli("three");
    const browser = attachBrowser();
    await open(browser, "one");
    await open(browser, "one");
    expect(browser.jsonSends().at(-1)).toMatchObject({ code: "limit" });
    expect(first.jsonSends().filter((message) => message.type === "term.open")).toHaveLength(1);
    await open(browser, "two");
    await open(browser, "three");
    expect(browser.jsonSends().at(-1)).toMatchObject({ code: "limit" });
    expect(second.jsonSends().filter((message) => message.type === "term.open")).toHaveLength(1);
    expect(third.jsonSends().some((message) => message.type === "term.open")).toBe(false);
  });

  it("detaches on tab close and when the browser buffer exceeds 4 MiB without killing the terminal", async () => {
    const cli = await connectCli("one");
    const browser = attachBrowser();
    await open(browser, "one");
    const opened = cli.jsonSends().find((message) => message.type === "term.open");
    const terminalId = opened?.terminalId as string;
    await relaySessionManager.handleTextFrame(
      cli,
      JSON.stringify({
        type: "term.opened",
        terminalId,
        viewerId: opened?.viewerId,
        cliNonce: nonce(),
      }),
    );
    expect(browser.jsonSends().some((message) => message.type === "opened")).toBe(true);
    db.node.findMany.mockResolvedValue([device("one")]);
    await terminalBrowserHub.handleText(browser, JSON.stringify({ type: "list" }));
    const listed = browser.jsonSends().find((message) => message.type === "terminals");
    expect(listed?.clis).toEqual([
      expect.objectContaining({
        cliDeviceId: "one",
        available: true,
        publicKey: uncompressedKey(),
        reason: "ok",
      }),
    ]);
    expect(listed?.terminals).toEqual([
      expect.objectContaining({ terminalId, viewerAttached: true }),
    ]);

    browser.bufferedAmount = 4 * 1024 * 1024 + 1;
    await relaySessionManager.handleBinaryFrame(
      cli,
      encodeRelayBinaryFrame(
        { type: "term.sealed", terminalId, seq: 1, epoch: 1 },
        new Uint8Array([1, 2, 3]),
      ),
    );
    expect(browser.jsonSends().at(-1)).toMatchObject({ type: "detached", terminalId });
    expect(browser.sends.some((send) => typeof send !== "string")).toBe(false);
    expect(cli.jsonSends().some((message) => message.type === "term.detach")).toBe(true);
    expect(cli.jsonSends().some((message) => message.type === "term.close")).toBe(false);
    expect(relaySessionManager.listTerminalsForUser("user-id")).toEqual([
      expect.objectContaining({ terminalId, viewerAttached: false }),
    ]);

    const reattached = new FakeSocket();
    terminalBrowserHub.accept({ socket: reattached, userId: "user-id", sessionId: "session-id" });
    await terminalBrowserHub.handleText(
      reattached,
      JSON.stringify({
        type: "attach",
        terminalId,
        publicKey: uncompressedKey(),
        nonce: nonce(),
      }),
    );
    expect(cli.jsonSends().some((message) => message.type === "term.attach")).toBe(true);
    terminalBrowserHub.handleClose(reattached);
    expect(cli.jsonSends().filter((message) => message.type === "term.close")).toHaveLength(0);
    expect(relaySessionManager.listTerminalsForUser("user-id")).toHaveLength(1);
  });

  it("rate-limits browser sealed frames per terminal tab", async () => {
    const cli = await connectCli("one");
    const browser = attachBrowser();
    await open(browser, "one");
    await open(browser, "one");
    const opens = cli.jsonSends().filter((message) => message.type === "term.open");
    const terminalIds = opens.map((message) => message.terminalId as string);
    expect(terminalIds).toHaveLength(2);
    for (const open of opens) {
      await relaySessionManager.handleTextFrame(
        cli,
        JSON.stringify({
          type: "term.opened",
          terminalId: open.terminalId,
          viewerId: open.viewerId,
          cliNonce: nonce(),
        }),
      );
    }
    const [first, second] = terminalIds as [string, string];
    const sealed = (terminalId: string, seq: number) =>
      encodeRelayBinaryFrame({ type: "term.sealed", terminalId, seq }, new Uint8Array([seq % 256]));
    const binarySends = () => cli.sends.filter((send) => typeof send !== "string").length;

    const dropped = () =>
      browser
        .jsonSends()
        .filter((message) => message.type === "error" && message.code === "input_dropped");
    for (let seq = 1; seq <= 305; seq += 1) {
      terminalBrowserHub.handleBinary(browser, sealed(first, seq));
    }
    expect(binarySends()).toBe(300);
    expect(dropped()).toEqual([expect.objectContaining({ terminalId: first })]);

    terminalBrowserHub.handleBinary(browser, sealed(second, 1));
    expect(binarySends()).toBe(301);
  });

  it("closes browser sockets at the deletion mark and ignores later frames", async () => {
    const cli = await connectCli("one");
    const browser = attachBrowser();
    await open(browser, "one");
    expect(cli.jsonSends().some((message) => message.type === "term.open")).toBe(true);
    const sendsBefore = browser.sends.length;

    terminalBrowserHub.revokeTerminalAccessForUser("user-id");
    expect(browser.closes).toEqual([{ code: 4401, reason: "user_deletion_pending" }]);

    await terminalBrowserHub.handleText(browser, JSON.stringify({ type: "list" }));
    await terminalBrowserHub.handleText(
      browser,
      JSON.stringify({
        type: "open",
        ticket: ticketFor("one"),
        cols: 80,
        rows: 24,
        publicKey: uncompressedKey(),
        nonce: nonce(),
      }),
    );
    expect(browser.sends).toHaveLength(sendsBefore);
    expect(cli.jsonSends().filter((message) => message.type === "term.open")).toHaveLength(1);
  });

  it("a revoked session closes its sockets, ends the shells they view and burns its tickets", async () => {
    const cli = await connectCli("one");
    const stolen = new FakeSocket();
    terminalBrowserHub.accept({ socket: stolen, userId: "user-id", sessionId: "stolen" });
    const own = attachBrowser();
    await terminalBrowserHub.handleText(
      stolen,
      JSON.stringify({
        type: "open",
        ticket: ticketFor("one", "user-id", "stolen"),
        cols: 80,
        rows: 24,
        publicKey: uncompressedKey(),
        nonce: nonce(),
      }),
    );
    await open(own, "one");
    const opened = cli.jsonSends().filter((message) => message.type === "term.open");
    expect(opened).toHaveLength(2);
    const unused = ticketFor("one", "user-id", "stolen");

    terminalBrowserHub.endSession("stolen");
    expect(stolen.closes).toEqual([{ code: 4401, reason: "session_expired" }]);
    expect(own.closes).toEqual([]);
    // The stolen session's shell ends on the node; the person's own keeps running.
    const closed = cli.jsonSends().filter((message) => message.type === "term.close");
    expect(closed).toEqual([expect.objectContaining({ terminalId: opened[0]?.terminalId })]);
    expect(relaySessionManager.hasTerminal(String(opened[1]?.terminalId))).toBe(true);
    // Its unredeemed tickets are gone.
    expect(
      terminalTicketStore.redeem({ ticket: unused, userId: "user-id", sessionId: "stolen" }),
    ).toBeNull();
  });

  it("a sign-out closes its sockets and burns its tickets, but only detaches its shells", async () => {
    const cli = await connectCli("one");
    const phone = new FakeSocket();
    terminalBrowserHub.accept({ socket: phone, userId: "user-id", sessionId: "phone" });
    await terminalBrowserHub.handleText(
      phone,
      JSON.stringify({
        type: "open",
        ticket: ticketFor("one", "user-id", "phone"),
        cols: 80,
        rows: 24,
        publicKey: uncompressedKey(),
        nonce: nonce(),
      }),
    );
    const opened = cli.jsonSends().filter((message) => message.type === "term.open");
    expect(opened).toHaveLength(1);
    const unused = ticketFor("one", "user-id", "phone");

    terminalBrowserHub.endSession("phone", "signed_out");
    expect(phone.closes).toEqual([{ code: 4401, reason: "session_expired" }]);
    // The shell keeps running on the node, as when a tab closes.
    expect(cli.jsonSends().filter((message) => message.type === "term.close")).toEqual([]);
    expect(relaySessionManager.hasTerminal(String(opened[0]?.terminalId))).toBe(true);
    expect(
      terminalTicketStore.redeem({ ticket: unused, userId: "user-id", sessionId: "phone" }),
    ).toBeNull();
  });

  it("a ban ends the user's browser shells on the node", async () => {
    const cli = await connectCli("one");
    const browser = attachBrowser();
    await open(browser, "one");
    const opened = cli.jsonSends().find((message) => message.type === "term.open");
    relaySessionManager.closeBrowserTerminalsForUser("other-id");
    expect(cli.jsonSends().some((message) => message.type === "term.close")).toBe(false);
    relaySessionManager.closeBrowserTerminalsForUser("user-id");
    expect(cli.jsonSends().filter((message) => message.type === "term.close")).toEqual([
      expect.objectContaining({ terminalId: opened?.terminalId }),
    ]);
    expect(relaySessionManager.listTerminalsForUser("user-id")).toEqual([]);
  });

  it("re-reads the session before an open: a revoked session or a banned owner gets no shell", async () => {
    const cli = await connectCli("one");
    const revoked = attachBrowser();
    db.session.findUnique.mockResolvedValueOnce(null);
    await open(revoked, "one");
    expect(revoked.closes).toEqual([{ code: 4401, reason: "session_expired" }]);

    const banned = attachBrowser();
    db.session.findUnique.mockResolvedValueOnce({
      userId: "user-id",
      expiresAt: new Date(Date.now() + 60_000),
      user: { deletionRequestedAt: null, banned: true, banExpires: null },
    });
    await open(banned, "one");
    expect(banned.closes).toEqual([{ code: 4401, reason: "user_deletion_pending" }]);

    const failed = attachBrowser();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    db.session.findUnique.mockRejectedValueOnce(new Error("db down"));
    await open(failed, "one");
    expect(failed.closes).toEqual([{ code: 1011, reason: "admission_failed" }]);
    errors.mockRestore();

    expect(cli.jsonSends().some((message) => message.type === "term.open")).toBe(false);
    // A live session still opens.
    await open(attachBrowser(), "one");
    expect(cli.jsonSends().some((message) => message.type === "term.open")).toBe(true);
  });

  it("re-reads the session before an attach to a running shell", async () => {
    await connectCli("one");
    const browser = attachBrowser();
    db.session.findUnique.mockResolvedValueOnce(null);
    await terminalBrowserHub.handleText(
      browser,
      JSON.stringify({
        type: "attach",
        terminalId: Buffer.alloc(16, 1).toString("base64url"),
        publicKey: uncompressedKey(),
        nonce: nonce(),
      }),
    );
    expect(browser.closes).toEqual([{ code: 4401, reason: "session_expired" }]);
  });

  it("refuses an open or attach once two-factor becomes mandatory for an unenrolled owner", async () => {
    const cli = await connectCli("one");
    // Policy off: the unenrolled owner opens as before.
    await open(attachBrowser(), "one");
    expect(cli.jsonSends().filter((message) => message.type === "term.open")).toHaveLength(1);

    twoFactorPolicy.required.mockResolvedValue(true);
    const opening = attachBrowser();
    await open(opening, "one");
    expect(opening.closes).toEqual([{ code: 4401, reason: "two_factor_required" }]);
    expect(cli.jsonSends().filter((message) => message.type === "term.open")).toHaveLength(1);

    const attaching = attachBrowser();
    await terminalBrowserHub.handleText(
      attaching,
      JSON.stringify({
        type: "attach",
        terminalId: Buffer.alloc(16, 1).toString("base64url"),
        publicKey: uncompressedKey(),
        nonce: nonce(),
      }),
    );
    expect(attaching.closes).toEqual([{ code: 4401, reason: "two_factor_required" }]);

    // A failed policy read fails closed, like a failed session read.
    const failed = attachBrowser();
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    twoFactorPolicy.required.mockRejectedValueOnce(new Error("db down"));
    await open(failed, "one");
    expect(failed.closes).toEqual([{ code: 1011, reason: "admission_failed" }]);
    errors.mockRestore();

    // An enrolled owner still opens under the policy.
    db.session.findUnique.mockResolvedValueOnce({
      userId: "user-id",
      expiresAt: new Date("2099-01-01T00:00:00.000Z"),
      user: { twoFactorEnabled: true, deletionRequestedAt: null, banned: null, banExpires: null },
    });
    const enrolled = attachBrowser();
    await open(enrolled, "one");
    expect(enrolled.closes).toEqual([]);
    expect(cli.jsonSends().filter((message) => message.type === "term.open")).toHaveLength(2);
  });

  /** The admission read's row: a live session of `user-id`, owner flags as given. */
  function admissionRow(user: Record<string, unknown> = {}) {
    return {
      userId: "user-id",
      expiresAt: new Date(Date.now() + 60_000),
      user: { deletionRequestedAt: null, banned: null, banExpires: null, ...user },
    };
  }

  /** Queues one admission read that resolves (or rejects) when the test says. */
  function deferredAdmissionRead() {
    let resolve: (row: unknown) => void = () => undefined;
    let reject: (error: unknown) => void = () => undefined;
    db.session.findUnique.mockReturnValueOnce(
      new Promise((resolveRead, rejectRead) => {
        resolve = resolveRead;
        reject = rejectRead;
      }),
    );
    return { resolve: (row: unknown) => resolve(row), reject: (error: unknown) => reject(error) };
  }

  function registered(socket: FakeSocket): boolean {
    return (terminalBrowserHub as unknown as { bySocket: Map<unknown, unknown> }).bySocket.has(
      socket,
    );
  }

  function registrationCounts(): { bySocket: number; byId: number } {
    const hub = terminalBrowserHub as unknown as {
      bySocket: Map<unknown, unknown>;
      byId: Map<unknown, unknown>;
    };
    return { bySocket: hub.bySocket.size, byId: hub.byId.size };
  }

  it("refuses hub registration when the handshake straddles a deletion mark", async () => {
    const browser = new FakeSocket();
    db.session.findUnique.mockResolvedValueOnce(
      admissionRow({ deletionRequestedAt: new Date(), banned: true }),
    );
    await admitBrowserConnection({
      socket: browser,
      userId: "user-id",
      sessionId: "session-id",
    });
    expect(browser.closes).toEqual([{ code: 4401, reason: "user_deletion_pending" }]);
    expect(registered(browser)).toBe(false);
    await terminalBrowserHub.handleText(browser, JSON.stringify({ type: "list" }));
    expect(browser.sends).toHaveLength(0);
  });

  it("closes a pending socket when the mark listener runs during its admission read (probe r1)", async () => {
    const browser = new FakeSocket();
    // An earlier mark was handled and then abandoned: nothing of it remains.
    terminalBrowserHub.revokeTerminalAccessForUser("user-id");
    const read = deferredAdmissionRead();
    const admission = admitBrowserConnection({
      socket: browser,
      userId: "user-id",
      sessionId: "session-id",
    });
    // The socket is registered (pending) before the read resolves.
    expect(registered(browser)).toBe(true);
    // A new mark commits after the read's snapshot and its listener runs now.
    terminalBrowserHub.revokeTerminalAccessForUser("user-id");
    expect(browser.closes).toEqual([{ code: 4401, reason: "user_deletion_pending" }]);
    // The stale snapshot shows no marker.
    read.resolve(admissionRow());
    await admission;
    expect(browser.closes).toHaveLength(1);
    expect(registered(browser)).toBe(false);
    db.node.findMany.mockResolvedValue([device("one")]);
    await terminalBrowserHub.handleText(browser, JSON.stringify({ type: "list" }));
    expect(browser.sends).toHaveLength(0);
  });

  it("closes the sockets of a session that ended (sign-out) and keeps the user's others", async () => {
    const signedOut = new FakeSocket();
    const other = new FakeSocket();
    db.session.findUnique.mockResolvedValue(admissionRow());
    await admitBrowserConnection({ socket: signedOut, userId: "user-id", sessionId: "session-id" });
    await admitBrowserConnection({ socket: other, userId: "user-id", sessionId: "session-2" });

    terminalBrowserHub.endSession("session-id");

    expect(signedOut.closes).toEqual([{ code: 4401, reason: "session_expired" }]);
    expect(registered(signedOut)).toBe(false);
    expect(other.closes).toEqual([]);
    expect(registered(other)).toBe(true);
    terminalBrowserHub.handleClose(other);
  });

  it("admits after an abandoned mark: no revocation state outlives the listener", async () => {
    terminalBrowserHub.revokeTerminalAccessForUser("user-id");
    const browser = new FakeSocket();
    db.session.findUnique.mockResolvedValueOnce(admissionRow());
    await admitBrowserConnection({ socket: browser, userId: "user-id", sessionId: "session-id" });
    expect(browser.closes).toEqual([]);
    db.node.findMany.mockResolvedValue([device("one")]);
    await terminalBrowserHub.handleText(browser, JSON.stringify({ type: "list" }));
    expect(browser.jsonSends()).toEqual([expect.objectContaining({ type: "terminals" })]);
  });

  it("fails closed when the session or its user is gone (probe r1b)", async () => {
    // The delete committed: the session cascaded with the user row.
    terminalBrowserHub.revokeTerminalAccessForUser("user-id");
    const gone = new FakeSocket();
    db.session.findUnique.mockResolvedValueOnce(null);
    await admitBrowserConnection({ socket: gone, userId: "user-id", sessionId: "session-id" });
    expect(gone.closes).toEqual([{ code: 4401, reason: "session_expired" }]);
    expect(registered(gone)).toBe(false);
    db.node.findMany.mockResolvedValue([device("one")]);
    await terminalBrowserHub.handleText(gone, JSON.stringify({ type: "list" }));
    expect(gone.sends).toHaveLength(0);

    const banned = new FakeSocket();
    db.session.findUnique.mockResolvedValueOnce(admissionRow({ banned: true }));
    await admitBrowserConnection({ socket: banned, userId: "user-id", sessionId: "session-id" });
    expect(banned.closes).toEqual([{ code: 4401, reason: "user_deletion_pending" }]);

    const foreign = new FakeSocket();
    db.session.findUnique.mockResolvedValueOnce({ ...admissionRow(), userId: "someone-else" });
    await admitBrowserConnection({ socket: foreign, userId: "user-id", sessionId: "session-id" });
    expect(foreign.closes).toEqual([{ code: 4401, reason: "session_expired" }]);
  });

  it("answers a list sent while admission is pending, after admission (ADMIT-WINDOW)", async () => {
    const browser = new FakeSocket();
    const read = deferredAdmissionRead();
    const admission = admitBrowserConnection({
      socket: browser,
      userId: "user-id",
      sessionId: "session-id",
    });
    db.node.findMany.mockResolvedValue([device("one")]);
    const listed = terminalBrowserHub.handleText(
      browser,
      JSON.stringify({ type: "list", requestId: "on-open" }),
    );
    // Nothing runs, and nothing is pushed, before admission.
    terminalBrowserHub.onTerminalEvent({ type: "list_changed", userId: "user-id" });
    await Promise.resolve();
    await Promise.resolve();
    expect(browser.sends).toHaveLength(0);
    read.resolve(admissionRow());
    await admission;
    await listed;
    expect(browser.jsonSends()).toEqual([
      expect.objectContaining({ type: "terminals", requestId: "on-open" }),
    ]);
    expect(browser.closes).toEqual([]);
  });

  it("closes the socket when the admission read fails, and answers no queued frame", async () => {
    const browser = new FakeSocket();
    const read = deferredAdmissionRead();
    const admission = admitBrowserConnection({
      socket: browser,
      userId: "user-id",
      sessionId: "session-id",
    });
    const listed = terminalBrowserHub.handleText(browser, JSON.stringify({ type: "list" }));
    read.reject(new Error("db down"));
    await expect(admission).rejects.toMatchObject({ message: "db down" });
    await listed;
    expect(browser.closes).toEqual([{ code: 1011, reason: "admission_failed" }]);
    expect(registered(browser)).toBe(false);
    expect(browser.sends).toHaveLength(0);
  });

  it("never registers a socket that closed during its admission read", async () => {
    const dead = new FakeSocket();
    const read = deferredAdmissionRead();
    const admission = admitBrowserConnection({ socket: dead, userId: "user-id", sessionId: "s" });
    dead.readyState = 3;
    terminalBrowserHub.handleClose(dead);
    read.resolve(admissionRow());
    await admission;
    expect(registered(dead)).toBe(false);

    // Closed without a close event reaching the hub yet: still not admitted.
    const silent = new FakeSocket();
    const silentRead = deferredAdmissionRead();
    const silentAdmission = admitBrowserConnection({
      socket: silent,
      userId: "user-id",
      sessionId: "s",
    });
    silent.readyState = 3;
    silentRead.resolve(admissionRow());
    await silentAdmission;
    expect(registered(silent)).toBe(false);
  });

  it("refuses terminal input on a pending socket with 1008, never silently", async () => {
    const browser = new FakeSocket();
    const read = deferredAdmissionRead();
    const admission = admitBrowserConnection({
      socket: browser,
      userId: "user-id",
      sessionId: "session-id",
    });
    terminalBrowserHub.handleBinary(
      browser,
      encodeRelayBinaryFrame(
        { type: "term.sealed", terminalId: Buffer.alloc(16, 1).toString("base64url"), seq: 1 },
        new Uint8Array([1]),
      ),
    );
    expect(browser.closes).toEqual([{ code: 1008, reason: "not_admitted" }]);
    read.resolve(admissionRow());
    await admission;
    expect(registered(browser)).toBe(false);
  });

  it("closes pending and admitted sockets an admin impersonates through at the admin's mark (IMP-MARK)", async () => {
    const admitted = new FakeSocket();
    terminalBrowserHub.accept({
      socket: admitted,
      userId: "user-id",
      sessionId: "impersonation",
      impersonatedBy: "admin-id",
    });
    const own = attachBrowser();

    terminalBrowserHub.revokeTerminalAccessForUser("admin-id");
    expect(admitted.closes).toEqual([{ code: 4401, reason: "user_deletion_pending" }]);
    // The impersonated user's own session is not the admin's.
    expect(own.closes).toEqual([]);
    expect(registered(admitted)).toBe(false);
    expect(registered(own)).toBe(true);
  });

  it("never admits a socket an admin impersonates through, without reading the session", async () => {
    const socket = new FakeSocket();
    db.session.findUnique.mockClear();
    await admitBrowserConnection({
      socket,
      userId: "user-id",
      sessionId: "impersonation",
      impersonatedBy: "admin-id",
    });
    expect(socket.closes).toEqual([{ code: 4403, reason: "impersonating" }]);
    expect(registered(socket)).toBe(false);
    expect(db.session.findUnique).not.toHaveBeenCalled();
  });

  // Shutdown sets the drain flag and closes every browser socket in one turn
  // (closeBrowserSockets). An upgrade whose middleware passed the drain check
  // before that opens after closeAll() already ran: it must be closed, not
  // registered for the rest of the process.
  it("closes a browser terminal socket that opens after the shutdown closed every socket", async () => {
    limiterState.fail = false;
    let releaseSession: (value: unknown) => void = () => undefined;
    sessions.getSession.mockReturnValueOnce(
      new Promise((resolve) => {
        releaseSession = resolve;
      }),
    );
    const upgrade = middlewareApp().request("/api/dashboard/terminal/ws?expectedUser=user-id", {
      headers: { upgrade: "websocket", cookie: "session=ok", origin: "https://proxy.example.com" },
    });
    // The middleware passed the drain check and waits on the session lookup.
    await vi.waitFor(() => expect(sessions.getSession).toHaveBeenCalledTimes(1));
    const admitted = attachBrowser();
    // closeBrowserSockets runs now.
    relaySessionManager.beginDrain();
    terminalBrowserHub.closeAll();
    expect(admitted.closes).toEqual([{ code: 1001, reason: "shutdown" }]);
    releaseSession(browserSession());
    expect((await upgrade).status).toBe(200);

    const socket = new FakeSocket();
    const ws = new WSContext<WebSocketLike>({
      get readyState() {
        return socket.readyState as 0 | 1 | 2 | 3;
      },
      send: (data) => socket.send(data as string | ArrayBuffer),
      close: (code, reason) => socket.close(code, reason),
    });
    const events = terminalSocketEvents({
      user: { id: "user-id" },
      session: { id: "session-id" },
    } as unknown as Session);
    const before = registrationCounts();
    events.onOpen?.(new Event("open"), ws);
    expect(socket.closes).toEqual([{ code: 1001, reason: "shutdown" }]);
    // onOpen registers a RelaySocket wrapper, not the raw socket, so assert on the hub's
    // maps: the refused registration must not be left behind.
    expect(registrationCounts()).toEqual(before);
    // Closed without an admission read: the database may already be released.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(db.session.findUnique).not.toHaveBeenCalled();
    events.onMessage?.(new MessageEvent("message", { data: '{"type":"list"}' }), ws);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(socket.sends).toHaveLength(0);
  });

  it("the upgrade's onOpen registers synchronously and admits through the admission read", async () => {
    const socket = new FakeSocket();
    const ws = new WSContext<WebSocketLike>({
      get readyState() {
        return socket.readyState as 0 | 1 | 2 | 3;
      },
      send: (data) => socket.send(data as string | ArrayBuffer),
      close: (code, reason) => socket.close(code, reason),
    });
    const events = terminalSocketEvents({
      user: { id: "user-id" },
      session: { id: "session-id", impersonatedBy: null },
    } as unknown as Session);
    const read = deferredAdmissionRead();
    events.onOpen?.(new Event("open"), ws);
    // Registered before the read resolved: the user's mark closes it.
    expect(db.session.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "session-id" } }),
    );
    db.node.findMany.mockResolvedValue([device("one")]);
    events.onMessage?.(new MessageEvent("message", { data: '{"type":"list"}' }), ws);
    terminalBrowserHub.revokeTerminalAccessForUser("user-id");
    expect(socket.closes).toEqual([{ code: 4401, reason: "user_deletion_pending" }]);
    read.resolve(admissionRow());
    await vi.waitFor(() => expect(db.session.findUnique).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(socket.sends).toHaveLength(0);

    // The ordinary path: onOpen, then a list answered after admission.
    const next = new FakeSocket();
    const nextWs = new WSContext<WebSocketLike>({
      get readyState() {
        return next.readyState as 0 | 1 | 2 | 3;
      },
      send: (data) => next.send(data as string | ArrayBuffer),
      close: (code, reason) => next.close(code, reason),
    });
    const nextEvents = terminalSocketEvents({
      user: { id: "user-id" },
      session: { id: "session-id" },
    } as unknown as Session);
    db.session.findUnique.mockResolvedValueOnce(admissionRow());
    nextEvents.onOpen?.(new Event("open"), nextWs);
    nextEvents.onMessage?.(new MessageEvent("message", { data: '{"type":"list"}' }), nextWs);
    await vi.waitFor(() =>
      expect(next.jsonSends()).toEqual([expect.objectContaining({ type: "terminals" })]),
    );
    nextEvents.onClose?.(new Event("close") as CloseEvent, nextWs);
  });

  it("pings an open terminal socket so an idle one survives proxy idle timeouts", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    try {
      const socket = new FakeSocket();
      let pong: (() => void) | undefined;
      const raw = {
        ping: vi.fn(),
        terminate: vi.fn(),
        on: (event: string, listener: () => void) => {
          if (event === "pong") pong = listener;
        },
      };
      const ws = new WSContext<WebSocketLike>({
        get readyState() {
          return socket.readyState as 0 | 1 | 2 | 3;
        },
        raw: raw as unknown as WebSocketLike,
        send: (data) => socket.send(data as string | ArrayBuffer),
        close: (code, reason) => socket.close(code, reason),
      });
      const events = terminalSocketEvents({
        user: { id: "user-id" },
        session: { id: "session-id" },
      } as unknown as Session);
      db.session.findUnique.mockResolvedValueOnce(admissionRow());
      events.onOpen?.(new Event("open"), ws);
      vi.advanceTimersByTime(TERMINAL_PING_INTERVAL_MS);
      expect(raw.ping).toHaveBeenCalledTimes(1);
      // Answered pings keep it open indefinitely.
      for (let tick = 0; tick < 4; tick += 1) {
        pong?.();
        vi.advanceTimersByTime(TERMINAL_PING_INTERVAL_MS);
      }
      expect(raw.terminate).not.toHaveBeenCalled();
      expect(raw.ping).toHaveBeenCalledTimes(5);
      // A peer that stops answering is terminated once the pong timeout passes.
      vi.advanceTimersByTime(TERMINAL_PONG_TIMEOUT_MS + TERMINAL_PING_INTERVAL_MS);
      expect(raw.terminate).toHaveBeenCalled();
      // Close stops the pings.
      events.onClose?.(new Event("close") as CloseEvent, ws);
      const pings = raw.ping.mock.calls.length;
      vi.advanceTimersByTime(TERMINAL_PING_INTERVAL_MS * 3);
      expect(raw.ping).toHaveBeenCalledTimes(pings);
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes a marked owner on the session recheck belt", async () => {
    const browser = attachBrowser();
    db.session.findUnique.mockResolvedValueOnce({
      ...admissionRow({ deletionRequestedAt: new Date(), twoFactorEnabled: true }),
      expiresAt: new Date(Date.now() + 60_000),
    });
    await terminalBrowserHub.recheckSessions(Date.now());
    expect(browser.closes).toEqual([{ code: 4401, reason: "user_deletion_pending" }]);
  });

  it("closes with 4401 when the browser session is gone or expired", async () => {
    const browser = attachBrowser();
    db.session.findUnique.mockResolvedValueOnce(null);
    await terminalBrowserHub.recheckSessions(Date.now());
    expect(browser.closes).toEqual([{ code: 4401, reason: "session_expired" }]);

    const expired = attachBrowser();
    db.session.findUnique.mockResolvedValueOnce({
      userId: "user-id",
      expiresAt: new Date("2020-01-01T00:00:00.000Z"),
    });
    await terminalBrowserHub.recheckSessions(Date.now());
    expect(expired.closes).toEqual([{ code: 4401, reason: "session_expired" }]);
  });

  it("closes an unenrolled viewer on recheck once two-factor becomes mandatory", async () => {
    const cli = await connectCli("one");
    const browser = attachBrowser();
    await open(browser, "one");
    expect(cli.jsonSends().some((message) => message.type === "term.open")).toBe(true);

    await terminalBrowserHub.recheckSessions(now.getTime());
    expect(browser.closes).toEqual([]);

    twoFactorPolicy.required.mockResolvedValue(true);
    await terminalBrowserHub.recheckSessions(now.getTime());
    expect(browser.closes).toEqual([{ code: 4401, reason: "two_factor_required" }]);
    expect(cli.jsonSends().some((message) => message.type === "term.detach")).toBe(true);
    expect(relaySessionManager.listTerminalsForUser("user-id")).toEqual([
      expect.objectContaining({ viewerAttached: false }),
    ]);
  });

  it("keeps an enrolled viewer when two-factor is mandatory", async () => {
    twoFactorPolicy.required.mockResolvedValue(true);
    db.session.findUnique.mockResolvedValue({
      userId: "user-id",
      expiresAt: new Date("2026-02-01T00:00:00.000Z"),
      user: { twoFactorEnabled: true },
    });
    const browser = attachBrowser();
    await terminalBrowserHub.recheckSessions(now.getTime());
    expect(browser.closes).toEqual([]);
  });

  it("does not start a terminal when the browser leaves during the device lookup", async () => {
    const cli = await connectCli("one");
    const browser = attachBrowser();
    let releaseLookup: (() => void) | undefined;
    const lookupStarted = new Promise<void>((started) => {
      db.node.findFirst.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseLookup = () => resolve(device("one"));
            started();
          }),
      );
    });
    const pending = open(browser, "one");
    await lookupStarted;
    browser.readyState = 3;
    terminalBrowserHub.handleClose(browser);
    releaseLookup?.();
    await pending;

    expect(cli.jsonSends().some((message) => message.type === "term.open")).toBe(false);
    expect(relaySessionManager.listTerminalsForUser("user-id")).toEqual([]);
    expect(relaySessionManager.terminalCounts("user-id", "one")).toMatchObject({
      user: 0,
      node: 0,
    });
  });

  it("reports offline for a disconnected CLI and not-found for a foreign terminal id", async () => {
    const browser = attachBrowser();
    await open(browser, "one");
    const offline = browser.jsonSends().filter((message) => message.type === "error");
    expect(offline.at(-1)).toMatchObject({ code: "offline" });
    expect(offline.at(-1)?.terminalId).toEqual(expect.any(String));

    const cli = await connectCli("one");
    const owner = attachBrowser();
    await open(owner, "one");
    const terminalId = cli.jsonSends().find((message) => message.type === "term.open")
      ?.terminalId as string;
    const stranger = new FakeSocket();
    terminalBrowserHub.accept({
      socket: stranger,
      userId: "other-user",
      sessionId: "session-id",
    });
    await terminalBrowserHub.handleText(
      stranger,
      JSON.stringify({
        type: "close",
        terminalId,
      }),
    );
    expect(stranger.jsonSends().at(-1)).toMatchObject({ type: "error", code: "not_found" });
    expect(JSON.stringify(stranger.jsonSends())).not.toContain("Desktop");
    expect(cli.jsonSends().some((message) => message.type === "term.close")).toBe(false);
  });

  it("confirms End session to the closing socket with `closed`, naming its request", async () => {
    const cli = await connectCli("one");
    const owner = attachBrowser();
    await open(owner, "one");
    const terminalId = cli.jsonSends().find((message) => message.type === "term.open")
      ?.terminalId as string;
    const closer = attachBrowser();
    await terminalBrowserHub.handleText(
      closer,
      JSON.stringify({ type: "close", terminalId, requestId: "close_1" }),
    );
    expect(cli.jsonSends().filter((message) => message.type === "term.close")).toEqual([
      { type: "term.close", terminalId },
    ]);
    expect(closer.jsonSends().at(-1)).toEqual({ type: "closed", terminalId, requestId: "close_1" });
    // A second close finds nothing: the terminal is gone from the relay at once.
    await terminalBrowserHub.handleText(
      closer,
      JSON.stringify({ type: "close", terminalId, requestId: "close_2" }),
    );
    expect(closer.jsonSends().at(-1)).toMatchObject({
      type: "error",
      code: "not_found",
      requestId: "close_2",
    });
    await terminalBrowserHub.handleText(closer, JSON.stringify({ type: "list", requestId: "l_1" }));
    expect(closer.jsonSends().at(-1)).toMatchObject({
      type: "terminals",
      requestId: "l_1",
      terminals: [],
    });
  });

  it("names the request in every direct refusal of an open, attach and auth", async () => {
    const browser = attachBrowser();
    const ghost = Buffer.alloc(16, 1).toString("base64url");
    const offline = attachBrowser();
    const frames = [
      {
        type: "open",
        requestId: "open_missing",
        ticket: ticketFor("missing"),
        cols: 80,
        rows: 24,
        publicKey: uncompressedKey(),
        nonce: nonce(),
      },
      {
        type: "attach",
        requestId: "attach_1",
        terminalId: ghost,
        publicKey: uncompressedKey(),
        nonce: nonce(),
      },
      { type: "auth", requestId: "auth_1", terminalId: ghost, signature: "abcd" },
      { type: "detach", requestId: "detach_1", terminalId: ghost },
    ];
    for (const frame of frames) {
      await terminalBrowserHub.handleText(browser, JSON.stringify(frame));
    }
    const errors = browser.jsonSends().filter((message) => message.type === "error");
    expect(errors.map((error) => ({ code: error.code, requestId: error.requestId }))).toEqual(
      frames.map((frame) => ({ code: "not_found", requestId: frame.requestId })),
    );
    // The open's refusal also names the terminal id its `opening` announced.
    const opening = browser.jsonSends().find((message) => message.type === "opening");
    expect(opening).toMatchObject({ requestId: "open_missing" });
    expect(errors[0]?.terminalId).toBe(opening?.terminalId);
    // An open to a known CLI that is not connected: `offline`, with the request.
    await terminalBrowserHub.handleText(
      offline,
      JSON.stringify({ ...frames[0], requestId: "open_offline", ticket: ticketFor("one") }),
    );
    expect(offline.jsonSends().at(-1)).toMatchObject({
      type: "error",
      code: "offline",
      requestId: "open_offline",
    });
  });

  it("clears the viewer on an opening terminal when the browser socket closes", async () => {
    const cli = await connectCli("one");
    const browser = attachBrowser();
    await open(browser, "one");
    // The opener waits for term.opened as a pending viewer.
    const termOpen = cli.jsonSends().find((message) => message.type === "term.open");
    expect(termOpen?.viewerId).toEqual(expect.any(String));
    terminalBrowserHub.handleClose(browser);
    expect(cli.jsonSends().some((message) => message.type === "term.detach")).toBe(true);
    expect(relaySessionManager.listTerminalsForUser("user-id")).toEqual([
      expect.objectContaining({ viewerAttached: false }),
    ]);
  });

  it("catches a throwing list without rejecting the socket handler", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    db.node.findMany.mockRejectedValue(new Error("SECRET_DB_MESSAGE"));
    const browser = attachBrowser();
    settleSocketHandler("browser text", terminalBrowserHub.handleText(browser, '{"type":"list"}'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(errorSpy).toHaveBeenCalled();
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("SECRET_DB_MESSAGE");
    expect(JSON.stringify(errorSpy.mock.calls)).toContain("Error");
    errorSpy.mockRestore();
  });

  it("rejects an oversized text frame on receipt without queueing it behind a stalled lookup", async () => {
    const browser = attachBrowser();
    let releaseList: (() => void) | undefined;
    db.node.findMany.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseList = () => resolve([]);
        }),
    );
    const stalled = terminalBrowserHub.handleText(browser, '{"type":"list"}');
    const oversized = `{"type":"list","pad":"${"x".repeat(64 * 1024)}"}`;
    const multiByte = `{"type":"list","pad":"${"\u00e9".repeat(33 * 1024)}"}`;
    await terminalBrowserHub.handleText(browser, oversized);
    await terminalBrowserHub.handleText(browser, multiByte);
    // Both errors arrive while the first frame is still waiting on the database.
    expect(browser.jsonSends()).toEqual([
      expect.objectContaining({ type: "error", code: "invalid" }),
      expect.objectContaining({ type: "error", code: "invalid" }),
    ]);
    releaseList?.();
    await stalled;
    expect(browser.jsonSends().map((message) => message.type)).toEqual([
      "error",
      "error",
      "terminals",
    ]);
    expect(db.node.findMany).toHaveBeenCalledTimes(1);
  });

  it("answers a text frame past the pending cap with rate_limited and keeps the socket (F2-08)", async () => {
    const browser = attachBrowser();
    let releaseList: (() => void) | undefined;
    const lookupStarted = new Promise<void>((started) => {
      db.node.findMany.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            releaseList = () => resolve([]);
            started();
          }),
      );
    });
    const accepted = [terminalBrowserHub.handleText(browser, '{"type":"list","requestId":"l_0"}')];
    await lookupStarted;
    for (let index = 1; index < TERMINAL_BROWSER_TEXT_PENDING_LIMIT; index += 1) {
      accepted.push(
        terminalBrowserHub.handleText(browser, `{"type":"list","requestId":"l_${index}"}`),
      );
    }
    await terminalBrowserHub.handleText(browser, '{"type":"list","requestId":"over"}');
    // Refused unread and answered at once, while the accepted frames wait.
    expect(browser.jsonSends()).toEqual([
      expect.objectContaining({ type: "error", code: "rate_limited", requestId: "over" }),
    ]);
    expect(browser.closes).toEqual([]);
    releaseList?.();
    await Promise.all(accepted);
    const answered = browser
      .jsonSends()
      .filter((message) => message.type === "terminals")
      .map((message) => message.requestId);
    expect(answered).toEqual(
      Array.from({ length: TERMINAL_BROWSER_TEXT_PENDING_LIMIT }, (_, index) => `l_${index}`),
    );
    expect(browser.closes).toEqual([]);
  });

  it("a frame refused at the pending cap consumes no rate-window slot (F2-08)", async () => {
    const browser = attachBrowser();
    db.node.findMany.mockResolvedValue([]);
    // Freeze time so the rate window can be filled and then aged out
    // deterministically: the pending cap counts frames, the rate window
    // counts stamps in the last TERMINAL_BROWSER_JSON_WINDOW_MS.
    // The hub's rate windows run on the monotonic clock (PACE-CLK-SRV).
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      // One stalled lookup; the frames behind it pile up as pending.
      let release: (() => void) | undefined;
      db.node.findMany.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve([]);
          }),
      );
      // Fill the pending cap with frames that are each spaced past the rate
      // window, so every one takes a fresh rate slot and the window holds
      // only the most recent stamp.
      const accepted: Array<Promise<void>> = [];
      for (let index = 0; index < TERMINAL_BROWSER_TEXT_PENDING_LIMIT; index += 1) {
        if (index > 0) vi.advanceTimersByTime(TERMINAL_BROWSER_JSON_WINDOW_MS + 1);
        accepted.push(
          terminalBrowserHub.handleText(browser, `{"type":"list","requestId":"s_${index}"}`),
        );
      }
      vi.advanceTimersByTime(TERMINAL_BROWSER_JSON_WINDOW_MS + 1);
      // The pending cap is now full and the rate window has aged out. Send a
      // frame plus a burst: all are refused at the cap, and none of them may
      // record a rate stamp (the cap check runs before the rate window).
      const refusals = ["cap"];
      await terminalBrowserHub.handleText(browser, '{"type":"list","requestId":"cap"}');
      for (let index = 0; index < TERMINAL_BROWSER_JSON_LIMIT + 1; index += 1) {
        refusals.push(`after_${index}`);
        await terminalBrowserHub.handleText(
          browser,
          `{"type":"list","requestId":"after_${index}"}`,
        );
      }
      expect(
        browser
          .jsonSends()
          .filter((message) => message.code === "rate_limited")
          .map((message) => message.requestId),
      ).toEqual(refusals);
      // The window is still aged out: a burst of cap refusals that each spent
      // a slot would leave it full and refuse the next frame by rate.
      release?.();
      await Promise.all(accepted);
      await terminalBrowserHub.handleText(browser, '{"type":"list","requestId":"free"}');
      const answered = browser
        .jsonSends()
        .filter((message) => message.type === "terminals")
        .map((message) => message.requestId);
      expect(answered).toContain("free");
      // The accepted frame past the pre-fill still ran.
      expect(answered).toContain(`s_${TERMINAL_BROWSER_TEXT_PENDING_LIMIT - 1}`);
      expect(browser.closes).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  /** Opens a terminal from `browser` on `cli` and lets the CLI spawn it. */
  async function openLive(browser: FakeSocket, cli: FakeSocket, cliDeviceId: string) {
    await open(browser, cliDeviceId);
    const termOpen = cli
      .jsonSends()
      .filter((message) => message.type === "term.open")
      .at(-1);
    const terminalId = termOpen?.terminalId as string;
    await relaySessionManager.handleTextFrame(
      cli,
      JSON.stringify({
        type: "term.opened",
        terminalId,
        viewerId: termOpen?.viewerId,
        cliNonce: nonce(),
      }),
    );
    return terminalId;
  }

  /** Holds the browser's text queue on one stalled list lookup. */
  async function stallQueue(browser: FakeSocket) {
    let release: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      db.node.findMany.mockImplementationOnce(
        () =>
          new Promise((settle) => {
            release = () => settle([]);
            resolve();
          }),
      );
    });
    const stalled = terminalBrowserHub.handleText(browser, '{"type":"list","requestId":"stall"}');
    await started;
    return { stalled, release: () => release?.() };
  }

  it("never drops a detach refused at the pending cap: it runs in order and releases the viewer (DETACH-1)", async () => {
    const cli = await connectCli("one");
    const browser = attachBrowser();
    // The open's rate slot ages out, so only the pending cap refuses below.
    vi.useFakeTimers({ toFake: ["performance"] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const terminalId = await openLive(browser, cli, "one");
    vi.advanceTimersByTime(TERMINAL_BROWSER_JSON_WINDOW_MS);
    expect(relaySessionManager.listTerminalsForUser("user-id")).toEqual([
      expect.objectContaining({ terminalId, viewerAttached: true }),
    ]);
    const { stalled, release } = await stallQueue(browser);
    const accepted: Array<Promise<void>> = [stalled];
    for (let index = 1; index < TERMINAL_BROWSER_TEXT_PENDING_LIMIT; index += 1) {
      accepted.push(
        terminalBrowserHub.handleText(browser, `{"type":"list","requestId":"l_${index}"}`),
      );
    }
    // A list past the cap is still refused ...
    await terminalBrowserHub.handleText(browser, '{"type":"list","requestId":"over"}');
    // ... but a detach past the cap is queued behind the accepted frames.
    const detach = terminalBrowserHub.handleText(
      browser,
      JSON.stringify({ type: "detach", terminalId, requestId: "bye" }),
    );
    const refused = () =>
      browser
        .jsonSends()
        .filter((message) => message.code === "rate_limited")
        .map((message) => message.requestId);
    expect(refused()).toEqual(["over"]);
    release();
    await Promise.all([...accepted, detach]);
    expect(refused()).toEqual(["over"]);
    const answers = browser
      .jsonSends()
      .filter((message) => message.type === "terminals" || message.type === "detached");
    expect(answers.at(-1)).toEqual({
      type: "detached",
      terminalId,
      reason: "self",
      requestId: "bye",
    });
    expect(cli.jsonSends().some((message) => message.type === "term.detach")).toBe(true);
    expect(relaySessionManager.listTerminalsForUser("user-id")).toEqual([
      expect.objectContaining({ terminalId, viewerAttached: false }),
    ]);
  });

  it("runs a detach past a spent rate window without taking a slot (DETACH-1)", async () => {
    const cli = await connectCli("one");
    const browser = attachBrowser();
    const terminalId = await openLive(browser, cli, "one");
    db.node.findMany.mockResolvedValue([]);
    // `open` took one slot; spend the rest of the window.
    for (let index = 1; index < TERMINAL_BROWSER_JSON_LIMIT; index += 1) {
      await terminalBrowserHub.handleText(browser, '{"type":"list"}');
    }
    await terminalBrowserHub.handleText(browser, '{"type":"list","requestId":"late"}');
    await terminalBrowserHub.handleText(
      browser,
      JSON.stringify({ type: "detach", terminalId, requestId: "bye" }),
    );
    const sends = browser.jsonSends();
    expect(sends.filter((message) => message.code === "rate_limited")).toEqual([
      expect.objectContaining({ requestId: "late" }),
    ]);
    expect(sends.at(-1)).toMatchObject({ type: "detached", terminalId, requestId: "bye" });
    expect(relaySessionManager.listTerminalsForUser("user-id")).toEqual([
      expect.objectContaining({ terminalId, viewerAttached: false }),
    ]);
    // A malformed "detach" is not exempt: it is refused like any other frame.
    await terminalBrowserHub.handleText(
      browser,
      JSON.stringify({ type: "detach", terminalId: "nope", requestId: "bad" }),
    );
    expect(browser.jsonSends().at(-1)).toMatchObject({
      type: "error",
      code: "rate_limited",
      requestId: "bad",
    });
  });

  it("bounds the detaches queued past the cap per socket (DETACH-1)", async () => {
    const browser = attachBrowser();
    const { stalled, release } = await stallQueue(browser);
    const accepted: Array<Promise<void>> = [stalled];
    for (let index = 1; index < TERMINAL_BROWSER_TEXT_PENDING_LIMIT; index += 1) {
      accepted.push(terminalBrowserHub.handleText(browser, '{"type":"list"}'));
    }
    const terminalId = Buffer.alloc(16, 1).toString("base64url");
    for (let index = 0; index < 64; index += 1) {
      accepted.push(
        terminalBrowserHub.handleText(
          browser,
          JSON.stringify({ type: "detach", terminalId, requestId: `d_${index}` }),
        ),
      );
    }
    await terminalBrowserHub.handleText(
      browser,
      JSON.stringify({ type: "detach", terminalId, requestId: "d_over" }),
    );
    expect(browser.jsonSends()).toEqual([
      expect.objectContaining({ code: "rate_limited", requestId: "d_over" }),
    ]);
    release();
    await Promise.all(accepted);
    // Every queued detach was answered (not_found: this socket held no viewer).
    const answered = browser
      .jsonSends()
      .filter((message) => message.code === "not_found")
      .map((message) => message.requestId);
    expect(answered).toHaveLength(64);
  });

  it("paces on the monotonic clock: a wall-clock jump neither resets nor fills a window (PACE-CLK-SRV)", async () => {
    const browser = attachBrowser();
    db.node.findMany.mockResolvedValue([]);
    vi.useFakeTimers({ toFake: ["Date", "performance"] });
    try {
      for (let index = 0; index < TERMINAL_BROWSER_JSON_LIMIT; index += 1) {
        await terminalBrowserHub.handleText(browser, '{"type":"list"}');
      }
      // The wall clock jumps a day ahead: the window must stay full.
      vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1000);
      await terminalBrowserHub.handleText(browser, '{"type":"list","requestId":"jump"}');
      expect(browser.jsonSends().at(-1)).toMatchObject({
        code: "rate_limited",
        requestId: "jump",
      });
      // The wall clock jumps back: once the window really passed, frames flow.
      vi.setSystemTime(Date.now() - 48 * 60 * 60 * 1000);
      vi.advanceTimersByTime(TERMINAL_BROWSER_JSON_WINDOW_MS);
      await terminalBrowserHub.handleText(browser, '{"type":"list","requestId":"later"}');
      expect(browser.jsonSends().at(-1)).toMatchObject({
        type: "terminals",
        requestId: "later",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("closes a browser socket backed up past the JSON send limit and releases its viewers (CI-1)", async () => {
    const cli = await connectCli("one");
    const browser = attachBrowser();
    const terminalId = await openLive(browser, cli, "one");
    const before = browser.sends.length;
    browser.bufferedAmount = 8 * 1024 * 1024 + 1;
    db.node.findMany.mockResolvedValue([device("one")]);
    await terminalBrowserHub.handleText(browser, '{"type":"list","requestId":"slow"}');
    // Nothing more was written to the backed-up socket; it is closed instead.
    expect(browser.sends.length).toBe(before);
    expect(browser.closes).toEqual([{ code: 1013, reason: "slow_consumer" }]);
    await Promise.resolve();
    expect(cli.jsonSends().some((message) => message.type === "term.detach")).toBe(true);
    expect(cli.jsonSends().some((message) => message.type === "term.close")).toBe(false);
    expect(relaySessionManager.listTerminalsForUser("user-id")).toEqual([
      expect.objectContaining({ terminalId, viewerAttached: false }),
    ]);
    // Forgotten: later frames of that socket are ignored.
    await terminalBrowserHub.handleText(browser, '{"type":"list"}');
    expect(browser.sends.length).toBe(before);
  });

  it("keeps sending to a socket below the JSON send limit (CI-1)", async () => {
    const browser = attachBrowser();
    browser.bufferedAmount = 8 * 1024 * 1024;
    db.node.findMany.mockResolvedValue([]);
    await terminalBrowserHub.handleText(browser, '{"type":"list","requestId":"ok"}');
    expect(browser.closes).toEqual([]);
    expect(browser.jsonSends().at(-1)).toMatchObject({ type: "terminals", requestId: "ok" });
  });

  it("releases viewers attached through a replaced CLI connection and pushes a fresh list (R-12-1)", async () => {
    const oldCli = await connectCli("one");
    const browser = attachBrowser();
    const other = attachBrowser();
    const terminalId = await openLive(browser, oldCli, "one");
    db.node.findMany.mockResolvedValue([device("one")]);
    const replacement = await connectCli("one");
    expect(oldCli.closes).toEqual([{ code: 1000, reason: "replaced" }]);
    expect(browser.jsonSends()).toContainEqual({ type: "exit", terminalId });
    expect(relaySessionManager.listTerminalsForUser("user-id")).toEqual([]);
    // The owner's tabs hear about it without asking.
    await vi.waitFor(() => {
      for (const socket of [browser, other]) {
        expect(socket.jsonSends().some((m) => m.type === "terminals" && m.pushed)).toBe(true);
      }
    });
    const pushed = other.jsonSends().find((m) => m.type === "terminals" && m.pushed);
    expect(pushed?.terminals).toEqual([]);
    // The released socket holds nothing on the new connection.
    await terminalBrowserHub.handleText(
      browser,
      JSON.stringify({ type: "detach", terminalId, requestId: "gone" }),
    );
    expect(browser.jsonSends().at(-1)).toMatchObject({ code: "not_found", requestId: "gone" });
    expect(replacement.jsonSends().some((m) => m.type === "term.detach")).toBe(false);
  });

  describe("over a real loopback WebSocket (F2-08)", () => {
    type Loopback = Awaited<ReturnType<typeof loopback>>;
    let current: Loopback | undefined;

    afterEach(async () => {
      await current?.dispose();
      current = undefined;
    });

    /**
     * A `ws` server whose connection runs through the real hub (admitted like
     * a production socket after its admission read) and a `ws` client.
     */
    async function loopback() {
      const { WebSocket, WebSocketServer } = await import("ws");
      const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await once(server, "listening");
      const address = server.address();
      if (typeof address !== "object" || address === null) throw new Error("no port");
      const connection = once(server, "connection");
      const client = new WebSocket(`ws://127.0.0.1:${address.port}`, { perMessageDeflate: false });
      const [socket] = (await connection) as [InstanceType<typeof WebSocket>];
      await once(client, "open");
      const answers: Array<{ type: string; code?: string; requestId?: string }> = [];
      client.on("message", (data, isBinary) => {
        if (!isBinary) answers.push(JSON.parse(data.toString()));
      });
      const closes: Array<{ code: number; reason: string }> = [];
      client.on("close", (code, reason) => closes.push({ code, reason: reason.toString() }));
      let received = 0;
      socket.on("message", (data, isBinary) => {
        if (isBinary) return;
        received += 1;
        void terminalBrowserHub.handleText(socket, data.toString());
      });
      db.session.findUnique.mockResolvedValueOnce({
        userId: "user-id",
        expiresAt: new Date(Date.now() + 60_000),
        user: { deletionRequestedAt: null, banned: false, banExpires: null },
      });
      await admitBrowserConnection({ socket, userId: "user-id", sessionId: "session-id" });
      return {
        answers,
        closes,
        received: () => received,
        /** Sends every frame in one write, so they arrive as one delivery. */
        burst(frames: string[]) {
          const transport = (client as unknown as { _socket: import("node:net").Socket })._socket;
          transport.cork();
          for (const frame of frames) client.send(frame);
          transport.uncork();
        },
        dispose: async () => {
          client.terminate();
          for (const peer of server.clients) peer.terminate();
          await new Promise((resolve) => server.close(resolve));
        },
      };
    }

    async function until(condition: () => boolean, timeoutMs = 5_000) {
      const started = Date.now();
      while (!condition()) {
        if (Date.now() - started > timeoutMs) throw new Error("timed out");
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }

    function stallFirstList() {
      let release: (() => void) | undefined;
      db.node.findMany.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve([]);
          }),
      );
      return () => release?.();
    }

    it("answers the browser's whole per-window budget sent in one delivery and stays open", async () => {
      current = await loopback();
      const peer = current;
      expect(TERMINAL_BROWSER_JSON_BUDGET).toBeLessThanOrEqual(TERMINAL_BROWSER_TEXT_PENDING_LIMIT);
      // The first lookup stalls, so every frame of the burst is pending at
      // once: the worst case for any split of the burst into reads.
      const release = stallFirstList();
      const ids = Array.from({ length: TERMINAL_BROWSER_JSON_BUDGET }, (_, index) => `b_${index}`);
      try {
        peer.burst(ids.map((requestId) => JSON.stringify({ type: "list", requestId })));
        await until(() => peer.received() === ids.length || peer.closes.length > 0);
      } finally {
        release();
      }
      await until(() => peer.answers.length === ids.length || peer.closes.length > 0);
      expect(peer.closes).toEqual([]);
      expect(peer.answers.map((message) => message.requestId)).toEqual(ids);
      expect(peer.answers.every((message) => message.type === "terminals")).toBe(true);
      expect(peer.closes).toEqual([]);
    });

    it("answers every frame of a non-conforming burst, refusing only the excess", async () => {
      current = await loopback();
      const peer = current;
      const release = stallFirstList();
      const total = TERMINAL_BROWSER_TEXT_PENDING_LIMIT + 5;
      const ids = Array.from({ length: total }, (_, index) => `n_${index}`);
      try {
        peer.burst(ids.map((requestId) => JSON.stringify({ type: "list", requestId })));
        await until(() => peer.received() === total || peer.closes.length > 0);
      } finally {
        release();
      }
      await until(() => peer.answers.length === total || peer.closes.length > 0);
      expect(peer.closes).toEqual([]);
      const byId = new Map(peer.answers.map((message) => [message.requestId, message]));
      expect([...byId.keys()].sort()).toEqual([...ids].sort());
      const refused = ids.filter((id) => byId.get(id)?.type === "error");
      expect(refused).toEqual(ids.slice(TERMINAL_BROWSER_TEXT_PENDING_LIMIT));
      expect(refused.every((id) => byId.get(id)?.code === "rate_limited")).toBe(true);
      expect(
        ids
          .slice(0, TERMINAL_BROWSER_TEXT_PENDING_LIMIT)
          .every((id) => byId.get(id)?.type === "terminals"),
      ).toBe(true);
      expect(peer.closes).toEqual([]);
    });
  });

  it("keeps order for accepted frames and frees queue slots as they finish", async () => {
    const browser = attachBrowser();
    for (let round = 0; round < 2; round += 1) {
      await Promise.all(
        Array.from({ length: 8 }, () => terminalBrowserHub.handleText(browser, '{"type":"list"}')),
      );
    }
    expect(browser.closes).toEqual([]);
    expect(browser.jsonSends().filter((message) => message.type === "terminals")).toHaveLength(16);
  });

  describe("CLI viewers", () => {
    type Json = Record<string, unknown>;

    function binaryFrames(socket: FakeSocket) {
      return socket.sends
        .filter((send): send is ArrayBuffer => typeof send !== "string")
        .map((send) => {
          // Server → node metadata, as the node reads it.
          const length = new DataView(send).getUint32(0, false);
          return JSON.parse(new TextDecoder().decode(new Uint8Array(send, 4, length))) as Json;
        });
    }

    async function send(browser: FakeSocket, message: Json) {
      await terminalBrowserHub.handleText(browser, JSON.stringify(message));
    }

    async function cliSays(cli: FakeSocket, message: Json) {
      await relaySessionManager.handleTextFrame(cli, JSON.stringify(message));
    }

    /** Browser A opens on a 2.5 CLI; the CLI spawns. */
    async function openShared(features?: CliFeatures) {
      const cli = await connectCli("one", "identified", features);
      const a = attachBrowser();
      await open(a, "one");
      const opening = a.jsonSends().find((message) => message.type === "opening");
      const termOpen = cli.jsonSends().find((message) => message.type === "term.open");
      const terminalId = termOpen?.terminalId as string;
      expect(opening).toEqual({ type: "opening", terminalId, viewerId: termOpen?.viewerId });
      const aViewer = termOpen?.viewerId as string;
      await cliSays(cli, { type: "term.opened", terminalId, viewerId: aViewer, cliNonce: nonce() });
      return { cli, a, terminalId, aViewer };
    }

    async function join(cli: FakeSocket, terminalId: string, approve = true) {
      const browser = attachBrowser();
      await send(browser, {
        type: "attach",
        terminalId,
        publicKey: uncompressedKey(),
        nonce: nonce(),
      });
      const attaching = browser.jsonSends().find((message) => message.type === "attaching");
      const termAttach = cli.jsonSends().at(-1);
      expect(termAttach).toMatchObject({ type: "term.attach", terminalId });
      expect(attaching).toEqual({ type: "attaching", terminalId, viewerId: termAttach?.viewerId });
      const viewerId = termAttach?.viewerId as string;
      if (approve) {
        await cliSays(cli, { type: "term.attached", terminalId, viewerId, cliNonce: nonce() });
      }
      return { browser, viewerId };
    }

    it("lets two tabs view one terminal, with unicast and broadcast routing", async () => {
      const { cli, a, terminalId, aViewer } = await openShared();
      const { browser: b, viewerId: bViewer } = await join(cli, terminalId);
      expect(bViewer).not.toBe(aViewer);
      expect([...a.jsonSends(), ...b.jsonSends()].some((m) => m.type === "detached")).toBe(false);
      expect(a.jsonSends().at(-1)).toEqual({
        type: "viewers",
        terminalId,
        count: 2,
        writer: "you",
      });
      expect(b.jsonSends().at(-2)).toMatchObject({ type: "attached", terminalId });
      expect(b.jsonSends().at(-1)).toEqual({
        type: "viewers",
        terminalId,
        count: 2,
        writer: "other",
      });

      const body = new Uint8Array([4, 5]);
      relaySessionManager.handleBinaryFrame(
        cli,
        encodeRelayBinaryFrame(
          { type: "term.sealed", terminalId, seq: 1, viewerId: bViewer },
          body,
        ),
      );
      relaySessionManager.handleBinaryFrame(
        cli,
        encodeRelayBinaryFrame({ type: "term.sealed", terminalId, seq: 7, epoch: 2 }, body),
      );
      relaySessionManager.handleBinaryFrame(
        cli,
        encodeRelayBinaryFrame(
          {
            type: "term.sealed",
            terminalId,
            seq: 8,
            viewerId: Buffer.alloc(16, 1).toString("base64url"),
          },
          body,
        ),
      );
      expect(binaryFrames(a)).toEqual([{ type: "term.sealed", terminalId, seq: 7, epoch: 2 }]);
      expect(binaryFrames(b)).toEqual([
        { type: "term.sealed", terminalId, seq: 1 },
        { type: "term.sealed", terminalId, seq: 7, epoch: 2 },
      ]);

      db.node.findMany.mockResolvedValue([device("one")]);
      await send(b, { type: "list" });
      const listed = b.jsonSends().find((message) => message.type === "terminals");
      expect(listed?.clis).toEqual([
        expect.objectContaining({
          terminalViewers: true,
          slug: "one",
          publicKey: uncompressedKey(),
          identityPublicKey: testIdentity.publicKey,
          identitySignature: cliIdentity().signature,
        }),
      ]);
      expect(listed?.terminals).toEqual([
        expect.objectContaining({
          terminalId,
          viewerAttached: true,
          viewerCount: 2,
          attachedHere: true,
          writerHere: false,
        }),
      ]);
    });

    it("stamps the viewer id on input and refuses a browser-supplied viewer id", async () => {
      const { cli, terminalId } = await openShared();
      const { browser: b, viewerId: bViewer } = await join(cli, terminalId);
      terminalBrowserHub.handleBinary(
        b,
        encodeRelayBinaryFrame({ type: "term.sealed", terminalId, seq: 1 }, new Uint8Array([1])),
      );
      expect(binaryFrames(cli)).toEqual([
        { type: "term.sealed", terminalId, seq: 1, viewerId: bViewer },
      ]);
      terminalBrowserHub.handleBinary(
        b,
        encodeRelayBinaryFrame(
          { type: "term.sealed", terminalId, seq: 2, viewerId: bViewer },
          new Uint8Array([1]),
        ),
      );
      terminalBrowserHub.handleBinary(
        b,
        encodeRelayBinaryFrame(
          { type: "term.sealed", terminalId, seq: 3, epoch: 1 },
          new Uint8Array([1]),
        ),
      );
      expect(binaryFrames(cli)).toHaveLength(1);
      expect(b.jsonSends().filter((message) => message.code === "invalid")).toHaveLength(2);
    });

    it("reports CLI input drops to that viewer only and keeps the terminal", async () => {
      const { cli, a, terminalId } = await openShared();
      const { browser: b, viewerId: bViewer } = await join(cli, terminalId);
      await cliSays(cli, { type: "term.input_dropped", terminalId, viewerId: bViewer });
      await cliSays(cli, {
        type: "term.input_dropped",
        terminalId,
        viewerId: Buffer.alloc(16, 1).toString("base64url"),
      });
      const dropped = (socket: typeof a) =>
        socket.jsonSends().filter((message) => message.code === "input_dropped");
      expect(dropped(b)).toEqual([expect.objectContaining({ type: "error", terminalId })]);
      expect(dropped(a)).toEqual([]);
      expect(cli.jsonSends().some((message) => message.type === "term.close")).toBe(false);
      expect(relaySessionManager.listTerminalsForUser("user-id")).toEqual([
        expect.objectContaining({ terminalId, viewerCount: 2 }),
      ]);
    });

    it("detaches one tab on X, reports it, and forwards writer changes", async () => {
      const { cli, a, terminalId, aViewer } = await openShared();
      const { browser: b, viewerId: bViewer } = await join(cli, terminalId);
      await cliSays(cli, { type: "term.writer", terminalId, viewerId: bViewer });
      expect(a.jsonSends().at(-1)).toEqual({
        type: "viewers",
        terminalId,
        count: 2,
        writer: "other",
      });
      expect(b.jsonSends().at(-1)).toEqual({
        type: "viewers",
        terminalId,
        count: 2,
        writer: "you",
      });

      await send(b, { type: "detach", terminalId });
      expect(b.jsonSends().at(-1)).toEqual({ type: "detached", terminalId, reason: "self" });
      expect(cli.jsonSends().at(-1)).toEqual({
        type: "term.detach",
        terminalId,
        viewerId: bViewer,
      });
      expect(a.jsonSends().at(-1)).toEqual({
        type: "viewers",
        terminalId,
        count: 1,
        writer: "none",
      });
      expect(cli.jsonSends().some((message) => message.type === "term.close")).toBe(false);

      await send(b, { type: "detach", terminalId });
      expect(b.jsonSends().at(-1)).toMatchObject({ type: "error", code: "not_found" });

      // Closing the last tab leaves the shell running for a later attach.
      terminalBrowserHub.handleClose(a);
      expect(cli.jsonSends().at(-1)).toEqual({
        type: "term.detach",
        terminalId,
        viewerId: aViewer,
      });
      expect(relaySessionManager.listTerminalsForUser("user-id")).toEqual([
        expect.objectContaining({ terminalId, viewerCount: 0, viewerAttached: false }),
      ]);
    });

    it("detaches only the slow tab when its buffer passes 4 MiB", async () => {
      const { cli, a, terminalId, aViewer } = await openShared();
      const { browser: b } = await join(cli, terminalId);
      a.bufferedAmount = 4 * 1024 * 1024 + 1;
      relaySessionManager.handleBinaryFrame(
        cli,
        encodeRelayBinaryFrame(
          { type: "term.sealed", terminalId, seq: 1, epoch: 1 },
          new Uint8Array([1]),
        ),
      );
      expect(a.jsonSends().at(-1)).toEqual({ type: "detached", terminalId, reason: "slow" });
      expect(binaryFrames(a)).toEqual([]);
      expect(binaryFrames(b)).toEqual([{ type: "term.sealed", terminalId, seq: 1, epoch: 1 }]);
      expect(cli.jsonSends().at(-1)).toEqual({
        type: "term.detach",
        terminalId,
        viewerId: aViewer,
      });
      expect(b.jsonSends().at(-1)).toEqual({
        type: "viewers",
        terminalId,
        count: 1,
        writer: "none",
      });

      relaySessionManager.handleBinaryFrame(
        cli,
        encodeRelayBinaryFrame(
          { type: "term.sealed", terminalId, seq: 2, epoch: 2 },
          new Uint8Array([1]),
        ),
      );
      expect(binaryFrames(b)).toHaveLength(2);
      expect(a.jsonSends().filter((message) => message.type === "detached")).toHaveLength(1);
    });

    it("approves tabs independently and sends exit to every viewer", async () => {
      const { cli, a, terminalId } = await openShared({ terminalApproval: true });
      const { browser: b, viewerId: bViewer } = await join(cli, terminalId, false);
      const { browser: c, viewerId: cViewer } = await join(cli, terminalId, false);
      await cliSays(cli, {
        type: "term.pending",
        terminalId,
        viewerId: bViewer,
        cliNonce: nonce(),
        approvalCode: "ABCDEFGH",
      });
      await cliSays(cli, {
        type: "term.pending",
        terminalId,
        viewerId: cViewer,
        cliNonce: nonce(),
      });
      expect(b.jsonSends().filter((message) => message.type === "pending")).toEqual([
        expect.objectContaining({ approvalCode: "ABCDEFGH" }),
      ]);
      expect(c.jsonSends().filter((message) => message.type === "pending")).toHaveLength(1);
      expect(a.jsonSends().some((message) => message.type === "pending")).toBe(false);

      await send(c, { type: "auth", terminalId, signature: "c2lnbmF0dXJl" });
      expect(cli.jsonSends().at(-1)).toEqual({
        type: "term.auth",
        terminalId,
        viewerId: cViewer,
        signature: "c2lnbmF0dXJl",
      });
      await cliSays(cli, {
        type: "term.attached",
        terminalId,
        viewerId: cViewer,
        cliNonce: nonce(),
      });
      await cliSays(cli, {
        type: "term.rejected",
        terminalId,
        viewerId: bViewer,
        reason: "denied",
      });
      expect(b.jsonSends().at(-1)).toEqual({ type: "rejected", terminalId, reason: "denied" });
      expect(c.jsonSends().some((message) => message.type === "rejected")).toBe(false);
      expect(a.jsonSends().some((message) => message.type === "rejected")).toBe(false);

      await cliSays(cli, { type: "term.exit", terminalId, exitCode: 0 });
      expect(a.jsonSends().at(-1)).toEqual({ type: "exit", terminalId, exitCode: 0 });
      expect(c.jsonSends().at(-1)).toEqual({ type: "exit", terminalId, exitCode: 0 });
      expect(b.jsonSends().some((message) => message.type === "exit")).toBe(false);
    });

    it("refuses a ninth viewer with limit", async () => {
      const { cli, terminalId } = await openShared({ terminalApproval: true });
      for (let index = 0; index < 7; index += 1) await join(cli, terminalId, false);
      const ninth = attachBrowser();
      await send(ninth, {
        type: "attach",
        terminalId,
        publicKey: uncompressedKey(),
        nonce: nonce(),
      });
      expect(ninth.jsonSends().at(-1)).toMatchObject({ type: "error", code: "limit", terminalId });
      expect(cli.jsonSends().filter((message) => message.type === "term.attach")).toHaveLength(7);
    });

    it("caps input per terminal across every tab", async () => {
      const { cli, a, terminalId } = await openShared();
      const { browser: b } = await join(cli, terminalId);
      const { browser: c } = await join(cli, terminalId);
      let seq = 0;
      for (const browser of [a, b, c]) {
        for (let index = 0; index < 250; index += 1) {
          seq += 1;
          terminalBrowserHub.handleBinary(
            browser,
            encodeRelayBinaryFrame({ type: "term.sealed", terminalId, seq }, new Uint8Array([1])),
          );
        }
      }
      expect(binaryFrames(cli)).toHaveLength(600);
      expect(a.jsonSends().some((message) => message.code === "input_dropped")).toBe(false);
      expect(c.jsonSends().filter((message) => message.code === "input_dropped")).toHaveLength(1);
    });
  });
});
