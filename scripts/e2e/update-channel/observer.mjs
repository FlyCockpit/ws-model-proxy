import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { createServer, request as httpRequest, ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";

// Required keys are the fixture intersection; allowed keys are their union plus
// documented optional extensions. This stays independent of current relay schemas.
async function frozenShapes(root) {
  const directory = join(root, "apps/cli/tests/fixtures/update-channel-v1/server-to-node");
  const shapes = new Map();
  for (const file of await readdir(directory)) {
    if (!file.endsWith(".json")) continue;
    const frame = JSON.parse(await readFile(join(directory, file), "utf8"));
    const keys = Object.keys(frame);
    const shape = shapes.get(frame.type);
    shapes.set(frame.type, {
      allowed: new Set([...(shape?.allowed ?? []), ...keys]),
      required: new Set(shape ? [...shape.required].filter((key) => keys.includes(key)) : keys),
    });
  }
  assert.equal(shapes.size, 7, "expected the seven frozen v1 frame types");
  for (const [type, keys] of [
    ["hello.ok", ["access", "serverProtocolVersion"]],
    ["protocol.error", ["requestId"]],
  ]) {
    for (const key of keys) {
      shapes.get(type).allowed.add(key);
      shapes.get(type).required.delete(key);
    }
  }
  return shapes;
}

function validateFrozenFrame(shapes, frame, binary) {
  assert(!binary, "update-only server sent a binary frame");
  const shape = shapes.get(frame?.type);
  assert(shape, "update-only server sent a frame outside v1");
  assert(
    Object.keys(frame).every((key) => shape.allowed.has(key)),
    `update-only server sent ${frame.type} with an unknown key`,
  );
  assert(
    [...shape.required].every((key) => Object.hasOwn(frame, key)),
    `update-only server sent ${frame.type} without a required key`,
  );
  validateFrozenValues(frame);
}

// Hand-written value checks: docs/update-channel.md is the source for frozen v1.
// Do not import server schemas: the observer must catch drift in those schemas too.
function validateFrozenValues(frame) {
  const string = (value, min, max) =>
    typeof value === "string" && value.length >= min && value.length <= max;
  const matches = (value, pattern) => typeof value === "string" && pattern.test(value);
  const relayId = (value) => string(value, 1, 128) && value === value.trim();
  const protocol = (value) => matches(value, /^\d{1,4}\.\d{1,4}$/);
  const base64url16 = (value) => matches(value, /^[A-Za-z0-9_-]{21}[AQgw]$/);
  const url = (value, artifact = false) => {
    if (!string(value, 1, 2048)) return false;
    try {
      const parsed = new URL(value);
      return (
        !artifact ||
        (!parsed.username &&
          !parsed.password &&
          (parsed.protocol === "https:" ||
            (parsed.protocol === "http:" &&
              ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname))))
      );
    } catch {
      return false;
    }
  };
  const isoTime = (value) => {
    if (!matches(value, /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?Z$/))
      return false;
    const date = new Date(value);
    return (
      Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) === value.slice(0, 19)
    );
  };
  let valid = false;
  switch (frame.type) {
    case "hello.challenge":
      valid = base64url16(frame.nonce) && url(frame.origin);
      break;
    case "hello.ok":
      valid =
        relayId(frame.id) &&
        protocol(frame.protocolVersion) &&
        matches(frame.nodeId, /^[A-Za-z0-9_-]{1,64}$/) &&
        ["expect", "none"].includes(frame.definitionSync) &&
        (frame.access === undefined
          ? frame.serverProtocolVersion === undefined
          : frame.access === "update_only" &&
            protocol(frame.serverProtocolVersion) &&
            frame.definitionSync === "none");
      break;
    case "protocol.error":
      valid =
        frame.failure === "protocol_error" &&
        [
          "upgrade_cli",
          "upgrade_server",
          "identity_mismatch",
          "access_denied",
          "malformed",
          "internal",
        ].includes(frame.code) &&
        string(frame.message, 1, 1000) &&
        Array.isArray(frame.supportedVersions) &&
        frame.supportedVersions.length <= 8 &&
        frame.supportedVersions.every(protocol) &&
        (frame.requestId === undefined || relayId(frame.requestId));
      break;
    case "heartbeat.pong":
      valid = relayId(frame.id) && isoTime(frame.receivedAt);
      break;
    case "trust.lower":
      valid = relayId(frame.id) && isoTime(frame.requestedAt);
      break;
    case "agent.update":
      valid =
        base64url16(frame.updateId) &&
        string(frame.version, 1, 64) &&
        matches(
          frame.version,
          /^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:[-+][0-9A-Za-z.+-]+)?$/,
        ) &&
        url(frame.artifactUrl, true) &&
        matches(frame.sha256, /^[0-9a-f]{64}$/) &&
        (frame.signature === null || string(frame.signature, 1, 4096)) &&
        typeof frame.force === "boolean" &&
        Number.isInteger(frame.rollbackAfterSecs) &&
        frame.rollbackAfterSecs >= 30 &&
        frame.rollbackAfterSecs <= 600;
      break;
    case "agent.update.ack":
      valid = base64url16(frame.updateId);
      break;
  }
  assert(valid, `update-only server sent ${frame.type} with invalid v1 values`);
}

function expectedUpdateOnly(nodeProtocol, serverProtocol) {
  assert(
    typeof nodeProtocol === "string" && /^\d{1,4}\.\d{1,4}$/.test(nodeProtocol),
    "node hello has an invalid protocolVersion",
  );
  const [nodeMajor, nodeMinor] = nodeProtocol.split(".").map(Number);
  const [serverMajor, serverMinor] = serverProtocol.split(".").map(Number);
  const order = nodeMajor - serverMajor || nodeMinor - serverMinor;
  assert(nodeMajor >= 4 && order <= 0, "node hello has an unsupported protocolVersion");
  return order < 0;
}

/** Transparent loopback proxy. It records only update phases and hello negotiation,
 * never credentials, signatures, terminal keys, or other node work.
 */
export async function observeRelay({ root, backendPort, serverProtocol }) {
  assert.match(serverProtocol, /^\d{1,4}\.\d{1,4}$/);
  const { WebSocket, WebSocketServer } = createRequire(join(root, "apps/server/package.json"))(
    "ws",
  );
  const shapes = await frozenShapes(root);
  const sockets = new Set();
  const peers = new Set();
  const observer = {
    progress: [],
    hellos: [],
    nodeProtocols: [],
    serverTypes: [],
    acknowledgements: [],
    connections: [],
    violations: [],
  };
  const server = createServer((incoming, outgoing) => {
    const forwarded = httpRequest(
      {
        hostname: "127.0.0.1",
        port: backendPort,
        method: incoming.method,
        path: incoming.url,
        headers: incoming.headers,
      },
      (response) => {
        outgoing.writeHead(response.statusCode, response.headers);
        response.pipe(outgoing);
      },
    );
    forwarded.on("error", () => {
      outgoing.writeHead(502);
      outgoing.end();
    });
    incoming.pipe(forwarded);
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  const websocketServer = new WebSocketServer({
    noServer: true,
    handleProtocols: (_protocols, incoming) => incoming.compatProtocol,
  });
  const recordViolation = (error) => {
    observer.error ??= error;
    observer.violations.push(error.message);
  };
  const validateServerFrame = (connection, frame, binary) => {
    validateFrozenFrame(shapes, frame, binary);
    if (frame.type === "hello.ok") {
      assert.equal(
        frame.access,
        "update_only",
        "update-only hello.ok must grant update_only access",
      );
      assert.equal(
        frame.serverProtocolVersion,
        serverProtocol,
        "update-only hello.ok has the wrong serverProtocolVersion",
      );
      assert.equal(
        frame.protocolVersion,
        connection.summary.nodeProtocol,
        "update-only hello.ok has the wrong protocolVersion",
      );
      assert.equal(
        frame.definitionSync,
        "none",
        "update-only hello.ok must disable definitionSync",
      );
    }
  };
  const record = (connection, direction, bytes, binary) => {
    const frame = binary ? null : JSON.parse(bytes.toString());
    if (direction === "server") {
      connection.summary.serverTypes.push(binary ? "<binary>" : frame?.type);
      if (frame?.type === "hello.ok") {
        connection.summary.helloOk = frame;
        observer.hellos.push(frame);
      }
      if (!binary) {
        observer.serverTypes.push(frame.type);
        if (frame.type === "agent.update.ack")
          observer.acknowledgements.push({ updateId: frame.updateId });
      }
      if (connection.summary.updateOnly === undefined) connection.pending.push([frame, binary]);
      else if (connection.summary.updateOnly) validateServerFrame(connection, frame, binary);
    }
    if (binary) return;
    if (direction === "node" && frame.type === "hello") {
      observer.nodeProtocols.push(frame.protocolVersion);
      connection.summary.nodeProtocol = frame.protocolVersion;
      // Restrictions come from the node's protocol, never from the server's claim.
      connection.summary.updateOnly = expectedUpdateOnly(frame.protocolVersion, serverProtocol);
      for (const [prior, wasBinary] of connection.pending.splice(0)) {
        if (!connection.summary.updateOnly) continue;
        try {
          validateServerFrame(connection, prior, wasBinary);
        } catch (error) {
          recordViolation(error);
        }
      }
    }
    if (direction === "node" && frame.type === "agent.update.progress") {
      observer.progress.push({
        updateId: frame.updateId,
        phase: frame.phase,
        reason: frame.reason,
      });
    }
  };
  server.on("upgrade", (incoming, socket, head) => {
    const summary = { serverTypes: [], updateOnly: undefined, closed: false };
    observer.connections.push(summary);
    const connection = { pending: [], summary };
    const recordSafely = (direction, bytes, binary) => {
      try {
        record(connection, direction, bytes, binary);
      } catch (error) {
        recordViolation(error);
      }
    };
    const offered = incoming.headers["sec-websocket-protocol"]
      ?.split(",")
      .map((value) => value.trim());
    const upstream = new WebSocket(`ws://127.0.0.1:${backendPort}${incoming.url}`, offered, {
      headers: {
        authorization: incoming.headers.authorization,
        ...(incoming.headers.origin ? { origin: incoming.headers.origin } : {}),
      },
    });
    peers.add(upstream);
    const pending = [];
    let downstream;
    let refused = false;
    upstream.once("unexpected-response", (_request, response) => {
      // ws leaves non-101 responses to this listener. Preserve the HTTP refusal so
      // released clients can still parse the frozen 426 JSON and upgrade instructions.
      refused = true;
      summary.closed = true;
      const outgoing = new ServerResponse(incoming);
      outgoing.assignSocket(socket);
      outgoing.sendDate = false;
      // Suppress implicit headers; writeHead supplies only the upstream's raw list.
      outgoing.removeHeader("connection");
      outgoing.removeHeader("content-length");
      outgoing.removeHeader("transfer-encoding");
      outgoing.shouldKeepAlive = false;
      outgoing.writeHead(response.statusCode, response.statusMessage, response.rawHeaders);
      response.on("error", () => socket.destroy());
      outgoing.once("finish", () => {
        socket.end();
        upstream.terminate();
      });
      response.pipe(outgoing);
    });
    upstream.on("message", (bytes, binary) => {
      recordSafely("server", bytes, binary);
      if (downstream?.readyState === WebSocket.OPEN) downstream.send(bytes, { binary });
      else pending.push([bytes, binary]);
    });
    upstream.once("open", () => {
      try {
        assert(offered?.includes(upstream.protocol), "server did not echo an offered subprotocol");
      } catch (error) {
        observer.error = error;
        socket.destroy();
        upstream.terminate();
        return;
      }
      incoming.compatProtocol = upstream.protocol;
      websocketServer.handleUpgrade(incoming, socket, head, (peer) => {
        downstream = peer;
        peers.add(peer);
        peer.on("message", (bytes, binary) => {
          recordSafely("node", bytes, binary);
          if (upstream.readyState === WebSocket.OPEN) upstream.send(bytes, { binary });
        });
        peer.on("close", () => {
          peers.delete(peer);
          upstream.close();
        });
        peer.on("error", (error) => {
          observer.error = error;
          upstream.terminate();
        });
        for (const [bytes, binary] of pending) peer.send(bytes, { binary });
      });
    });
    upstream.on("close", () => {
      connection.pending = [];
      summary.closed = true;
      peers.delete(upstream);
      downstream?.close();
      if (!refused) socket.destroy();
    });
    upstream.on("error", (error) => {
      if (refused) return;
      observer.error = error;
      socket.destroy();
      downstream?.terminate();
    });
    socket.once("close", () => upstream.terminate());
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  observer.url = `http://127.0.0.1:${server.address().port}`;
  observer.close = async () => {
    for (const peer of peers) peer.terminate();
    for (const socket of sockets) socket.destroy();
    websocketServer.close();
    await new Promise((resolve) => server.close(resolve));
  };
  return observer;
}
