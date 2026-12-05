import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

// Public refusal from packages/api/src/lib/node-update-messages.ts and refuse.ts.
const needsUpdate =
  "This node needs an update. The server was updated, and this node runs an older wsmp. It can only be updated. Update it from the Nodes page or run `wsmp update` on the machine.";

function assertNeedsUpdate(error, nodeId, name) {
  assert.equal(error.code, "CONFLICT", `${name}: wrong error code`);
  assert.equal(error.data?.reason, "upgrade_wsmp", `${name}: wrong refusal reason`);
  assert.equal(error.data?.subjectId, nodeId, `${name}: wrong node`);
  assert.equal(error.message, needsUpdate, `${name}: wrong next step`);
  return true;
}

async function assertRuntimeStartRefused(client, nodeId) {
  const { runtime } = await client.runtimes.create({
    slug: `compat-probe-${randomUUID().slice(0, 8)}`,
    name: "Compatibility probe",
    kind: "STARTABLE",
    spec: {
      launch: {
        management: "process",
        groupSize: 1,
        resources: [{ kind: "none" }],
        labels: [],
        commands: [{ start: ["true"], stop: ["true"] }],
        readiness: { path: "/", expectedStatus: 200, timeoutMs: 1_000 },
        health: { intervalMs: 5_000, failureThreshold: 1, successThreshold: 1 },
      },
    },
  });
  try {
    const input = { runtimeId: runtime.id, nodeIds: [nodeId] };
    const result = await client.runtimes.start({ ...input, preview: true });
    assert.equal(result.mode, "preview", "runtime start must not apply during preview");
    assert.deepEqual(result.preview.starts, [], "runtime start placed work on an update-only node");
    assert.deepEqual(result.preview.stops, [], "runtime start planned to stop work");
    assert.deepEqual(result.preview.refusals, [
      { reason: "upgrade_wsmp", subjectId: nodeId, message: needsUpdate },
    ]);
    await assert.rejects(
      () => client.runtimes.start({ ...input, fingerprint: result.preview.fingerprint }),
      (error) => assertNeedsUpdate(error, nodeId, "runtime start"),
      "runtime start must refuse update-only work",
    );
  } finally {
    await client.runtimes.delete({ runtimeId: runtime.id, confirm: "DELETE" });
  }
}

/** Mint a short-lived, node-scoped PAT through the owner's production API. */
async function assertMcpFileReadRefused({ client, nodeId, url, fetchMcp }) {
  const { token, secret } = await client.access.agentTokens.create({
    name: "Update channel compatibility probe",
    scopes: ["read", "files"],
    nodeIds: [nodeId],
    expiresAt: new Date(Date.now() + 600_000).toISOString(),
  });
  let revokeFailed = false;
  try {
    const response = await fetchMcp(new URL("/mcp", url), {
      method: "POST",
      headers: {
        authorization: `Bearer ${secret}`,
        "content-type": "application/json",
        accept: "application/json",
        "mcp-method": "tools/call",
        "mcp-name": "node_file_read",
        "mcp-protocol-version": "2026-07-28",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: "compat-file-read",
        method: "tools/call",
        params: {
          name: "node_file_read",
          arguments: { nodeId, path: "/wsmp-compat-probe", op: "read" },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "wsmp-compat", version: "1" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
      signal: AbortSignal.timeout(10_000),
    });
    assert.equal(response.status, 200, "MCP probe must reach the tool handler");
    const body = await response.json();
    assert.equal(body.jsonrpc, "2.0");
    assert.equal(body.id, "compat-file-read");
    assert.equal(body.error, undefined, "MCP probe failed before tool dispatch");
    assert.equal(body.result?.isError, true, "MCP file read must refuse update-only work");
    const error = body.result.structuredContent?.error;
    assertNeedsUpdate(
      { code: error?.code, data: error, message: error?.message },
      nodeId,
      "MCP file read",
    );
    assert.deepEqual(body.result.content, [{ type: "text", text: `upgrade_wsmp: ${needsUpdate}` }]);
  } finally {
    try {
      await client.access.agentTokens.revoke({ agentTokenId: token.id });
    } catch (error) {
      console.error("MCP token revoke failed:", error instanceof Error ? error.name : "Error");
      revokeFailed = true;
    }
  }
  if (revokeFailed) throw new Error("MCP token revoke failed");
}

/** Exercise authenticated browser/MCP procedures, not the relay gate directly. */
export async function assertUpdateOnlyWorkRefused({
  client,
  nodeId,
  observer,
  url,
  fetchMcp = fetch,
  settle = () => new Promise((resolve) => setTimeout(resolve, 250)),
}) {
  const connection = observer.connections.at(-1);
  assert.equal(connection?.updateOnly, true, "work probes need the update-only connection");
  assert.equal(connection.closed, false);
  const before = connection.serverTypes.length;
  const knownTypes = new Set(connection.serverTypes);
  // The caller waits for the first heartbeat before capturing this baseline.
  assert(knownTypes.has("heartbeat.pong"), "wait for a heartbeat before work probes");
  for (const [name, request] of [
    [
      "command run",
      () =>
        client.nodes.commands.run({ nodeId, command: ["echo", "compat-probe"], confirm: "RUN" }),
    ],
    ["terminal ticket", () => client.nodes.terminals.openTicket({ nodeId, cols: 80, rows: 24 })],
    [
      "secret set",
      () =>
        client.nodes.secrets.set({
          nodeId,
          name: "WSMP_SECRET_COMPAT_PROBE",
          value: "compat-probe",
        }),
    ],
  ]) {
    await assert.rejects(
      request,
      (error) => assertNeedsUpdate(error, nodeId, name),
      `${name} must refuse update-only work`,
    );
  }
  await assertRuntimeStartRefused(client, nodeId);
  await assertMcpFileReadRefused({ client, nodeId, url, fetchMcp });
  await settle(); // Give any queued outbound work time to reach the transparent observer.
  if (observer.error) throw observer.error;
  assert.equal(observer.connections.at(-1), connection, "work probes changed the relay connection");
  assert.equal(connection.closed, false, "work probes closed the relay connection");
  assert.deepEqual(
    connection.serverTypes.slice(before).filter((type) => !knownTypes.has(type)),
    [],
    "work probes sent new server→node frame types",
  );
}

/** Equal current protocols keep full access; older releases need updates after a real bump too. */
export function assertRelayAccess({ mode, nodeProtocol, serverProtocol, relayAccess }) {
  assert(["current", "bump"].includes(mode));
  const parts = (version) => {
    assert.match(version, /^\d{1,4}\.\d{1,4}$/);
    return version.split(".").map(Number);
  };
  const [nodeMajor, nodeMinor] = parts(nodeProtocol);
  const [serverMajor, serverMinor] = parts(serverProtocol);
  const order = nodeMajor - serverMajor || nodeMinor - serverMinor;
  assert(order <= 0, "server under test is older than the released CLI");
  if (mode === "bump") assert(order < 0, "bump mode must use a newer protocol");
  const updateOnly = mode === "bump" || order < 0;
  if (updateOnly) assert.equal(relayAccess, "update_only");
  else
    assert(
      relayAccess === "full" || relayAccess === undefined,
      "matching current protocol must have full access",
    );
  return updateOnly;
}
