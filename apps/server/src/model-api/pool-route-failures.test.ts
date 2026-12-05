/**
 * Pool route failures: a request only an adapted member could serve, but
 * that the strict adapter cannot translate, fails closed with a 400 naming the feature; and a
 * member that answers 5xx leaves its error message on the request row.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset } from "vitest-mock-extended";
import type { PrismaClient } from "../../../../packages/db/prisma/generated/client";

vi.mock("@ws-model-proxy/env/server", () => ({
  env: new Proxy({} as Record<string, unknown>, {
    get: (_target, key) =>
      key === "WMP_PUBLIC_PROVIDER_EGRESS_ENABLED"
        ? true
        : key === "BETTER_AUTH_SECRET"
          ? "test-better-auth-secret-value-32chars!"
          : key === "NODE_ENV"
            ? "test"
            : undefined,
  }),
}));
vi.mock("@ws-model-proxy/db", async () => {
  const actual = await vi.importActual<
    typeof import("../../../../packages/db/prisma/generated/client")
  >("../../../../packages/db/prisma/generated/client");
  return { default: mockDeep<PrismaClient>(), Prisma: actual.Prisma };
});
const resolve = vi.hoisted(() => ({
  authenticateApiKey: vi.fn(),
  listCallableTargetsForUser: vi.fn(),
  listCallableTargetsForApiKey: vi.fn(),
  poolRoutes: vi.fn(async () => []),
  poolActiveLocalModels: vi.fn(async () => null),
  testRoutes: vi.fn(async () => []),
}));
vi.mock("./resolve.js", () => resolve);
const overflow = vi.hoisted(() => ({
  listPublicOverflowTargets: vi.fn(),
  dispatchPublicOverflow: vi.fn(),
}));
vi.mock("./public-overflow.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./public-overflow.js")>()),
  ...overflow,
}));

// The send permission check runs in a database transaction; here every send is authorized.
vi.mock("./local-send.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./local-send.js")>();
  const { startRelayAttempt } = await import("./relay-executor.js");
  return {
    ...actual,
    startAuthorizedLocalRelayAttempt: async (
      _binding: unknown,
      args: Parameters<typeof startRelayAttempt>[0],
    ) => startRelayAttempt(args),
  };
});

const prisma = (await import("@ws-model-proxy/db")).default;
const db = prisma as unknown as ReturnType<typeof mockDeep<PrismaClient>>;
const { createModelApiRoutes } = await import("./routes.js");
const { ModelApiConcurrencyLimiter } = await import("./limits.js");

const POOL = {
  target: "POOL" as const,
  id: "pool-1",
  modelId: "owner/chat",
  name: "Chat",
  description: null,
  modelType: "LLM" as const,
  ownerUserId: "owner",
  ownerUserSlug: "owner",
  poolSlug: "chat",
  shareId: null,
  maxAttachmentBytes: null,
  optimisticBasicTranscription: false,
  protocolAdaptationEnabled: true,
  allowLossyDeveloperRoleCollapse: false,
  recommendedSurfaceOverride: null,
  fallbackMode: "OWNER_AND_SHARES" as const,
  externalMemberCount: 0,
  externalEquivalentModel: null,
  embeddingContract: null,
  paidWarmProtection: false,
  ownKeyProviderModelId: null,
};

type PoolRoute = import("./resolve.js").PoolRoute;

/** One local member whose model serves only the Responses API. */
const RESPONSES_ONLY_ROUTE: PoolRoute = {
  member: { id: "member-1", poolId: "pool-1", shareId: null, weight: 1, active: true },
  target: {
    id: "target-1",
    health: "HEALTHY",
    lastFailureClass: null,
    consecutiveRetryableFailures: 0,
    lastFailureAt: null,
    nextRetryAt: null,
    halfOpenTrialStartedAt: null,
    lastRoutedAt: null,
  },
  instance: {
    id: "instance-1",
    handle: "responses-only",
    runtimeId: "runtime-1",
    versionId: "version-1",
    launchHash: "hash",
    nodeId: "node-1",
    nodeOnline: true,
    ready: true,
    engine: "OTHER",
    hardConcurrencyLimit: 4,
    physicalMaxContext: 32_000,
    kvBudgetTokens: null,
    engineCountContext: null,
    countStrategy: "CONSERVATIVE_ESTIMATE",
    imageTokenAllowance: null,
    cacheGeneration: "gen",
    requestCompat: {},
    runtimeIdentityKey: "hash",
    runtimeModel: "m",
    runtimeRevision: "1",
    tokenizer: null,
    tokenizerVersion: null,
    template: null,
    templateVersion: null,
    cacheNamespace: "ns",
  },
  model: {
    id: "rm-1",
    userId: "owner",
    upstreamModelId: "m",
    capabilities: ["RESPONSES_API"],
    type: "LLM",
    transcriptionProfile: null,
    embeddingContract: null,
  },
  pool: {
    id: "pool-1",
    userId: "owner",
    maxWaitMs: 30_000,
    contextCeiling: null,
    contextMargin: 0,
    fallbackMode: "OWNER_AND_SHARES",
    paidWarmProtection: false,
    embeddingContract: null,
    protection: {
      enabled: false,
      evictionFeedback: false,
      windowSeconds: 300,
      minTokens: 0,
      share: "EQUAL_SHARE",
      fixedPercent: null,
    },
    affinity: {
      enabled: false,
      ttlSeconds: 3600,
      maxRecords: 10_000,
      prefixWeight: 100,
      conversationWeight: 150,
      confirmedCacheWeight: 250,
      loadPenaltyWeight: 100,
      residencyWeight: 100,
    },
  },
};

type Handlers = import("../relay/session-manager.js").ActiveRelayResponseHandlers;
let handlers: Handlers | undefined;
type SentRelayRequest = { requestId: string; path: string; bodyChunks?: Uint8Array[] };
let sentRelayRequests: SentRelayRequest[];
/** What the fake node answers to every relayed request. */
let nodeAnswer: (handlers: Handlers, requestId: string) => void = () => undefined;

function app() {
  return createModelApiRoutes({
    capacityRuntime: undefined,
    concurrencyLimiter: new ModelApiConcurrencyLimiter(),
    manager: {
      getOnlineNodeIds: () => ["node-1"],
      registerRelayResponseHandlers: vi.fn((input: { handlers: Handlers }) => {
        handlers = input.handlers;
      }),
      sendRelayRequest: vi.fn((input: SentRelayRequest) => {
        sentRelayRequests.push(input);
        const current = handlers;
        if (current) queueMicrotask(() => nodeAnswer(current, input.requestId));
      }),
      cancelRelayRequest: vi.fn(),
      completeRelayRequest: vi.fn(),
      supportsCountContext: () => false,
    },
  });
}

beforeEach(() => {
  mockReset(db);
  vi.clearAllMocks();
  db.relayRequest.create.mockResolvedValue({ id: "relay-1" } as never);
  db.relayRequest.update.mockResolvedValue({ id: "relay-1" } as never);
  db.relayRequest.updateMany.mockResolvedValue({ count: 1 });
  db.$transaction.mockImplementation(async () => undefined);
  resolve.authenticateApiKey.mockResolvedValue({
    id: "key-1",
    userId: "owner",
    scope: "ALL_POOLS",
    lookupPrefix: "wsmp_key_test",
    expiresAt: null,
    lastUsedAt: null,
  });
  resolve.listCallableTargetsForApiKey.mockResolvedValue({ pools: [POOL], tests: [] });
  resolve.poolRoutes.mockResolvedValue([RESPONSES_ONLY_ROUTE] as never);
  resolve.poolActiveLocalModels.mockResolvedValue(null);
  sentRelayRequests = [];
  nodeAnswer = () => undefined;
  overflow.listPublicOverflowTargets.mockResolvedValue({
    enabled: false,
    ownerActive: true,
    fallbackForGrantees: false,
    affinityPolicy: null,
    targets: [],
    coolingDown: [],
    unavailable: [],
  } as never);
});

describe("API adaptation on a pool", () => {
  it("relays function tools to a local TEXT_GENERATION member with unknown tool support", async () => {
    resolve.poolRoutes.mockResolvedValue([
      {
        ...RESPONSES_ONLY_ROUTE,
        model: { ...RESPONSES_ONLY_ROUTE.model, capabilities: ["TEXT_GENERATION"] },
      },
    ] as never);
    // Return a valid native Chat completion from the fake node after WSMP dispatches.
    nodeAnswer = (h, requestId) => {
      h.onHeaders({
        type: "relay.response.headers",
        requestId,
        status: 200,
        headers: [["content-type", "application/json"]],
      });
      h.onBody(
        new TextEncoder().encode(
          JSON.stringify({
            id: "chatcmpl-tools-1",
            object: "chat.completion",
            model: "local-model",
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "call-1",
                      type: "function",
                      function: { name: "lookup", arguments: "{}" },
                    },
                  ],
                },
                finish_reason: "tool_calls",
              },
            ],
          }),
        ),
        { type: "relay.response.body", requestId, chunkId: "0" },
      );
      h.onComplete({ type: "relay.complete", requestId });
    };

    const response = await app().request("/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer wsmp_key_test", "content-type": "application/json" },
      body: JSON.stringify({
        model: "owner/chat",
        messages: [{ role: "user", content: "Look this up." }],
        tools: [
          {
            type: "function",
            function: {
              name: "lookup",
              description: "Look up a value.",
              parameters: { type: "object", properties: {} },
            },
          },
        ],
        parallel_tool_calls: false,
      }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      choices: [{ message: { tool_calls: [{ function: { name: "lookup" } }] } }],
    });
    expect(sentRelayRequests).toHaveLength(1);
    expect(sentRelayRequests[0]?.path).toBe("/v1/chat/completions");
    const relayedBody = new TextDecoder().decode(
      new Uint8Array(sentRelayRequests[0]?.bodyChunks?.flatMap((chunk) => [...chunk]) ?? []),
    );
    expect(JSON.parse(relayedBody)).toMatchObject({
      tools: [{ type: "function", function: { name: "lookup" } }],
      parallel_tool_calls: false,
    });
  });

  it("relays a tool result in the follow-up Chat request", async () => {
    resolve.poolRoutes.mockResolvedValue([
      {
        ...RESPONSES_ONLY_ROUTE,
        model: { ...RESPONSES_ONLY_ROUTE.model, capabilities: ["TEXT_GENERATION"] },
      },
    ] as never);
    let upstreamCalls = 0;
    nodeAnswer = (h, requestId) => {
      upstreamCalls += 1;
      const body =
        upstreamCalls === 1
          ? {
              id: "chatcmpl-tools-1",
              object: "chat.completion",
              model: "local-model",
              choices: [
                {
                  index: 0,
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "call-1",
                        type: "function",
                        function: { name: "lookup", arguments: "{}" },
                      },
                    ],
                  },
                  finish_reason: "tool_calls",
                },
              ],
            }
          : {
              id: "chatcmpl-followup-1",
              object: "chat.completion",
              model: "local-model",
              choices: [
                {
                  index: 0,
                  message: { role: "assistant", content: "The value is 42." },
                  finish_reason: "stop",
                },
              ],
            };
      h.onHeaders({
        type: "relay.response.headers",
        requestId,
        status: 200,
        headers: [["content-type", "application/json"]],
      });
      h.onBody(new TextEncoder().encode(JSON.stringify(body)), {
        type: "relay.response.body",
        requestId,
        chunkId: "0",
      });
      h.onComplete({ type: "relay.complete", requestId });
    };

    const api = app();
    const request = (messages: unknown[]) =>
      api.request("/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer wsmp_key_test", "content-type": "application/json" },
        body: JSON.stringify({
          model: "owner/chat",
          messages,
          tools: [
            {
              type: "function",
              function: {
                name: "lookup",
                description: "Look up a value.",
                parameters: { type: "object", properties: {} },
              },
            },
          ],
          parallel_tool_calls: false,
        }),
      });

    const first = await request([{ role: "user", content: "Look this up." }]);
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      choices: Array<{
        message: { tool_calls: Array<{ id: string; function: { name: string } }> };
      }>;
    };
    expect(firstBody.choices[0]?.message.tool_calls[0]).toMatchObject({
      id: "call-1",
      function: { name: "lookup" },
    });

    const followUp = await request([
      { role: "user", content: "Look this up." },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call-1",
            type: "function",
            function: { name: "lookup", arguments: "{}" },
          },
        ],
      },
      { role: "tool", tool_call_id: "call-1", content: "42" },
    ]);
    expect(followUp.status).toBe(200);
    expect(await followUp.json()).toMatchObject({
      choices: [{ message: { role: "assistant", content: "The value is 42." } }],
    });
    expect(upstreamCalls).toBe(2);
    expect(sentRelayRequests).toHaveLength(2);
    const relayedFollowUp = JSON.parse(
      new TextDecoder().decode(
        new Uint8Array(sentRelayRequests[1]?.bodyChunks?.flatMap((chunk) => [...chunk]) ?? []),
      ),
    ) as {
      messages: Array<{
        role: string;
        tool_call_id?: string;
        content?: string | null;
        tool_calls?: Array<{ id: string }>;
      }>;
    };
    expect(relayedFollowUp.messages).toContainEqual({
      role: "assistant",
      content: null,
      tool_calls: [
        { id: "call-1", type: "function", function: { name: "lookup", arguments: "{}" } },
      ],
    });
    expect(relayedFollowUp.messages).toContainEqual({
      role: "tool",
      tool_call_id: "call-1",
      content: "42",
    });
  });

  it("refuses a Chat request only an adapted member could serve, naming the untranslatable feature", async () => {
    const response = await app().request("/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer wsmp_key_test", "content-type": "application/json" },
      body: JSON.stringify({
        model: "owner/chat",
        messages: [{ role: "user", content: "hello" }],
        logprobs: true,
      }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { message: string; param: string | null } };
    expect(body.error.message).toContain("logprobs");
    expect(overflow.dispatchPublicOverflow).not.toHaveBeenCalled();
  });

  it("keeps the runtime's error message on the request when the only member answers 5xx", async () => {
    // Run transactions against the mock so the request's terminal write is visible.
    db.$transaction.mockImplementation((async (work: unknown) =>
      typeof work === "function" ? work(db) : undefined) as never);
    db.$queryRaw.mockResolvedValue([{ now: new Date() }] as never);
    nodeAnswer = (h, requestId) => {
      h.onHeaders({ type: "relay.response.headers", requestId, status: 500, headers: [] });
      h.onBody(new TextEncoder().encode('{"error":{"message":"CUDA out of memory"}}'), {
        type: "relay.response.body",
        requestId,
        chunkId: "0",
      });
      h.onComplete({ type: "relay.complete", requestId });
    };
    const response = await app().request("/responses", {
      method: "POST",
      headers: { authorization: "Bearer wsmp_key_test", "content-type": "application/json" },
      body: JSON.stringify({ model: "owner/chat", input: "hello" }),
    });
    await response.text();
    expect(response.status).toBe(502);
    await vi.waitFor(() => {
      const excerpts = db.relayRequest.update.mock.calls.map(
        (call) =>
          (call[0]?.data as { upstreamErrorExcerpt?: unknown } | undefined)?.upstreamErrorExcerpt,
      );
      expect(excerpts).toContain("CUDA out of memory");
    });
  });
});

describe("declared tool and reasoning support on a pool", () => {
  /** A TEXT_GENERATION member on its own instance, with the given declarations. */
  function member(
    n: number,
    declared: {
      tools?: boolean | null;
      reasoning?: boolean | null;
      reasoningConfig?: unknown;
      detectedReasoningConfig?: unknown;
      capabilities?: string[];
      api?: "OPENAI" | "ANTHROPIC" | null;
    },
    weight = 1,
  ): PoolRoute {
    return {
      ...RESPONSES_ONLY_ROUTE,
      member: { ...RESPONSES_ONLY_ROUTE.member, id: `member-${n}`, weight },
      target: { ...RESPONSES_ONLY_ROUTE.target, id: `target-${n}` },
      instance: { ...RESPONSES_ONLY_ROUTE.instance, id: `instance-${n}`, handle: `handle-${n}` },
      model: {
        ...RESPONSES_ONLY_ROUTE.model,
        id: `rm-${n}`,
        api: declared.api ?? "OPENAI",
        capabilities: declared.capabilities ?? ["TEXT_GENERATION"],
        tools: declared.tools ?? null,
        reasoning: declared.reasoning ?? null,
        reasoningConfig: (declared.reasoningConfig ??
          null) as PoolRoute["model"]["reasoningConfig"],
        detectedReasoningConfig: (declared.detectedReasoningConfig ??
          null) as PoolRoute["model"]["detectedReasoningConfig"],
      },
    };
  }

  const answerOk = (h: Handlers, requestId: string) => {
    h.onHeaders({
      type: "relay.response.headers",
      requestId,
      status: 200,
      headers: [["content-type", "application/json"]],
    });
    h.onBody(
      new TextEncoder().encode(
        JSON.stringify({
          id: "chatcmpl-1",
          object: "chat.completion",
          model: "local-model",
          choices: [
            { index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" },
          ],
        }),
      ),
      { type: "relay.response.body", requestId, chunkId: "0" },
    );
    h.onComplete({ type: "relay.complete", requestId });
  };

  const chat = (extra: Record<string, unknown>) =>
    app().request("/chat/completions", {
      method: "POST",
      headers: { authorization: "Bearer wsmp_key_test", "content-type": "application/json" },
      body: JSON.stringify({
        model: "owner/chat",
        messages: [{ role: "user", content: "hello" }],
        ...extra,
      }),
    });

  const toolRequest = {
    tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
  };

  beforeEach(() => {
    nodeAnswer = answerOk;
  });

  it("sends a tool request to a member declared with tools before a heavier unknown one", async () => {
    resolve.poolRoutes.mockResolvedValue([
      member(1, {}, 10),
      member(2, { tools: true }, 1),
    ] as never);
    const response = await chat(toolRequest);
    expect(response.status).toBe(200);
    expect(sentRelayRequests.map((sent) => (sent as { handle?: string }).handle)).toEqual([
      "handle-2",
    ]);
  });

  it("keeps a tool request off a member declared without tools", async () => {
    resolve.poolRoutes.mockResolvedValue([
      member(1, { tools: false }, 10),
      member(2, {}, 1),
    ] as never);
    const response = await chat(toolRequest);
    expect(response.status).toBe(200);
    expect(sentRelayRequests.map((sent) => (sent as { handle?: string }).handle)).toEqual([
      "handle-2",
    ]);
  });

  it("keeps a tool-history follow-up without tool definitions off a member declared without tools", async () => {
    resolve.poolRoutes.mockResolvedValue([
      member(1, { tools: false }, 10),
      member(2, {}, 1),
    ] as never);
    const response = await chat({
      messages: [
        { role: "user", content: "Look this up." },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            { id: "call-1", type: "function", function: { name: "lookup", arguments: "{}" } },
          ],
        },
        { role: "tool", tool_call_id: "call-1", content: "42" },
      ],
    });
    expect(response.status).toBe(200);
    expect(sentRelayRequests.map((sent) => (sent as { handle?: string }).handle)).toEqual([
      "handle-2",
    ]);
  });

  it("lets a reasoning effort of none reach a member declared without reasoning", async () => {
    resolve.poolRoutes.mockResolvedValue([member(1, { reasoning: false })] as never);
    const response = await chat({ reasoning_effort: "none" });
    expect(response.status).toBe(200);
    expect(sentRelayRequests).toHaveLength(1);
  });

  it("keeps a real reasoning request off a member declared without reasoning", async () => {
    resolve.poolRoutes.mockResolvedValue([member(1, { reasoning: false })] as never);
    const response = await chat({ reasoning_effort: "high" });
    await response.text();
    expect(response.status).not.toBe(200);
    expect(sentRelayRequests).toHaveLength(0);
  });

  it("filters mixed-level pool members by requested level before normal routing order", async () => {
    const lowOnly = member(
      1,
      {
        reasoning: true,
        reasoningConfig: { supportedLevels: ["low", "medium"], defaultLevel: "medium" },
      },
      10,
    );
    const highOnly = member(
      2,
      {
        reasoning: true,
        reasoningConfig: { supportedLevels: ["high", "xhigh"], defaultLevel: "high" },
      },
      1,
    );
    resolve.poolRoutes.mockResolvedValue([lowOnly, highOnly] as never);

    // Asking for "high" filters out higher-weight member-1 and routes to member-2.
    const highRes = await chat({ reasoning_effort: "high" });
    expect(highRes.status).toBe(200);
    expect(sentRelayRequests.map((sent) => (sent as { handle?: string }).handle)).toEqual([
      "handle-2",
    ]);

    // Asking for "low" routes to member-1.
    sentRelayRequests.length = 0;
    const lowRes = await chat({ reasoning_effort: "low" });
    expect(lowRes.status).toBe(200);
    expect(sentRelayRequests.map((sent) => (sent as { handle?: string }).handle)).toEqual([
      "handle-1",
    ]);

    // Request with no level keeps normal routing order (higher-weight member-1).
    sentRelayRequests.length = 0;
    const noLevelRes = await chat({});
    expect(noLevelRes.status).toBe(200);
    expect(sentRelayRequests.map((sent) => (sent as { handle?: string }).handle)).toEqual([
      "handle-1",
    ]);

    // Asking for an unsupported level returns a clear unsupported error without dispatching.
    sentRelayRequests.length = 0;
    const maxRes = await chat({ reasoning_effort: "max" });
    expect(maxRes.status).toBe(400);
    const body = (await maxRes.json()) as { error?: { code?: string; message?: string } };
    expect(body.error?.code).toBe("unsupported_capability");
    expect(body.error?.message).toContain("max");
    expect(sentRelayRequests).toHaveLength(0);
  });

  it("filters reasoning_effort none away from members whose supportedLevels exclude none", async () => {
    resolve.poolRoutes.mockResolvedValue([
      member(1, { reasoning: true, reasoningConfig: { supportedLevels: ["low", "high"] } }, 10),
      member(
        2,
        { reasoning: true, reasoningConfig: { supportedLevels: ["none", "low", "high"] } },
        1,
      ),
    ] as never);
    const response = await chat({ reasoning_effort: "none" });
    expect(response.status).toBe(200);
    expect(sentRelayRequests.map((sent) => (sent as { handle?: string }).handle)).toEqual([
      "handle-2",
    ]);
  });

  it("filters Responses API requests by per-surface reasoningConfig levels", async () => {
    resolve.poolRoutes.mockResolvedValue([
      member(
        1,
        {
          capabilities: ["TEXT_GENERATION", "RESPONSES_API"],
          reasoning: true,
          reasoningConfig: {
            openaiChatCompletions: { supportedLevels: ["low", "high"] },
            openaiResponses: { supportedLevels: ["low"] },
          },
        },
        10,
      ),
      member(
        2,
        {
          capabilities: ["TEXT_GENERATION", "RESPONSES_API"],
          reasoning: true,
          reasoningConfig: {
            openaiResponses: { supportedLevels: ["high"] },
          },
        },
        1,
      ),
    ] as never);
    const response = await app().request("/responses", {
      method: "POST",
      headers: { authorization: "Bearer wsmp_key_test", "content-type": "application/json" },
      body: JSON.stringify({
        model: "owner/chat",
        input: "hello",
        reasoning: { effort: "high" },
      }),
    });
    expect(response.status).toBe(200);
    expect(sentRelayRequests.map((sent) => (sent as { handle?: string }).handle)).toEqual([
      "handle-2",
    ]);
  });

  it("filters native local Anthropic Messages members by anthropicMessages reasoningConfig", async () => {
    resolve.poolRoutes.mockResolvedValue([
      member(
        1,
        {
          api: "ANTHROPIC",
          reasoning: true,
          reasoningConfig: {
            anthropicMessages: { supportedLevels: ["low", "medium"], defaultLevel: "medium" },
          },
        },
        10,
      ),
      member(
        2,
        {
          api: "ANTHROPIC",
          reasoning: true,
          reasoningConfig: {
            anthropicMessages: {
              supportedLevels: ["high", "xhigh"],
              defaultLevel: "high",
              encoding: { kind: "anthropic_thinking" },
            },
          },
        },
        1,
      ),
    ] as never);

    const messages = (extra: Record<string, unknown>) =>
      app().request("/messages", {
        method: "POST",
        headers: {
          "x-api-key": "wsmp_key_test",
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "owner/chat",
          max_tokens: 1024,
          messages: [{ role: "user", content: "hello" }],
          ...extra,
        }),
      });

    // Requesting high via output_config.effort routes to member-2.
    const highRes = await messages({ output_config: { effort: "high" } });
    expect(highRes.status).toBe(200);
    expect(sentRelayRequests.map((sent) => (sent as { handle?: string }).handle)).toEqual([
      "handle-2",
    ]);

    // Requesting high via thinking.budget_tokens (16384 = high) routes to member-2.
    sentRelayRequests.length = 0;
    const budgetRes = await messages({ thinking: { type: "enabled", budget_tokens: 16384 } });
    expect(budgetRes.status).toBe(200);
    expect(sentRelayRequests.map((sent) => (sent as { handle?: string }).handle)).toEqual([
      "handle-2",
    ]);

    // Requesting unsupported level "max" returns 400 without dispatching.
    sentRelayRequests.length = 0;
    const maxRes = await messages({ output_config: { effort: "max" } });
    expect(maxRes.status).toBe(400);
    expect(sentRelayRequests).toHaveLength(0);
  });

  it("returns 400 unsupported_capability rather than 503 when only an inactive member supports the requested level", async () => {
    const activeLowOnly = member(1, {
      reasoning: true,
      reasoningConfig: { supportedLevels: ["low", "medium"] },
    });
    const inactiveHighOnly = {
      ...member(2, {
        reasoning: true,
        reasoningConfig: { supportedLevels: ["high", "xhigh"] },
      }),
      member: { ...RESPONSES_ONLY_ROUTE.member, id: "member-2", weight: 1, active: false },
    };
    resolve.poolRoutes.mockResolvedValue([activeLowOnly, inactiveHighOnly] as never);
    const res = await chat({ reasoning_effort: "high" });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: { code?: string; message?: string } };
    expect(body.error?.code).toBe("unsupported_capability");
    expect(body.error?.message).toContain("high");
    expect(sentRelayRequests).toHaveLength(0);
  });

  it("returns 400 unsupported_capability when an unstarted active member cannot serve the level and only an inactive member can", async () => {
    const inactiveHighOnly = {
      ...member(2, {
        reasoning: true,
        reasoningConfig: { supportedLevels: ["high", "xhigh"] },
      }),
      member: { ...RESPONSES_ONLY_ROUTE.member, id: "member-2", weight: 1, active: false },
    };
    resolve.poolRoutes.mockResolvedValue([inactiveHighOnly] as never);
    resolve.poolActiveLocalModels.mockResolvedValue([
      {
        active: true,
        model: {
          ...RESPONSES_ONLY_ROUTE.model,
          id: "rm-unstarted",
          capabilities: ["TEXT_GENERATION"],
          reasoning: true,
          reasoningConfig: { supportedLevels: ["low", "medium"] },
        },
      },
    ] as never);
    const res = await chat({ reasoning_effort: "high" });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: { code?: string; message?: string } };
    expect(body.error?.code).toBe("unsupported_capability");
    expect(body.error?.message).toContain("high");
    expect(sentRelayRequests).toHaveLength(0);
  });

  it("returns 503 rather than 400 when an unstarted active member supports the requested level", async () => {
    resolve.poolRoutes.mockResolvedValue([]);
    resolve.poolActiveLocalModels.mockResolvedValue([
      {
        active: true,
        model: {
          ...RESPONSES_ONLY_ROUTE.model,
          id: "rm-unstarted-high",
          capabilities: ["TEXT_GENERATION"],
          reasoning: true,
          reasoningConfig: { supportedLevels: ["low", "high"] },
        },
      },
    ] as never);
    const res = await chat({ reasoning_effort: "high" });
    expect(res.status).toBe(503);
    expect(sentRelayRequests).toHaveLength(0);

    // Same when an inactive incompatible route is present alongside the compatible unstarted member.
    const inactiveLow = {
      ...member(2, {
        reasoning: true,
        reasoningConfig: { supportedLevels: ["low"] },
      }),
      member: { ...RESPONSES_ONLY_ROUTE.member, id: "member-2", weight: 1, active: false },
    };
    resolve.poolRoutes.mockResolvedValue([inactiveLow] as never);
    const withInactive = await chat({ reasoning_effort: "high" });
    expect(withInactive.status).toBe(503);
    expect(sentRelayRequests).toHaveLength(0);
  });

  it("returns 400 rather than 503 when an unstarted adapted member fails render validation", async () => {
    resolve.poolRoutes.mockResolvedValue([]);
    resolve.poolActiveLocalModels.mockResolvedValue([
      {
        active: true,
        model: {
          ...RESPONSES_ONLY_ROUTE.model,
          id: "rm-unstarted-anthropic",
          api: "ANTHROPIC",
          capabilities: ["TEXT_GENERATION"],
        },
      },
    ] as never);
    const res = await chat({
      messages: [
        { role: "system", content: "sys" },
        { role: "developer", content: "dev" },
        { role: "user", content: "hello" },
      ],
    });
    expect(res.status).toBe(400);
    expect(sentRelayRequests).toHaveLength(0);
  });

  it("reports the unsupported reasoning level even on Responses requests with store: true", async () => {
    resolve.poolRoutes.mockResolvedValue([
      member(1, {
        capabilities: ["TEXT_GENERATION", "RESPONSES_API"],
        reasoning: true,
        reasoningConfig: {
          openaiResponses: { supportedLevels: ["low", "medium"], defaultLevel: "medium" },
        },
      }),
    ] as never);
    const res = await app().request("/responses", {
      method: "POST",
      headers: { authorization: "Bearer wsmp_key_test", "content-type": "application/json" },
      body: JSON.stringify({
        model: "owner/chat",
        input: "hello",
        store: true,
        reasoning: { effort: "max" },
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: { code?: string; message?: string } };
    expect(body.error?.code).toBe("unsupported_capability");
    expect(body.error?.message).toContain("max");
    expect(sentRelayRequests).toHaveLength(0);
  });

  it("does not blame the reasoning level when one active member supports the level and fails another requirement", async () => {
    const highNoTools = member(
      1,
      {
        tools: false,
        reasoning: true,
        reasoningConfig: { supportedLevels: ["high"] },
      },
      10,
    );
    const lowWithTools = member(
      2,
      {
        tools: true,
        reasoning: true,
        reasoningConfig: { supportedLevels: ["low"] },
      },
      1,
    );
    resolve.poolRoutes.mockResolvedValue([highNoTools, lowWithTools] as never);
    const res = await chat({
      reasoning_effort: "high",
      tools: [{ type: "function", function: { name: "lookup", parameters: { type: "object" } } }],
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error?: { code?: string; message?: string } };
    expect(body.error?.code).toBe("unsupported_capability");
    expect(body.error?.message).not.toContain('supports reasoning level "high"');
    expect(sentRelayRequests).toHaveLength(0);
  });

  it("advertises /models using the live instance API for started models while including unstarted active models", async () => {
    resolve.listCallableTargetsForApiKey.mockResolvedValue({
      pools: [POOL],
      tests: [],
      aliases: [],
      shadowed: new Set(),
    });
    // Live instance is still running OPENAI even though CurrentVersion was updated to ANTHROPIC,
    // and an excluded live route (not returned by poolActiveLocalModels) must not leak in.
    resolve.poolRoutes.mockResolvedValue([
      member(1, {
        api: "OPENAI",
        reasoning: true,
        reasoningConfig: {
          openaiChatCompletions: { supportedLevels: ["low", "medium"], defaultLevel: "medium" },
          anthropicMessages: { supportedLevels: ["max"], defaultLevel: "max" },
        },
      }),
      member(9, {
        api: "OPENAI",
        reasoning: true,
        reasoningConfig: {
          openaiChatCompletions: { supportedLevels: ["xhigh"], defaultLevel: "xhigh" },
        },
      }),
    ] as never);
    resolve.poolActiveLocalModels.mockResolvedValue([
      {
        active: true,
        model: {
          ...RESPONSES_ONLY_ROUTE.model,
          id: "rm-1",
          api: "ANTHROPIC",
          capabilities: ["TEXT_GENERATION"],
          reasoning: true,
          reasoningConfig: {
            openaiChatCompletions: { supportedLevels: ["low", "medium"], defaultLevel: "medium" },
            anthropicMessages: { supportedLevels: ["max"], defaultLevel: "max" },
          },
        },
      },
      {
        active: true,
        model: {
          ...RESPONSES_ONLY_ROUTE.model,
          id: "rm-2-unstarted",
          api: "OPENAI",
          capabilities: ["TEXT_GENERATION"],
          reasoning: true,
          reasoningConfig: {
            openaiChatCompletions: { supportedLevels: ["medium", "high"], defaultLevel: "medium" },
          },
        },
      },
    ] as never);
    const res = await app().request("/models", {
      method: "GET",
      headers: { authorization: "Bearer wsmp_key_test" },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      data: Array<{
        id: string;
        reasoning_levels?: string[];
        default_reasoning_level?: string;
      }>;
    };
    const poolEntry = body.data.find((entry) => entry.id === "owner/chat");
    expect(poolEntry?.reasoning_levels).toEqual(["low", "medium", "high"]);
    expect(poolEntry?.default_reasoning_level).toBe("medium");
  });
});
