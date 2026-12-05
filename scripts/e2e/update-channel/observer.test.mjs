import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer, request as httpRequest, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { observeRelay } from "./observer.mjs";

const fixtureRoot = new URL(
  "../../../apps/cli/tests/fixtures/update-channel-v1/server-to-node/",
  import.meta.url,
);
const updateHello = JSON.parse(
  await readFile(new URL("hello.ok-update-only.json", fixtureRoot), "utf8"),
);
const fullHello = JSON.parse(await readFile(new URL("hello.ok.json", fixtureRoot), "utf8"));

test("observer relays non-101 upgrade status, raw headers and refusal bytes unchanged", async (t) => {
  for (const status of [426, 401, 429]) {
    await t.test(String(status), async () => {
      const body = Buffer.from(
        JSON.stringify({
          type: "protocol.error",
          failure: "protocol_error",
          code: "upgrade_cli",
          message: "Update wsmp, then reconnect.\nKeep these bytes: →",
          supportedVersions: ["4.0"],
          supportedSubprotocol: "ws-model-proxy.relay.v4",
        }),
      );
      const headers = [
        "Content-Type",
        "application/json; charset=utf-8",
        ...(status === 429
          ? ["Transfer-Encoding", "chunked"]
          : ["Content-Length", String(body.length)]),
        ...(status === 426 ? [] : ["Connection", status === 401 ? "keep-alive" : "close"]),
        ...(status === 426 ? [] : ["Date", "Fri, 04 Dec 2026 12:00:00 GMT"]),
        "Retry-After",
        "30",
        "WWW-Authenticate",
        'Bearer realm="wsmp"',
        "X-Compat",
        "first",
        "X-Compat",
        "second",
      ];
      const backend = createServer();
      backend.on("upgrade", (incoming, socket) => {
        const outgoing = new ServerResponse(incoming);
        outgoing.assignSocket(socket);
        outgoing.sendDate = false;
        outgoing.removeHeader("connection");
        outgoing.once("finish", () => socket.end());
        outgoing.writeHead(status, "Compatibility refusal", headers);
        outgoing.write(body.subarray(0, 17));
        setImmediate(() => outgoing.end(body.subarray(17)));
      });
      await new Promise((resolve) => backend.listen(0, "127.0.0.1", resolve));
      const root = fileURLToPath(new URL("../../../", import.meta.url));
      const observer = await observeRelay({
        root,
        backendPort: backend.address().port,
        serverProtocol: "5.0",
      });
      try {
        const response = await new Promise((resolve, reject) => {
          const request = httpRequest(
            new URL("/api/cli/ws", observer.url),
            {
              headers: {
                connection: "Upgrade",
                upgrade: "websocket",
                "sec-websocket-key": "AAAAAAAAAAAAAAAAAAAAAA==",
                "sec-websocket-version": "13",
                "sec-websocket-protocol": "ws-model-proxy.relay.v4",
                authorization: "Bearer refusal-test",
              },
            },
            (incoming) => {
              const chunks = [];
              incoming.on("data", (chunk) => chunks.push(chunk));
              incoming.once("error", reject);
              incoming.once("end", () =>
                resolve({
                  status: incoming.statusCode,
                  statusMessage: incoming.statusMessage,
                  headers: incoming.rawHeaders,
                  body: Buffer.concat(chunks),
                }),
              );
            },
          );
          request.setTimeout(3_000, () => request.destroy(new Error("refusal timed out")));
          request.once("error", reject);
          request.end();
        });
        assert.equal(response.status, status);
        assert.equal(response.statusMessage, "Compatibility refusal");
        assert.deepEqual(response.headers, headers);
        assert.deepEqual(response.body, body);
        assert.equal(observer.error, undefined);
        assert.deepEqual(observer.violations, []);
        assert.equal(observer.connections[0].closed, true);
        assert.deepEqual(observer.connections[0].serverTypes, []);
      } finally {
        await observer.close();
        backend.closeAllConnections();
        await new Promise((resolve) => backend.close(resolve));
      }
    });
  }
});

test("relay observer preserves subprotocol/authentication and records fast update phases", async () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const { WebSocket, WebSocketServer } = createRequire(
    new URL("../../../apps/server/package.json", import.meta.url),
  )("ws");
  let authorization;
  let cookie;
  const backend = createServer((request, response) => {
    cookie = request.headers.cookie;
    response.setHeader("set-cookie", "session=example; HttpOnly");
    response.end("ok");
  });
  const wss = new WebSocketServer({ server: backend });
  wss.on("connection", (peer, request) => {
    authorization = request.headers.authorization;
    peer.send(
      JSON.stringify({
        type: "hello.challenge",
        nonce: "R2yRttsAJUpvlLneAyhNcg",
        origin: "http://127.0.0.1",
      }),
    );
    peer.on("message", (bytes) => {
      const frame = JSON.parse(bytes.toString());
      if (frame.type === "hello") peer.send(JSON.stringify(updateHello));
    });
  });
  await new Promise((resolve) => backend.listen(0, "127.0.0.1", resolve));
  const observer = await observeRelay({
    root,
    backendPort: backend.address().port,
    serverProtocol: "5.0",
  });
  let peer;
  try {
    const response = await fetch(observer.url, { headers: { cookie: "person=example" } });
    assert.equal(await response.text(), "ok");
    assert.equal(cookie, "person=example");
    assert.deepEqual(response.headers.getSetCookie(), ["session=example; HttpOnly"]);
    peer = new WebSocket(
      observer.url.replace("http:", "ws:") + "/api/cli/ws",
      "ws-model-proxy.relay.v4",
      { headers: { authorization: "Bearer test-credential" } },
    );
    const messages = [];
    peer.on("message", (bytes) => messages.push(JSON.parse(bytes.toString())));
    await new Promise((resolve, reject) => {
      peer.once("open", resolve);
      peer.once("error", reject);
    });
    assert.equal(peer.protocol, "ws-model-proxy.relay.v4");
    peer.send(
      JSON.stringify({
        type: "hello",
        protocolVersion: "4.0",
        identitySignature: "must-not-be-recorded",
      }),
    );
    for (const phase of ["downloading", "verifying", "armed", "swapped", "restarting"])
      peer.send(JSON.stringify({ type: "agent.update.progress", updateId: "test-update", phase }));
    const deadline = Date.now() + 3_000;
    while (Date.now() < deadline && (observer.progress.length !== 5 || messages.length !== 2))
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(authorization, "Bearer test-credential");
    assert.equal(messages[0].type, "hello.challenge");
    assert.equal(observer.hellos[0].access, "update_only");
    assert.deepEqual(observer.nodeProtocols, ["4.0"]);
    assert.deepEqual(
      observer.progress.map((frame) => frame.phase),
      ["downloading", "verifying", "armed", "swapped", "restarting"],
    );
    assert(!JSON.stringify(observer).includes("test-credential"));
    assert(!JSON.stringify(observer).includes("must-not-be-recorded"));
    assert.equal(observer.error, undefined);
  } finally {
    peer?.terminate();
    await observer.close();
    for (const client of wss.clients) client.terminate();
    wss.close();
    backend.closeAllConnections();
    await new Promise((resolve) => backend.close(resolve));
  }
});

async function observeBatches(
  t,
  batches,
  {
    serverProtocol = "5.0",
    nodeProtocols = batches.map(() => "4.0"),
    closeAfterHello = false,
    sendAfterHello = false,
  } = {},
) {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const { WebSocket, WebSocketServer } = createRequire(
    new URL("../../../apps/server/package.json", import.meta.url),
  )("ws");
  const backend = createServer();
  const wss = new WebSocketServer({ server: backend });
  let connection = 0;
  wss.on("connection", (peer) => {
    const batch = batches[connection++];
    const send = () => {
      for (const frame of batch) peer.send(Buffer.isBuffer(frame) ? frame : JSON.stringify(frame));
    };
    if (sendAfterHello) peer.once("message", send);
    else send();
    if (closeAfterHello) peer.once("message", () => peer.close());
  });
  await new Promise((resolve) => backend.listen(0, "127.0.0.1", resolve));
  const observer = await observeRelay({
    root,
    backendPort: backend.address().port,
    serverProtocol,
  });
  const clients = [];
  t.after(async () => {
    for (const client of clients) client.terminate();
    await observer.close();
    for (const client of wss.clients) client.terminate();
    wss.close();
    await new Promise((resolve) => backend.close(resolve));
  });
  for (const batch of batches) {
    const client = new WebSocket(observer.url.replace("http:", "ws:"), "ws-model-proxy.relay.v4", {
      headers: { authorization: "Bearer observer-test" },
    });
    clients.push(client);
    const closed = new Promise((resolve) => client.once("close", resolve));
    const nodeProtocol = nodeProtocols[clients.length - 1];
    if (nodeProtocol !== undefined)
      client.once("open", () =>
        client.send(JSON.stringify({ type: "hello", protocolVersion: nodeProtocol })),
      );
    let received = 0;
    client.on("message", () => received++);
    const deadline = Date.now() + 3_000;
    while (
      (received < batch.length ||
        observer.connections[clients.length - 1]?.nodeProtocol !== nodeProtocol) &&
      Date.now() < deadline
    )
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(received, batch.length, "proxy forwards every injected frame");
    assert.equal(observer.connections[clients.length - 1]?.nodeProtocol, nodeProtocol);
    if (closeAfterHello) await closed;
  }
  return observer;
}

test("observer reports binary frames on an update-only connection", async (t) => {
  const observer = await observeBatches(t, [[updateHello, Buffer.from([1, 2, 3])]]);
  assert.match(observer.error.message, /binary frame/);
  assert.equal(observer.violations.length, 1);
});

test("observer reports unknown keys even on a frozen frame type", async (t) => {
  const observer = await observeBatches(t, [
    [
      updateHello,
      {
        type: "agent.update.ack",
        updateId: "example",
        futureWork: true,
      },
    ],
  ]);
  assert.match(observer.error.message, /unknown key/);
  assert.equal(observer.violations.length, 1);
});

test("observer rejects missing required keys and unknown frame types", async (t) => {
  const observer = await observeBatches(t, [
    [updateHello, { type: "heartbeat.pong", id: "example" }, { type: "future.work" }],
  ]);
  assert.equal(observer.violations.length, 2);
  assert.match(observer.violations[0], /required key/);
  assert.match(observer.violations[1], /outside v1/);
});

test("observer accepts every fixture and documented optional requestId", async (t) => {
  const frames = [];
  for (const file of [
    "hello.challenge",
    "heartbeat.pong",
    "trust.lower",
    "agent.update",
    "agent.update.ack",
    "protocol.error",
  ])
    frames.push(JSON.parse(await readFile(new URL(`${file}.json`, fixtureRoot), "utf8")));
  frames.at(-1).requestId = "request-1";
  const observer = await observeBatches(t, [[frames[0], updateHello, ...frames.slice(1)]]);
  assert.equal(observer.error, undefined);
  assert.deepEqual(observer.violations, []);
});

test("observer also checks the update-only hello itself and frames before it", async (t) => {
  const observer = await observeBatches(t, [
    [Buffer.from([1]), updateHello],
    [{ ...updateHello, futureWork: true }],
  ]);
  assert.equal(observer.violations.length, 2);
  assert.match(observer.violations[0], /binary frame/);
  assert.match(observer.violations[1], /unknown key/);
});

test("observer checks all pending frames when an older-protocol hello closes without hello.ok", async (t) => {
  for (const [nodeProtocol, serverProtocol] of [
    ["4.0", "5.0"],
    ["4.2", "4.10"],
  ]) {
    await t.test(`${nodeProtocol} against ${serverProtocol}`, async (t) => {
      const observer = await observeBatches(
        t,
        [
          [
            await fixture("hello.challenge"),
            Buffer.from([1]),
            { type: "future.work" },
            { type: "heartbeat.pong", id: "example" },
          ],
        ],
        { serverProtocol, nodeProtocols: [nodeProtocol], closeAfterHello: true },
      );
      assert.equal(observer.connections[0].closed, true);
      assert.equal(observer.hellos.length, 0);
      assert.equal(observer.violations.length, 3);
      assert.match(observer.violations[0], /binary frame/);
      assert.match(observer.violations[1], /outside v1/);
      assert.match(observer.violations[2], /required key/);
      assert.equal(observer.error.message, observer.violations[0]);
    });
  }
});

test("each hello uses numeric comparison and rejects newer, pre-v1 and malformed protocols", async (t) => {
  const nodeProtocols = ["4.10", "4.2", "5.0", "3.0", "bad", "4.0"];
  const observer = await observeBatches(
    t,
    nodeProtocols.map(() => [{ type: "future.work" }]),
    { serverProtocol: "4.2", nodeProtocols, closeAfterHello: true },
  );
  assert.equal(observer.violations.length, 5);
  for (const index of [0, 1, 2])
    assert.match(observer.violations[index], /unsupported protocolVersion/);
  assert.match(observer.violations[3], /invalid protocolVersion/);
  assert.match(observer.violations[4], /outside v1/);
  assert.deepEqual(
    observer.connections.map((connection) => connection.updateOnly),
    [undefined, false, undefined, undefined, undefined, true],
  );
  assert.deepEqual(
    observer.connections.map((connection) => connection.nodeProtocol),
    nodeProtocols,
  );
});

test("an older-protocol hello may close after valid frozen frames without a violation", async (t) => {
  const observer = await observeBatches(
    t,
    [[await fixture("hello.challenge"), await fixture("protocol.error")]],
    { serverProtocol: "5.0", nodeProtocols: ["4.0"], closeAfterHello: true },
  );
  assert.equal(observer.error, undefined);
  assert.deepEqual(observer.violations, []);
});

test("access is tracked per connection, even after another connection gets full access", async (t) => {
  const observer = await observeBatches(
    t,
    [
      [
        { ...fullHello, protocolVersion: "5.0" },
        Buffer.from([1]),
        { type: "future.work", extra: true },
      ],
      [updateHello, Buffer.from([2])],
      [
        { ...fullHello, protocolVersion: "5.0" },
        { type: "future.work", extra: true },
      ],
    ],
    { nodeProtocols: ["5.0", "4.0", "5.0"] },
  );
  assert.equal(observer.violations.length, 1);
  assert.match(observer.error.message, /binary frame/);
});

test("rollback reconnect with a full hello and runtime work reports both violations", async (t) => {
  for (const sendAfterHello of [false, true]) {
    await t.test(sendAfterHello ? "live frames" : "buffered frames", async (t) => {
      const observer = await observeBatches(
        t,
        [[updateHello], [fullHello, { type: "runtime.detect", id: "detect-1" }]],
        { closeAfterHello: true, sendAfterHello },
      );
      assert.equal(observer.violations.length, 2);
      assert.match(observer.violations[0], /hello.ok must grant update_only access/);
      assert.match(observer.violations[1], /outside v1/);
      assert.deepEqual(
        observer.connections.map((connection) => connection.updateOnly),
        [true, true],
      );
      assert.equal(observer.connections[1].helloOk.access, undefined);
      assert(observer.connections.every((connection) => connection.closed));
    });
  }
});

test("rollback reconnect with the correct update-only hello stays clean", async (t) => {
  const observer = await observeBatches(
    t,
    [[updateHello], [updateHello, await fixture("heartbeat.pong")]],
    { closeAfterHello: true, sendAfterHello: true },
  );
  assert.equal(observer.error, undefined);
  assert.deepEqual(observer.violations, []);
  assert.deepEqual(
    observer.connections.map((connection) => connection.updateOnly),
    [true, true],
  );
  assert.deepEqual(observer.connections[1].helloOk, updateHello);
});

test("equal-protocol full connections allow current frames and stay clean", async (t) => {
  const observer = await observeBatches(
    t,
    [[fullHello, { type: "runtime.detect", id: "detect-1" }, Buffer.from([1])]],
    { serverProtocol: "4.0", closeAfterHello: true, sendAfterHello: true },
  );
  assert.equal(observer.error, undefined);
  assert.deepEqual(observer.violations, []);
  assert.equal(observer.connections[0].updateOnly, false);
  assert.deepEqual(observer.connections[0].helloOk, fullHello);
});

test("update-only hello negotiation must match both protocols and disable definition sync", async (t) => {
  for (const change of [
    { access: undefined, serverProtocolVersion: undefined },
    { serverProtocolVersion: "5.1" },
    { protocolVersion: "4.1" },
    { definitionSync: "expect" },
  ]) {
    await t.test(JSON.stringify(change), async (t) => {
      const observer = await observeBatches(t, [
        [{ ...updateHello, ...change }, { type: "runtime.detect" }],
      ]);
      assert.equal(observer.violations.length, 2);
      assert.match(observer.violations[0], /hello.ok/);
      assert.match(observer.violations[1], /outside v1/);
      assert.equal(observer.connections[0].updateOnly, true);
    });
  }
});

async function fixture(type) {
  return JSON.parse(await readFile(new URL(`${type}.json`, fixtureRoot), "utf8"));
}

test("observer validates frozen value types, bounds, enums and paired fields independently", async (t) => {
  const invalid = [];
  const change = async (type, key, values) => {
    const original = await fixture(type);
    for (const value of values) invalid.push({ ...original, [key]: value });
  };
  await change("agent.update.ack", "updateId", [
    123,
    null,
    "",
    "a".repeat(22),
    "A".repeat(23),
    "A".repeat(22) + "=",
  ]);
  await change("hello.challenge", "nonce", [123, "example", "a".repeat(22)]);
  await change("hello.challenge", "origin", [
    123,
    "not a URL",
    "https://example.test/" + "x".repeat(2048),
  ]);
  for (const type of ["hello.ok", "heartbeat.pong", "trust.lower"]) {
    await change(type, "id", [123, "", " ", " id", "id ", "x".repeat(129)]);
  }
  await change("hello.ok", "protocolVersion", [4, "4", "12345.0"]);
  await change("hello.ok", "nodeId", [123, "", "a b", "x".repeat(65)]);
  await change("hello.ok", "definitionSync", [true, "all"]);
  invalid.push(
    { ...updateHello, definitionSync: "expect" },
    { ...updateHello, access: "full" },
    { ...updateHello, serverProtocolVersion: 5 },
  );
  const noServer = { ...updateHello };
  delete noServer.serverProtocolVersion;
  const noAccess = { ...updateHello };
  delete noAccess.access;
  invalid.push(noServer, noAccess);
  await change("agent.update", "updateId", [123, "bad"]);
  await change("agent.update", "sha256", [123, "A".repeat(64), "a".repeat(63)]);
  await change("agent.update", "rollbackAfterSecs", ["30", 29, 601, 30.5, null]);
  await change("agent.update", "artifactUrl", [
    123,
    "http://example.test/a",
    "ftp://localhost/a",
    "https://user:password@example.test/a",
    "http://127.0.0.1.example.test/a",
    "https://example.test/" + "x".repeat(2048),
  ]);
  await change("agent.update", "version", [123, "01.0.0", "v1.0.0", "1.0.0-" + "x".repeat(64)]);
  await change("agent.update", "signature", [123, "", "a".repeat(4097)]);
  await change("agent.update", "force", [123, "false", null]);
  await change("heartbeat.pong", "receivedAt", [123, "yesterday", "2026-02-30T12:00:00Z"]);
  await change("trust.lower", "requestedAt", [null, "2026-01-01", "2026-01-01T24:00:00Z"]);
  await change("protocol.error", "failure", [123, "error"]);
  await change("protocol.error", "code", [123, "future_code"]);
  await change("protocol.error", "message", [123, "", "x".repeat(1001)]);
  await change("protocol.error", "supportedVersions", ["4.0", [4], ["bad"], Array(9).fill("4.0")]);
  await change("protocol.error", "requestId", [123, "", "x".repeat(129)]);
  const observer = await observeBatches(t, [[updateHello, ...invalid]]);
  assert.equal(observer.violations.length, invalid.length);
  assert(observer.violations.every((message) => message.includes("invalid v1 values")));
});

test("observer accepts frozen boundary values and records acknowledgements by update id", async (t) => {
  const update = await fixture("agent.update");
  const ack = await fixture("agent.update.ack");
  const error = await fixture("protocol.error");
  const frames = [
    ...[30, 600].map((rollbackAfterSecs) => ({ ...update, rollbackAfterSecs })),
    ...["http://localhost/a", "http://127.0.0.1/a", "http://[::1]/a", "https://example.test/a"].map(
      (artifactUrl) => ({ ...update, artifactUrl }),
    ),
    { ...update, signature: "x", force: true, version: "1.0.0-rc.1+test" },
    {
      ...error,
      requestId: "x".repeat(128),
      message: "x".repeat(1000),
      supportedVersions: Array(8).fill("9999.9999"),
    },
    ...[
      "upgrade_cli",
      "upgrade_server",
      "identity_mismatch",
      "access_denied",
      "malformed",
      "internal",
    ].map((code) => ({ ...error, code })),
    { ...ack, updateId: "A".repeat(22) },
    ack,
  ];
  const observer = await observeBatches(
    t,
    [[updateHello, ...frames], [{ ...fullHello, protocolVersion: "5.0" }]],
    { nodeProtocols: ["4.0", "5.0"] },
  );
  assert.equal(observer.error, undefined);
  assert.deepEqual(observer.acknowledgements, [
    { updateId: "A".repeat(22) },
    { updateId: ack.updateId },
  ]);
  assert.equal(observer.connections.length, 2);
  assert.equal(observer.connections[0].updateOnly, true);
  assert.equal(observer.connections[1].updateOnly, false);
  assert(observer.connections[0].serverTypes.includes("agent.update.ack"));
  assert(!observer.connections[1].serverTypes.includes("agent.update.ack"));
});
