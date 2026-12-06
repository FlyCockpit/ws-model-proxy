import { ORPCError } from "@orpc/server";
import { ALL_AGENT_SCOPES } from "@ws-model-proxy/auth/agent-scopes";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@ws-model-proxy/env/server", () => ({
  env: {
    BETTER_AUTH_SECRET: "test-better-auth-secret-0123456789",
    BETTER_AUTH_URL: "https://proxy.example.com",
    NODE_ENV: "test",
  },
}));
vi.mock("@ws-model-proxy/env/shared", () => ({
  env: { DATABASE_URL: "postgresql://mcp-tools-test", NODE_ENV: "test" },
}));
vi.mock("@ws-model-proxy/db", async () => {
  const { mockDeep } = await import("vitest-mock-extended");
  return { default: mockDeep() };
});

const { MCP_READ_TOOLS, MCP_TOOL_NAMES, MCP_TOOLS } = await import("@ws-model-proxy/api/contracts");
const {
  cancelMcpToolCallsForToken,
  cancelMcpToolCallsForNarrowedCredential,
  cancelMcpToolCallsForUser,
  mcpToolAllowed,
  resetMcpToolRateLimitsForTests,
  routeToolCall,
  runMcpTool,
  toolSchemaTag,
} = await import("./tools");
const { testDispatch, testOAuthDispatch } = await import("./tools.test-helper");

function tool(name: string) {
  const contract = MCP_TOOLS.find((entry) => entry.name === name);
  if (!contract) throw new Error(`no tool ${name}`);
  return contract;
}

function structured(result: { structuredContent?: unknown }): Record<string, unknown> {
  return (result.structuredContent ?? {}) as Record<string, unknown>;
}

beforeEach(() => resetMcpToolRateLimitsForTests());
afterEach(() => vi.restoreAllMocks());

describe("MCP tool scopes", () => {
  it("baseline credentials get exactly the 7 read tools; all scopes get all 28", () => {
    expect(
      MCP_TOOL_NAMES.filter((name) => mcpToolAllowed(name, { scopes: ["read"], nodeIds: null })),
    ).toEqual([...MCP_READ_TOOLS]);
    expect(
      MCP_TOOL_NAMES.filter((name) =>
        mcpToolAllowed(name, { scopes: ALL_AGENT_SCOPES, nodeIds: null }),
      ),
    ).toHaveLength(28);
  });

  it("an out-of-scope tool answers like an unknown tool and calls nothing", async () => {
    const invoke = vi.fn();
    const result = await runMcpTool(tool("pool_delete"), {
      dispatch: testDispatch(["read"]),
      args: { poolId: "p", confirm: "DELETE" },
      invoke,
    });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: "Tool pool_delete not found" }]);
    expect(invoke).not.toHaveBeenCalled();
  });

  it("fails closed without a verified dispatch", async () => {
    const invoke = vi.fn();
    const result = await runMcpTool(tool("nodes_get"), { dispatch: undefined, args: {}, invoke });
    expect(result.isError).toBe(true);
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe("routing to procedures", () => {
  it("picks list or get by input on the read tools", () => {
    expect(routeToolCall("nodes_get", {})).toEqual([{ path: "nodes.list", input: {} }]);
    expect(routeToolCall("nodes_get", { nodeId: "n" })).toEqual([
      { path: "nodes.get", input: { nodeId: "n" } },
    ]);
    expect(routeToolCall("runtimes_get", { runtimeId: "r", versions: true })).toEqual([
      { path: "runtimes.get", input: { runtimeId: "r" } },
      { path: "runtimes.versions.list", input: { runtimeId: "r" } },
    ]);
    expect(routeToolCall("runtimes_get", { presets: true })[0]?.path).toBe("runtimes.presets.list");
    expect(routeToolCall("pools_get", { poolId: "p", history: true }).map((c) => c.path)).toEqual([
      "pools.get",
      "pools.history.list",
    ]);
  });

  it("runtime_create forks with forkFrom, else creates (kind from nodeId)", () => {
    expect(
      routeToolCall("runtime_create", {
        slug: "copy",
        name: "Copy",
        forkFrom: { runtimeId: "r", versionId: "v" },
        limits: { a: 1 },
        note: "why",
      }),
    ).toEqual([
      {
        path: "runtimes.fork",
        input: {
          runtimeId: "r",
          versionId: "v",
          slug: "copy",
          name: "Copy",
          limits: { a: 1 },
          note: "why",
        },
      },
    ]);
    expect(routeToolCall("runtime_create", { slug: "a", name: "A", spec: {} })).toEqual([
      { path: "runtimes.create", input: { kind: "STARTABLE", slug: "a", name: "A", spec: {} } },
    ]);
    expect(
      routeToolCall("runtime_create", { slug: "a", name: "A", nodeId: "n", spec: {} })[0]?.input
        .kind,
    ).toBe("ALWAYS_ON");
  });

  it("runtime_update sets capabilities after the update", () => {
    expect(
      routeToolCall("runtime_update", {
        runtimeId: "r",
        modelCapabilities: [{ runtimeModelId: "m", capabilities: null }],
        note: "n",
      }),
    ).toEqual([
      { path: "runtimes.update", input: { runtimeId: "r", note: "n" } },
      {
        path: "runtimes.models.setCapabilities",
        input: { runtimeModelId: "m", capabilities: null, note: "n" },
      },
    ]);
  });

  it("runtime_update passes tool, reasoning and reasoningConfig declarations to setCapabilities", () => {
    expect(
      routeToolCall("runtime_update", {
        runtimeId: "r",
        modelCapabilities: [
          {
            runtimeModelId: "m",
            tools: true,
            reasoning: true,
            reasoningConfig: {
              openaiChatCompletions: {
                supportedLevels: ["low", "medium", "high"],
                defaultLevel: "medium",
              },
            },
          },
          { runtimeModelId: "m2", reasoningConfig: null },
        ],
        note: "override levels",
      }),
    ).toEqual([
      { path: "runtimes.update", input: { runtimeId: "r", note: "override levels" } },
      {
        path: "runtimes.models.setCapabilities",
        input: {
          runtimeModelId: "m",
          tools: true,
          reasoning: true,
          reasoningConfig: {
            openaiChatCompletions: {
              supportedLevels: ["low", "medium", "high"],
              defaultLevel: "medium",
            },
          },
          note: "override levels",
        },
      },
      {
        path: "runtimes.models.setCapabilities",
        input: { runtimeModelId: "m2", reasoningConfig: null, note: "override levels" },
      },
    ]);
  });

  it("pool_update contributes and withdraws, and updates only when something else changes", () => {
    expect(
      routeToolCall("pool_update", { poolId: "p", contribute: { add: ["m1"], withdraw: ["x"] } }),
    ).toEqual([
      { path: "pools.members.addContributed", input: { poolId: "p", runtimeModelId: "m1" } },
      { path: "pools.members.removeContributed", input: { memberId: "x" } },
    ]);
    expect(routeToolCall("pool_update", { poolId: "p", name: "New" })).toEqual([
      { path: "pools.update", input: { poolId: "p", name: "New" } },
    ]);
  });

  it("node_secret_set deletes on a null value", () => {
    expect(
      routeToolCall("node_secret_set", { nodeId: "n", name: "WSMP_SECRET_A", value: null }),
    ).toEqual([{ path: "nodes.secrets.delete", input: { nodeId: "n", name: "WSMP_SECRET_A" } }]);
    expect(
      routeToolCall("node_secret_set", { nodeId: "n", name: "WSMP_SECRET_A", value: "v" })[0]?.path,
    ).toBe("nodes.secrets.set");
  });

  it("runtime_stop stops, or with markStopped marks an unprovable stop stopped (confirm MARK_STOPPED)", () => {
    expect(routeToolCall("runtime_stop", { runtimeId: "r", nodeId: "n" })).toEqual([
      { path: "runtimes.stop", input: { runtimeId: "r", nodeId: "n" } },
    ]);
    expect(routeToolCall("runtime_stop", { instanceId: "i" })).toEqual([
      { path: "runtimes.stop", input: { instanceId: "i" } },
    ]);
    expect(
      routeToolCall("runtime_stop", {
        instanceId: "i",
        markStopped: true,
        confirm: "MARK_STOPPED",
        note: "gone",
      }),
    ).toEqual([
      {
        path: "runtimes.instances.markStopped",
        input: { instanceId: "i", confirm: "MARK_STOPPED", note: "gone" },
      },
    ]);
    const stop = tool("runtime_stop").input;
    expect(stop.safeParse({ instanceId: "i", markStopped: true }).success).toBe(false);
    expect(
      stop.safeParse({ runtimeId: "r", markStopped: true, confirm: "MARK_STOPPED" }).success,
    ).toBe(false);
    expect(stop.safeParse({ instanceId: "i", confirm: "MARK_STOPPED" }).success).toBe(false);
    expect(stop.safeParse({ instanceId: "i", runtimeId: "r" }).success).toBe(false);
  });

  it("runtime_stop with requestRelease asks a person to release a part, or withdraws the ask", () => {
    expect(
      routeToolCall("runtime_stop", {
        instanceId: "i",
        nodeNumber: 2,
        requestRelease: {
          findings: "ss -ltnp shows nothing on 30001",
          evidence: [{ command: "ss -ltnp", output: "" }],
        },
      }),
    ).toEqual([
      {
        path: "runtimes.releaseRequests.create",
        input: {
          instanceId: "i",
          nodeNumber: 2,
          findings: "ss -ltnp shows nothing on 30001",
          evidence: [{ command: "ss -ltnp", output: "" }],
        },
      },
    ]);
    expect(routeToolCall("runtime_stop", { instanceId: "i", requestRelease: "withdraw" })).toEqual([
      { path: "runtimes.releaseRequests.withdraw", input: { instanceId: "i" } },
    ]);
    const stop = tool("runtime_stop").input;
    expect(
      stop.safeParse({ instanceId: "i", requestRelease: { findings: "checked" } }).success,
    ).toBe(true);
    // Never with a runtime-wide stop, markStopped or a confirm literal.
    expect(
      stop.safeParse({ runtimeId: "r", requestRelease: { findings: "checked" } }).success,
    ).toBe(false);
    expect(
      stop.safeParse({
        instanceId: "i",
        markStopped: true,
        confirm: "MARK_STOPPED",
        requestRelease: "withdraw",
      }).success,
    ).toBe(false);
    expect(
      stop.safeParse({
        instanceId: "i",
        requestRelease: { findings: "x", evidence: Array(9).fill({ command: "a", output: "" }) },
      }).success,
    ).toBe(false);
    expect(
      stop.safeParse({ instanceId: "i", requestRelease: { findings: "x".repeat(4_001) } }).success,
    ).toBe(false);
  });

  it("every route stays inside the tool's own procedures", async () => {
    for (const contract of MCP_TOOLS) {
      for (const entry of routeToolCall(contract.name, {}))
        expect(contract.procedures, contract.name).toContain(entry.path);
    }
  });

  it("passes confirm through to the procedure (it checks it too)", async () => {
    const invoke = vi.fn(async () => ({ ok: true }));
    await runMcpTool(tool("pool_delete"), {
      dispatch: testDispatch(ALL_AGENT_SCOPES),
      args: { poolId: "p", confirm: "DELETE" },
      invoke,
    });
    expect(invoke).toHaveBeenCalledWith(
      "pools.delete",
      { poolId: "p", confirm: "DELETE" },
      expect.objectContaining({ auth: expect.objectContaining({ kind: "agent_token" }) }),
      expect.any(AbortSignal),
    );
  });
});

describe("through the bound router", () => {
  it("an agent reaches the procedure: a pool it cannot see is NOT_FOUND", async () => {
    const result = await runMcpTool(tool("metrics_query"), {
      dispatch: testDispatch(["read"]),
      args: { metrics: ["ttft_p95"], range: "24h", step: "5m", scope: { pool: "p" } },
    });
    expect(result.isError).toBe(true);
    expect(structured(result).error).toMatchObject({ code: "NOT_FOUND" });
  });

  it("procedure input validation answers with paths only", async () => {
    const result = await runMcpTool(tool("nodes_get"), {
      dispatch: testDispatch(["read"]),
      args: { nodeId: 7 },
    });
    expect(result.isError).toBe(true);
    expect(structured(result).error).toMatchObject({
      code: "invalid_input",
      issues: [{ path: "nodeId" }],
    });
  });
});

describe("errors and output", () => {
  it("runtimes_get lists a held STOPPED instance compactly: nulls and empty lists left out", async () => {
    const instance = {
      id: "inst-1",
      phase: "STOPPED",
      phaseReason: null,
      needsOperator: null,
      openSteps: [],
      ranks: [
        {
          nodeNumber: 1,
          port: 30000,
          reserved: "HELD_UNKNOWN",
          nodeSlug: "spark-1958",
          lastStopCheck: {
            at: "2026-10-07T00:00:00.000Z",
            proven: false,
            errorCode: "port_in_use",
          },
        },
      ],
    };
    const result = await runMcpTool(tool("runtimes_get"), {
      dispatch: testDispatch(["read"]),
      args: { runtimeId: "rt-1", versions: true },
      invoke: async (path) =>
        path === "runtimes.get" ? { id: "rt-1", instanceList: [instance] } : [{ version: 1 }],
    });
    expect(result.isError).toBeFalsy();
    expect(structured(result).result).toEqual({
      id: "rt-1",
      instanceList: [
        {
          id: "inst-1",
          phase: "STOPPED",
          ranks: [
            {
              nodeNumber: 1,
              port: 30000,
              reserved: "HELD_UNKNOWN",
              nodeSlug: "spark-1958",
              lastStopCheck: {
                at: "2026-10-07T00:00:00.000Z",
                proven: false,
                errorCode: "port_in_use",
              },
            },
          ],
        },
      ],
      versions: [{ version: 1 }],
    });
  });

  it("runtimes_get lists runtimes compactly, with the nodes each is on", async () => {
    const row = (nodes: unknown[]) => ({
      id: "rt-1",
      nodeId: null,
      forkedFromVersionId: null,
      models: [],
      nodes,
    });
    const result = await runMcpTool(tool("runtimes_get"), {
      dispatch: testDispatch(["read"]),
      args: {},
      invoke: async () => ({ runtimes: [row([{ id: "node-1", slug: "box" }]), row([])] }),
    });
    expect(structured(result).result).toEqual({
      runtimes: [{ id: "rt-1", nodes: [{ id: "node-1", slug: "box" }] }, { id: "rt-1" }],
    });
  });

  it("pools_get leaves unknown member live load out, and keeps the known values", async () => {
    const pool = (live: Record<string, unknown>) => ({
      id: "pool-1",
      routing: { concurrencyLimit: null },
      members: [{ id: "m-1", live }],
    });
    const unknown = { instances: 1, running: 1, waiting: null, p95LatencyMs: null };
    const known = { instances: 2, running: 2, waiting: 3, p95LatencyMs: 840 };
    const one = await runMcpTool(tool("pools_get"), {
      dispatch: testDispatch(["read"]),
      args: { poolId: "pool-1" },
      invoke: async () => pool(unknown),
    });
    expect(structured(one).result).toEqual({
      id: "pool-1",
      routing: { concurrencyLimit: null },
      members: [{ id: "m-1", live: { instances: 1, running: 1 } }],
    });
    const list = await runMcpTool(tool("pools_get"), {
      dispatch: testDispatch(["read"]),
      args: {},
      invoke: async () => ({ pools: [pool(known), pool(unknown)], sharedWithMe: [] }),
    });
    expect(structured(list).result).toEqual({
      pools: [
        pool(known),
        { ...pool(unknown), members: [{ id: "m-1", live: { instances: 1, running: 1 } }] },
      ],
      sharedWithMe: [],
    });
  });

  it("copies a refusal's fixed message and reason", async () => {
    const result = await runMcpTool(tool("runtime_start"), {
      dispatch: testDispatch(ALL_AGENT_SCOPES),
      args: { runtimeId: "r" },
      invoke: async () => {
        throw new ORPCError("FORBIDDEN", {
          message: "The node is Relay only.",
          data: { reason: "trust_relay", subjectId: "node-1" },
        });
      },
    });
    expect(structured(result).error).toEqual({
      code: "FORBIDDEN",
      reason: "trust_relay",
      subjectId: "node-1",
      message: "The node is Relay only.",
    });
  });

  it("keeps a reservation refusal's reason and node in bounded text, and which one structured", async () => {
    // The real planner's refusal for a reservation with 8 schema-valid 63-character labels
    // (over 500 characters of labels) whose only labelled node is offline.
    const { PlacementPlanner } = await import("../../../../packages/api/src/lib/placement");
    const { refusalOf } = await import("../../../../packages/api/src/lib/refuse");
    const { runtimeReservationSchema } = await import("@ws-model-proxy/api/lib/runtime-spec");
    const labels = Array.from({ length: 8 }, (_, index) => `w${index}-${"x".repeat(60)}`);
    const reservation = runtimeReservationSchema.parse({
      labels,
      resources: { kind: "unified", memoryGb: 10 },
    });
    const node = (id: string, online: boolean, nodeLabels: string[]) => ({
      id,
      slug: id,
      online,
      labels: nodeLabels,
      trust: "FULL" as const,
      held: false,
      portRange: [30000, 30009] as const,
      heldVersionIds: new Set<string>(),
      requiredVersionIds: new Set<string>(),
      frozenFabrics: null,
      memoryGb: 126,
      unifiedAcceleratorGb: null,
      ramOnlyGb: null,
      gpus: [],
      liveFreeMemoryGb: null,
      launch: {
        platform: "linux" as const,
        management: new Set(["process", "service"] as const),
        shells: new Set(["sh"] as const),
      },
    });
    const placed = new PlacementPlanner({
      callerId: "u",
      agent: false,
      nodes: [node("head", true, ["head"]), node("worker-slug", false, labels)],
      instances: [],
      fabrics: [],
    }).place({
      runtimeId: "r",
      versionId: "v",
      nodeIds: ["head"],
      preempt: false,
      checkFrozen: false,
      launch: {
        groupSize: 1,
        resources: [{ kind: "unified", memoryGb: 10 }],
        labels: ["head"],
        reservations: [reservation],
      },
    });
    if (placed.ok) throw new Error("expected a reservation refusal");
    expect(placed.refusal.message.length).toBeGreaterThan(500);
    const result = await runMcpTool(tool("runtime_start"), {
      dispatch: testDispatch(ALL_AGENT_SCOPES),
      args: { runtimeId: "r" },
      invoke: async () => {
        throw refusalOf(placed.refusal);
      },
    });
    const text = result.content.map((entry) => ("text" in entry ? entry.text : "")).join("");
    expect(text.length).toBeLessThanOrEqual(500);
    expect(text).toContain("Reservation 1 cannot be placed");
    expect(text).toContain("worker-slug is offline");
    expect(structured(result).error).toMatchObject({
      reason: "node_offline",
      reservation: { index: 0, labels, nodeSlug: "worker-slug" },
    });
  });

  it("leaves out a reservation that does not have the refusal shape", async () => {
    const result = await runMcpTool(tool("runtime_start"), {
      dispatch: testDispatch(ALL_AGENT_SCOPES),
      args: { runtimeId: "r" },
      invoke: async () => {
        throw new ORPCError("CONFLICT", {
          message: "Reservation 1 cannot be placed.",
          data: { reason: "node_offline", subjectId: null, reservation: { index: -1 } },
        });
      },
    });
    expect(structured(result).error).not.toHaveProperty("reservation");
  });

  it("leads a refusal's text with its reason, for clients that show agents the text only", async () => {
    const result = await runMcpTool(tool("node_command_run"), {
      dispatch: testDispatch(ALL_AGENT_SCOPES),
      args: { nodeId: "node-1", command: "Get-Date", shell: "pwsh", confirm: "RUN" },
      invoke: async () => {
        throw new ORPCError("BAD_REQUEST", {
          message: "Node laptop has no pwsh for commands. It has: powershell, cmd.",
          data: { reason: "shell_unavailable", subjectId: "node-1" },
        });
      },
    });
    expect(result.content).toEqual([
      {
        type: "text",
        text: "shell_unavailable: Node laptop has no pwsh for commands. It has: powershell, cmd.",
      },
    ]);
    // The structured message stays the procedure's own.
    expect(structured(result).error).toMatchObject({
      code: "BAD_REQUEST",
      reason: "shell_unavailable",
      message: "Node laptop has no pwsh for commands. It has: powershell, cmd.",
    });
  });

  it("preserves bad_cwd in command refusal text and structured output", async () => {
    const message =
      "Node box cannot use that working directory: use an absolute path or ~ for an existing, accessible directory on the node. Its home directory must also be available.";
    const result = await runMcpTool(tool("node_command_run"), {
      dispatch: testDispatch(ALL_AGENT_SCOPES),
      args: { nodeId: "node-1", command: "pwd", cwd: "/missing", confirm: "RUN" },
      invoke: async () => {
        throw new ORPCError("BAD_REQUEST", {
          message,
          data: { reason: "bad_cwd", subjectId: "node-1" },
        });
      },
    });
    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text: `bad_cwd: ${message}` }]);
    expect(structured(result).error).toEqual({
      code: "BAD_REQUEST",
      reason: "bad_cwd",
      subjectId: "node-1",
      message,
    });
  });

  it("keeps the code and message of a relay or node that did not answer", async () => {
    for (const [code, message] of [
      ["SERVICE_UNAVAILABLE", "The relay is not available."],
      ["BAD_GATEWAY", "The node did not answer the secret write."],
    ] as const) {
      const result = await runMcpTool(tool("node_command_run"), {
        dispatch: testDispatch(ALL_AGENT_SCOPES),
        args: { nodeId: "node-1", command: "uptime", confirm: "RUN" },
        invoke: async () => {
          throw new ORPCError(code, { message });
        },
      });
      expect(result.content).toEqual([{ type: "text", text: message }]);
      expect(structured(result).error).toEqual({ code, message });
    }
  });

  it("tags each tool with a short digest of its advertised input schema", () => {
    const tags = MCP_TOOLS.map((contract) => toolSchemaTag(contract));
    for (const tag of tags) expect(tag).toMatch(/^[0-9a-f]{6}$/);
    // Stable for the same schema, and distinct across these tools' different inputs.
    expect(MCP_TOOLS.map((contract) => toolSchemaTag(contract))).toEqual(tags);
    expect(new Set(tags).size).toBe(tags.length);
  });

  it("keeps a procedure's own message on a BAD_REQUEST without issues or reason", async () => {
    const result = await runMcpTool(tool("runtime_start"), {
      dispatch: testDispatch(ALL_AGENT_SCOPES),
      args: { runtimeId: "r", preview: true, count: 1 },
      invoke: async () => {
        throw new ORPCError("BAD_REQUEST", { message: "That start was refused." });
      },
    });
    expect(result.content).toEqual([{ type: "text", text: "That start was refused." }]);
    expect(structured(result).error).toEqual({
      code: "BAD_REQUEST",
      message: "That start was refused.",
    });
  });

  it("lists procedure validation issues as path and message", async () => {
    const result = await runMcpTool(tool("runtime_start"), {
      dispatch: testDispatch(ALL_AGENT_SCOPES),
      args: { runtimeId: "r" },
      invoke: async () => {
        throw new ORPCError("BAD_REQUEST", {
          message: "Input validation failed",
          cause: {
            issues: [{ path: [{ key: "nodeIds" }, 0], code: "too_small", message: "Too small" }],
          },
        });
      },
    });
    expect(structured(result).error).toEqual({
      code: "invalid_input",
      issues: [{ path: "nodeIds.0", message: "Too small" }],
    });
    // The text carries each issue's message too (agents often read only the text).
    expect(result.content).toEqual([
      { type: "text", text: "Invalid input: nodeIds.0 (Too small)." },
    ]);
  });

  it("names why runtime_create refused nodeId in the text", async () => {
    const message =
      "nodeId is only for always-on runtimes (which require it); to pin a startable runtime use spec.launch.labels, runtime_start nodeIds, or a profile.";
    const result = await runMcpTool(tool("runtime_create"), {
      dispatch: testDispatch(ALL_AGENT_SCOPES),
      args: { slug: "ds", name: "DS", nodeId: "n", spec: {} },
      invoke: async () => {
        throw new ORPCError("BAD_REQUEST", {
          message: "Input validation failed",
          cause: { issues: [{ path: [{ key: "nodeId" }], code: "custom", message }] },
        });
      },
    });
    expect(result.content).toEqual([{ type: "text", text: `Invalid input: nodeId (${message}).` }]);
  });

  it("a sensitive tool's validation text names paths and codes, never messages", async () => {
    const result = await runMcpTool(tool("node_secret_set"), {
      dispatch: testDispatch(ALL_AGENT_SCOPES),
      args: { nodeId: "n", name: "WSMP_SECRET_HF", value: "hf_secret_value" },
      invoke: async () => {
        throw new ORPCError("BAD_REQUEST", {
          message: "Input validation failed",
          cause: {
            issues: [
              { path: [{ key: "value" }], code: "custom", message: "hf_secret_value is bad" },
            ],
          },
        });
      },
    });
    expect(JSON.stringify(result)).not.toContain("hf_secret_value");
    expect(result.content).toEqual([{ type: "text", text: "Invalid input: value (custom)." }]);
  });

  it("a sensitive tool's errors carry no procedure message", async () => {
    const result = await runMcpTool(tool("node_secret_set"), {
      dispatch: testDispatch(ALL_AGENT_SCOPES),
      args: { nodeId: "n", name: "WSMP_SECRET_HF", value: "hf_secret_value" },
      invoke: async () => {
        throw new ORPCError("BAD_REQUEST", { message: "value hf_secret_value is bad" });
      },
    });
    expect(JSON.stringify(result)).not.toContain("hf_secret_value");
    expect(structured(result).error).toEqual({ code: "BAD_REQUEST" });
  });

  it("runtime_start on an always-on runtime carries always_on_runtime through the real procedure", async () => {
    const { default: prisma } = await import("@ws-model-proxy/db");
    const db = prisma as unknown as {
      runtime: { findFirst: ReturnType<typeof vi.fn> };
      $transaction: ReturnType<typeof vi.fn>;
    };
    // The applied start plans inside its graph-write transaction.
    db.$transaction.mockImplementation(async (work: (tx: unknown) => unknown) => work(prisma));
    db.runtime.findFirst.mockResolvedValue({
      id: "rt-1",
      kind: "ALWAYS_ON",
      currentVersionId: "ver-1",
    });
    for (const args of [
      { runtimeId: "rt-1" },
      { runtimeId: "rt-1", instanceId: "inst-1" },
      { runtimeId: "rt-1", instanceId: "inst-1", preview: true },
    ]) {
      const result = await runMcpTool(tool("runtime_start"), {
        dispatch: testDispatch(ALL_AGENT_SCOPES),
        args,
      });
      expect(result.isError).toBe(true);
      expect(structured(result).error).toMatchObject({
        code: "BAD_REQUEST",
        reason: "always_on_runtime",
        subjectId: "rt-1",
      });
    }
  });

  it("hides unknown failures behind a generic error with the request id", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const result = await runMcpTool(tool("nodes_get"), {
      dispatch: testDispatch(["read"]),
      args: {},
      invoke: async () => {
        throw new Error("SELECT * FROM secret_table");
      },
    });
    expect(result.content).toEqual([{ type: "text", text: "Internal error" }]);
    expect(JSON.stringify([result, error.mock.calls])).not.toContain("secret_table");
  });

  it("combines multi-procedure outputs and redacts credentials", async () => {
    const result = await runMcpTool(tool("providers_get"), {
      dispatch: testDispatch(["read"]),
      args: {},
      invoke: async (path) =>
        path === "providers.accounts.list"
          ? { accounts: [{ id: "a", note: `wsmp_key_${"k".repeat(40)}` }] }
          : { models: [{ id: "m" }] },
    });
    expect(structured(result).result).toEqual({
      accounts: [{ id: "a", note: "[redacted]" }],
      models: [{ id: "m" }],
    });
  });
});

describe("rate limits", () => {
  it("limits start/stop/apply per credential", async () => {
    const invoke = vi.fn(async () => ({}));
    const dispatch = testDispatch(ALL_AGENT_SCOPES);
    const results = [];
    for (let index = 0; index < 11; index += 1)
      results.push(
        await runMcpTool(tool("runtime_stop"), { dispatch, args: { runtimeId: "r" }, invoke }),
      );
    expect(results.slice(0, 10).every((result) => !result.isError)).toBe(true);
    expect(structured(results[10] ?? {}).error).toMatchObject({ code: "TOO_MANY_REQUESTS" });
    expect(invoke).toHaveBeenCalledTimes(10);
  });

  it("counts model_test only for bench runs (2 per minute)", async () => {
    const invoke = vi.fn(async () => ({}));
    const dispatch = testDispatch(ALL_AGENT_SCOPES);
    const contract = tool("model_test");
    const plain = { target: { runtimeId: "r" }, prompt: "hi" };
    const bench = { ...plain, bench: { repeat: 2, concurrency: 1 } };
    for (let index = 0; index < 5; index += 1)
      expect((await runMcpTool(contract, { dispatch, args: plain, invoke })).isError).toBeFalsy();
    expect((await runMcpTool(contract, { dispatch, args: bench, invoke })).isError).toBeFalsy();
    expect((await runMcpTool(contract, { dispatch, args: bench, invoke })).isError).toBeFalsy();
    const third = await runMcpTool(contract, { dispatch, args: bench, invoke });
    expect(structured(third).error).toMatchObject({ code: "TOO_MANY_REQUESTS" });
    expect(invoke).toHaveBeenCalledTimes(7);
  });
});

describe("cancellation", () => {
  it("aborts a token's in-flight calls on revocation", async () => {
    let started: () => void = () => undefined;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const call = runMcpTool(tool("nodes_get"), {
      dispatch: testDispatch(["read"], { tokenId: "revoked-token" }),
      args: {},
      invoke: () => {
        started();
        return new Promise(() => undefined);
      },
    });
    await running;
    expect(cancelMcpToolCallsForToken("revoked-token")).toBe(1);
    const result = await call;
    expect(structured(result).error).toEqual({ code: "REQUEST_ABORTED" });
    expect(cancelMcpToolCallsForToken("revoked-token")).toBe(0);
  });

  it("aborts a call that registers just after its credential was revoked", async () => {
    cancelMcpToolCallsForToken("late-token");
    const invoke = vi.fn(async () => ({}));
    const result = await runMcpTool(tool("nodes_get"), {
      dispatch: testDispatch(["read"], { tokenId: "late-token" }),
      args: {},
      invoke,
    });
    expect(structured(result).error).toEqual({ code: "REQUEST_ABORTED" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("aborts in-flight and pre-revocation calls for a user via cancelMcpToolCallsForUser without blocking later reads", async () => {
    let started!: () => void;
    const running = new Promise<void>((resolve) => {
      started = resolve;
    });
    const earlyDispatch = testDispatch(["read"], { tokenId: "user-tok-1" });
    const inFlightCall = runMcpTool(tool("nodes_get"), {
      dispatch: earlyDispatch,
      args: {},
      invoke: async (_ctx, _path, _input, signal) => {
        started();
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      },
    });
    await running;
    expect(cancelMcpToolCallsForUser(earlyDispatch.orpcContext.auth.userId)).toBe(1);
    expect(structured(await inFlightCall).error).toEqual({ code: "REQUEST_ABORTED" });

    // A call whose access snapshot predates the user revocation is aborted on registration.
    const lateOld = testDispatch(["read"], { tokenId: "user-tok-2", accessReadAt: 0 });
    const invokeLate = vi.fn(async () => ({}));
    const lateResult = await runMcpTool(tool("nodes_get"), {
      dispatch: lateOld,
      args: {},
      invoke: invokeLate,
    });
    expect(structured(lateResult).error).toEqual({ code: "REQUEST_ABORTED" });
    expect(invokeLate).not.toHaveBeenCalled();

    // A fresh credential read AFTER the revocation is still admitted.
    const freshDispatch = testDispatch(["read"], {
      tokenId: "user-tok-3",
      accessReadAt: performance.now() + 10,
    });
    const invokeFresh = vi.fn(async () => ({ nodes: [] }));
    const freshResult = await runMcpTool(tool("nodes_get"), {
      dispatch: freshDispatch,
      args: {},
      invoke: invokeFresh,
    });
    expect(freshResult.isError).not.toBe(true);
    expect(invokeFresh).toHaveBeenCalledTimes(1);
  });

  it.each(["oauth", "agent_token"] as const)(
    "narrowing %s aborts every in-flight call, including reads",
    async (kind) => {
      const grantId = `narrowed-${kind}`;
      const dispatch = () =>
        kind === "oauth"
          ? testOAuthDispatch(ALL_AGENT_SCOPES, { grantId })
          : testDispatch(ALL_AGENT_SCOPES, { tokenId: grantId });
      let writeStarted: () => void = () => undefined;
      const writeRunning = new Promise<void>((resolve) => {
        writeStarted = resolve;
      });
      let readStarted: () => void = () => undefined;
      const readRunning = new Promise<void>((resolve) => {
        readStarted = resolve;
      });
      const write = runMcpTool(tool("pool_delete"), {
        dispatch: dispatch(),
        args: { poolId: "p", confirm: "DELETE" },
        invoke: () => {
          writeStarted();
          return new Promise(() => undefined);
        },
      });
      const read = runMcpTool(tool("nodes_get"), {
        dispatch: dispatch(),
        args: {},
        invoke: () => {
          readStarted();
          return new Promise(() => undefined);
        },
      });
      await Promise.all([writeRunning, readRunning]);
      expect(cancelMcpToolCallsForNarrowedCredential(grantId)).toBe(2);
      expect(structured(await write).error).toEqual({ code: "REQUEST_ABORTED" });
      expect(structured(await read).error).toEqual({ code: "REQUEST_ABORTED" });
    },
  );

  it("aborts a write that registers after narrowing with an older access snapshot; permits a newer snapshot", async () => {
    const grantId = "lowered-late-grant";
    const readBefore = performance.now();
    cancelMcpToolCallsForNarrowedCredential(grantId);
    const stale = vi.fn(async () => ({}));
    const staleResult = await runMcpTool(tool("pool_delete"), {
      dispatch: testOAuthDispatch(ALL_AGENT_SCOPES, { grantId, accessReadAt: readBefore }),
      args: { poolId: "p", confirm: "DELETE" },
      invoke: stale,
    });
    expect(structured(staleResult).error).toEqual({ code: "REQUEST_ABORTED" });
    expect(stale).not.toHaveBeenCalled();

    // Read calls also carry the stale access snapshot.
    const reads = vi.fn(async () => ({ nodes: [] }));
    const readResult = await runMcpTool(tool("nodes_get"), {
      dispatch: testOAuthDispatch(ALL_AGENT_SCOPES, { grantId, accessReadAt: readBefore }),
      args: {},
      invoke: reads,
    });
    expect(structured(readResult).error).toEqual({ code: "REQUEST_ABORTED" });
    expect(reads).not.toHaveBeenCalled();

    // Raised again afterwards: a request that read access after the lowering writes.
    const fresh = vi.fn(async () => ({ ok: true }));
    const freshResult = await runMcpTool(tool("pool_delete"), {
      dispatch: testOAuthDispatch(ALL_AGENT_SCOPES, {
        grantId,
        accessReadAt: performance.now() + 1,
      }),
      args: { poolId: "p", confirm: "DELETE" },
      invoke: fresh,
    });
    expect(freshResult.isError).toBeUndefined();
    expect(fresh).toHaveBeenCalledTimes(1);
  });

  it("aborts agent-token calls registered with a snapshot from before narrowing", async () => {
    const tokenId = "narrowed-agent-token";
    const accessReadAt = performance.now();
    cancelMcpToolCallsForNarrowedCredential(tokenId);
    const invoke = vi.fn(async () => ({}));
    const result = await runMcpTool(tool("nodes_get"), {
      dispatch: testDispatch(["read"], { tokenId, accessReadAt }),
      args: {},
      invoke,
    });
    expect(structured(result).error).toEqual({ code: "REQUEST_ABORTED" });
    expect(invoke).not.toHaveBeenCalled();
    const fresh = await runMcpTool(tool("nodes_get"), {
      dispatch: testDispatch(["read"], { tokenId, accessReadAt: performance.now() + 1 }),
      args: {},
      invoke,
    });
    expect(fresh.isError).toBeUndefined();
    expect(invoke).toHaveBeenCalledOnce();
  });

  it("stops when the request's signal aborts", async () => {
    const controller = new AbortController();
    const call = runMcpTool(tool("nodes_get"), {
      dispatch: testDispatch(["read"], { signal: controller.signal }),
      args: {},
      invoke: () => new Promise(() => undefined),
    });
    controller.abort();
    expect(structured(await call).error).toEqual({ code: "REQUEST_ABORTED" });
  });
});

describe("update-only node MCP state", () => {
  it.each([{}, { nodeId: "node-1" }])(
    "explains update-only access in nodes_get %j",
    async (args) => {
      const node = { id: "node-1", relayAccess: "update_only", rejectedProtocolVersion: "4.0" };
      const result = await runMcpTool(tool("nodes_get"), {
        dispatch: testDispatch(["read"]),
        args,
        invoke: async () => ("nodeId" in args ? node : { nodes: [node] }),
      });
      expect(result.isError).toBeFalsy();
      const text = JSON.stringify(structured(result));
      expect(text).toContain("needs_update");
      expect(text).toContain("Nodes page");
      expect(text).toContain("wsmp update");
    },
  );
  it.each([
    ["node_update", "nodes:manage", { nodeId: "node-1", labels: ["test"] }],
    ["node_command_run", "commands", { nodeId: "node-1", command: "ls", confirm: "RUN" }],
  ] as const)("keeps the needs-update action in an MCP %s refusal", async (name, scope, args) => {
    const result = await runMcpTool(tool(name), {
      dispatch: testDispatch([scope]),
      args,
      invoke: async () => {
        throw new ORPCError("CONFLICT", {
          message:
            "This node needs an update. Update it from the Nodes page or run `wsmp update` on the machine.",
          data: { reason: "upgrade_wsmp", subjectId: "node-1" },
        });
      },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(structured(result))).toContain("wsmp update");
  });
});
