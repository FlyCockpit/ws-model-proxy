import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { assertRelayAccess, assertUpdateOnlyWorkRefused } from "./probes.mjs";

function setup() {
  const calls = [];
  const refusal = () =>
    Object.assign(
      new Error(
        "This node needs an update. The server was updated, and this node runs an older wsmp. It can only be updated. Update it from the Nodes page or run `wsmp update` on the machine.",
      ),
      { code: "CONFLICT", data: { reason: "upgrade_wsmp", subjectId: "node-1" } },
    );
  const request = (name) => async (input) => {
    calls.push([name, input]);
    throw refusal();
  };
  const client = {
    nodes: {
      commands: { run: request("command") },
      terminals: { openTicket: request("terminal") },
      secrets: { set: request("secret") },
    },
    runtimes: {
      create: async (input) => {
        calls.push(["runtime create", input]);
        return { runtime: { id: "runtime-1" } };
      },
      start: async (input) => {
        calls.push(["runtime start", input]);
        if (input.preview)
          return {
            mode: "preview",
            preview: {
              fingerprint: "f".repeat(64),
              starts: [],
              stops: [],
              refusals: [{ ...refusal().data, message: refusal().message }],
            },
          };
        throw refusal();
      },
      delete: async (input) => {
        calls.push(["runtime delete", input]);
      },
    },
    access: {
      agentTokens: {
        create: async (input) => {
          calls.push(["PAT create", input]);
          return { token: { id: "pat-1" }, secret: "test-pat-secret" };
        },
        revoke: async (input) => {
          calls.push(["PAT revoke", input]);
        },
      },
    },
  };
  const observer = {
    connections: [
      {
        updateOnly: true,
        closed: false,
        serverTypes: ["hello.challenge", "hello.ok", "heartbeat.pong"],
      },
    ],
  };
  const mcpBody = () => ({
    jsonrpc: "2.0",
    id: "compat-file-read",
    result: {
      isError: true,
      structuredContent: {
        error: { code: "CONFLICT", ...refusal().data, message: refusal().message },
      },
      content: [{ type: "text", text: `upgrade_wsmp: ${refusal().message}` }],
    },
  });
  return {
    client,
    observer,
    nodeId: "node-1",
    url: "http://127.0.0.1:1234",
    fetchMcp: async (url, options) => {
      calls.push(["MCP file read", { url, options }]);
      return Response.json(mcpBody());
    },
    settle: async () => {},
    calls,
    refusal,
    mcpBody,
  };
}

test("work probes call browser, runtime and authenticated MCP paths and permit heartbeats", async () => {
  const state = setup();
  state.settle = async () => state.observer.connections[0].serverTypes.push("heartbeat.pong");
  const before = Date.now();
  await assertUpdateOnlyWorkRefused(state);
  assert.deepEqual(
    state.calls.map(([name]) => name),
    [
      "command",
      "terminal",
      "secret",
      "runtime create",
      "runtime start",
      "runtime start",
      "runtime delete",
      "PAT create",
      "MCP file read",
      "PAT revoke",
    ],
  );
  // Node file tools are agent-only (a person's session is refused before any node check), so the
  // file probe goes through MCP with an agent token below.
  assert.deepEqual(state.calls.slice(0, 3), [
    ["command", { nodeId: "node-1", command: ["echo", "compat-probe"], confirm: "RUN" }],
    ["terminal", { nodeId: "node-1", cols: 80, rows: 24 }],
    ["secret", { nodeId: "node-1", name: "WSMP_SECRET_COMPAT_PROBE", value: "compat-probe" }],
  ]);
  const created = state.calls[3][1];
  assert.match(created.slug, /^compat-probe-[a-f0-9-]+$/);
  assert.equal(created.kind, "STARTABLE");
  assert.equal(created.spec.launch.management, "process");
  assert.deepEqual(state.calls.slice(4, 7), [
    ["runtime start", { runtimeId: "runtime-1", nodeIds: ["node-1"], preview: true }],
    ["runtime start", { runtimeId: "runtime-1", nodeIds: ["node-1"], fingerprint: "f".repeat(64) }],
    ["runtime delete", { runtimeId: "runtime-1", confirm: "DELETE" }],
  ]);
  const pat = state.calls[7][1];
  assert.deepEqual(pat.scopes, ["read", "files"]);
  assert.deepEqual(pat.nodeIds, ["node-1"]);
  assert(new Date(pat.expiresAt).getTime() >= before + 600_000);
  assert(new Date(pat.expiresAt).getTime() <= Date.now() + 600_000);
  const { url, options } = state.calls[8][1];
  assert.equal(url.href, "http://127.0.0.1:1234/mcp");
  assert.equal(options.method, "POST");
  assert.equal(options.headers.authorization, "Bearer test-pat-secret");
  assert.equal(options.headers["mcp-method"], "tools/call");
  assert.equal(options.headers["mcp-name"], "node_file_read");
  assert.equal(options.headers["mcp-protocol-version"], "2026-07-28");
  assert(options.signal instanceof AbortSignal);
  assert.deepEqual(JSON.parse(options.body), {
    jsonrpc: "2.0",
    id: "compat-file-read",
    method: "tools/call",
    params: {
      name: "node_file_read",
      arguments: { nodeId: "node-1", path: "/wsmp-compat-probe", op: "read" },
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientInfo": { name: "wsmp-compat", version: "1" },
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  });
  assert.deepEqual(state.calls[9], ["PAT revoke", { agentTokenId: "pat-1" }]);
});

test("runtime starts fail closed on success or unrelated refusals", async () => {
  for (const path of ["runtime start"]) {
    for (const result of ["success", "wrong reason", "wrong node", "wrong code", "wrong message"]) {
      const state = setup();
      const request = async (input) => {
        if (input.preview) return setup().client.runtimes.start(input);
        if (result === "success") return {};
        const error = state.refusal();
        if (result === "wrong reason") error.data.reason = "node_offline";
        if (result === "wrong node") error.data.subjectId = "node-2";
        if (result === "wrong code") error.code = "FORBIDDEN";
        if (result === "wrong message") error.message = "Update needed";
        throw error;
      };
      state.client.runtimes.start = request;
      await assert.rejects(assertUpdateOnlyWorkRefused(state));
      if (path === "runtime start") assert(state.calls.some(([name]) => name === "runtime delete"));
    }
  }
});

test("runtime preview excludes the node, gives the needs-update reason and never plans stops", async () => {
  for (const mutate of [
    (result) => {
      result.mode = "applied";
    },
    (result) => {
      result.preview.starts.push({ placements: [{ nodeId: "node-1" }] });
    },
    (result) => {
      result.preview.stops.push({ instanceId: "instance-1" });
    },
    (result) => {
      result.preview.refusals = [];
    },
    (result) => {
      result.preview.refusals[0].reason = "node_offline";
    },
    (result) => {
      result.preview.refusals[0].subjectId = "node-2";
    },
    (result) => {
      result.preview.refusals[0].message = "Update needed";
    },
  ]) {
    const state = setup();
    const start = state.client.runtimes.start;
    state.client.runtimes.start = async (input) => {
      assert.equal(input.preview, true, "bad preview must never be applied");
      const result = await start(input);
      mutate(result);
      return result;
    };
    await assert.rejects(assertUpdateOnlyWorkRefused(state));
    assert(state.calls.some(([name]) => name === "runtime delete"));
  }
});

test("MCP probe refuses transport, auth, dispatch and tool errors that are not needs-update", async () => {
  for (const mutate of [
    (body) => {
      body.result.isError = false;
    },
    (body) => {
      body.id = "wrong-request";
    },
    (body) => {
      body.jsonrpc = "1.0";
    },
    (body) => {
      body.error = { code: -32601 };
    },
    (body) => {
      delete body.result.structuredContent;
    },
    (body) => {
      body.result.structuredContent.error.reason = "node_offline";
    },
    (body) => {
      body.result.structuredContent.error.subjectId = "node-2";
    },
    (body) => {
      body.result.structuredContent.error.code = "FORBIDDEN";
    },
    (body) => {
      body.result.structuredContent.error.message = "Update needed";
    },
    (body) => {
      body.result.content = [{ type: "text", text: "Update needed" }];
    },
  ]) {
    const state = setup();
    state.fetchMcp = async () => {
      const body = state.mcpBody();
      mutate(body);
      return Response.json(body);
    };
    await assert.rejects(assertUpdateOnlyWorkRefused(state));
    assert.deepEqual(state.calls.at(-1), ["PAT revoke", { agentTokenId: "pat-1" }]);
  }
  for (const fetchMcp of [
    async () => Response.json({}, { status: 401 }),
    async () => new Response("not JSON"),
    async () => {
      throw new Error("transport failure");
    },
  ]) {
    const state = setup();
    state.fetchMcp = fetchMcp;
    await assert.rejects(assertUpdateOnlyWorkRefused(state));
    assert.deepEqual(state.calls.at(-1), ["PAT revoke", { agentTokenId: "pat-1" }]);
  }
});

test("MCP request reaches a tool through the installed SDK's real JSON transport", async () => {
  const requireFromServer = createRequire(
    new URL("../../../apps/server/package.json", import.meta.url),
  );
  const { createMcpHandler, McpServer } = requireFromServer("@modelcontextprotocol/server");
  const { z } = requireFromServer("zod");
  const state = setup();
  let calls = 0;
  const handler = createMcpHandler(
    () => {
      const server = new McpServer({ name: "compat-test", version: "1" });
      server.registerTool(
        "node_file_read",
        {
          inputSchema: { nodeId: z.string(), path: z.string(), op: z.literal("read") },
        },
        async (input) => {
          calls++;
          assert.deepEqual(input, { nodeId: "node-1", path: "/wsmp-compat-probe", op: "read" });
          return state.mcpBody().result;
        },
      );
      return server;
    },
    { responseMode: "json", maxSubscriptions: 0 },
  );
  state.fetchMcp = (url, options) => handler.fetch(new Request(url, options));
  try {
    await assertUpdateOnlyWorkRefused(state);
    assert.equal(calls, 1);
    assert.deepEqual(state.calls.at(-1), ["PAT revoke", { agentTokenId: "pat-1" }]);
  } finally {
    await handler.close();
  }
});

test("MCP revoke failures preserve the original assertion and print only the error name", async (t) => {
  const state = setup();
  const original = new assert.AssertionError({ message: "original MCP assertion" });
  state.fetchMcp = async () => {
    throw original;
  };
  state.client.access.agentTokens.revoke = async () => {
    throw new TypeError("revoke failed for test-pat-secret");
  };
  const log = t.mock.method(console, "error", () => {});
  await assert.rejects(assertUpdateOnlyWorkRefused(state), (error) => error === original);
  assert.deepEqual(
    log.mock.calls.map((call) => call.arguments),
    [["MCP token revoke failed:", "TypeError"]],
  );
});

test("MCP revoke failure after a passing probe fails without exposing the token", async (t) => {
  for (const failure of [new Error("test-pat-secret"), "test-pat-secret", null]) {
    const state = setup();
    state.client.access.agentTokens.revoke = async () => {
      throw failure;
    };
    const log = t.mock.method(console, "error", () => {});
    await assert.rejects(assertUpdateOnlyWorkRefused(state), {
      message: "MCP token revoke failed",
    });
    assert.deepEqual(
      log.mock.calls.map((call) => call.arguments),
      [["MCP token revoke failed:", "Error"]],
    );
    log.mock.restore();
  }
});

test("work probes fail closed on success, wrong refusal or an unhelpful message", async () => {
  for (const mutate of [
    (state) => {
      state.client.nodes.commands.run = async () => ({});
    },
    ...[
      (error) => {
        error.code = "FORBIDDEN";
      },
      (error) => {
        error.data.reason = "node_offline";
      },
      (error) => {
        error.data.subjectId = "different-node";
      },
      (error) => {
        error.message = "Update needed";
      },
    ].map((change) => (state) => {
      state.client.nodes.terminals.openTicket = async () => {
        const error = state.refusal();
        change(error);
        throw error;
      };
    }),
  ]) {
    const state = setup();
    mutate(state);
    await assert.rejects(assertUpdateOnlyWorkRefused(state));
  }
});

test("work probes detect outbound work, reconnections and disconnects on the observed connection", async () => {
  for (const mutate of [
    (observer) => observer.connections[0].serverTypes.push("command.start"),
    (observer) => observer.connections.push({ updateOnly: true, closed: false, serverTypes: [] }),
    (observer) => {
      observer.connections[0].closed = true;
    },
    (observer) => {
      observer.error = new Error("observer violation");
    },
  ]) {
    const state = setup();
    state.settle = async () => mutate(state.observer);
    await assert.rejects(assertUpdateOnlyWorkRefused(state));
  }
});

test("access expectations stay exact in bump mode and survive real current-protocol bumps", () => {
  for (const relayAccess of ["full", undefined])
    assert.equal(
      assertRelayAccess({
        mode: "current",
        nodeProtocol: "4.0",
        serverProtocol: "4.0",
        relayAccess,
      }),
      false,
    );
  for (const mode of ["current", "bump"])
    assert.equal(
      assertRelayAccess({
        mode,
        nodeProtocol: "4.0",
        serverProtocol: "5.0",
        relayAccess: "update_only",
      }),
      true,
    );
  assert.equal(
    assertRelayAccess({
      mode: "current",
      nodeProtocol: "4.2",
      serverProtocol: "4.10",
      relayAccess: "update_only",
    }),
    true,
  );
  for (const mode of ["current", "bump"]) {
    for (const relayAccess of ["full", undefined, "future", null])
      assert.throws(() =>
        assertRelayAccess({ mode, nodeProtocol: "4.0", serverProtocol: "5.0", relayAccess }),
      );
  }
  assert.throws(() =>
    assertRelayAccess({
      mode: "current",
      nodeProtocol: "4.0",
      serverProtocol: "4.0",
      relayAccess: "update_only",
    }),
  );
  assert.throws(() =>
    assertRelayAccess({
      mode: "bump",
      nodeProtocol: "4.0",
      serverProtocol: "4.0",
      relayAccess: "update_only",
    }),
  );
  assert.throws(() =>
    assertRelayAccess({
      mode: "current",
      nodeProtocol: "5.0",
      serverProtocol: "4.0",
      relayAccess: "full",
    }),
  );
});
