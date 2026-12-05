import { beforeEach, describe, expect, it, vi } from "vitest";

const release = vi.hoisted(() => ({ version: "4.0" }));
vi.mock("./current-protocol.js", () => ({
  currentRelayProtocolVersion: () => release.version,
  currentRelaySubprotocol: () => `ws-model-proxy.relay.v${release.version.split(".")[0]}`,
}));

import { selectWebSocketSubprotocol } from "../../websocket-subprotocols.js";
import { parseRelaySubprotocolHeader } from "../protocol.js";
import {
  acceptedRelaySubprotocols,
  classifyRelayHello,
  compareProtocolVersions,
  helloSubprotocolRefusal,
  updateChannelAllowsOutbound,
} from "./access.js";

beforeEach(() => {
  release.version = "4.0";
});
describe("update channel negotiation", () => {
  it.each([
    ["4.9", "4.10", -1],
    ["9.99", "10.0", -1],
    ["5.0", "4.99", 1],
    ["4.0", "4.0", 0],
    ["bad", "4.0", null],
    ["4", "4.0", null],
    ["4.0.0", "4.0", null],
    ["04.0", "4.0", null],
    ["4.00", "4.0", null],
  ])("compares %s and %s numerically", (a, b, expected) => {
    expect(compareProtocolVersions(a, b)).toBe(expected);
  });
  it.each(["4.1", "5.0"])("keeps 4.0 update access on a %s server", (version) => {
    release.version = version;
    expect(classifyRelayHello("4.0")).toBe("update_only");
    expect(classifyRelayHello(version)).toBe("full");
    expect(classifyRelayHello("3.99")).toBe("upgrade_cli");
    expect(classifyRelayHello("99.0")).toBe("upgrade_server");
    expect(classifyRelayHello("garbage")).toBe("upgrade_cli");
  });
  it.each(["04.0", "4.00"])("refuses noncanonical %s before negotiating access", (version) => {
    for (const current of ["4.0", "5.0"]) {
      release.version = current;
      expect(classifyRelayHello(version)).toBe("upgrade_cli");
    }
  });
  it("refuses a newer node, including numeric minor bumps", () => {
    expect(classifyRelayHello("5.0")).toBe("upgrade_server");
    expect(classifyRelayHello("4.10")).toBe("upgrade_server");
    expect(classifyRelayHello("4.0\n")).toBe("upgrade_cli");
  });
  it("accepts and echoes every supported update subprotocol in the upgrade and middleware", () => {
    release.version = "6.0";
    expect([...acceptedRelaySubprotocols()].sort()).toEqual(
      [4, 5, 6].map((v) => `ws-model-proxy.relay.v${v}`),
    );
    for (const major of [4, 5, 6]) {
      const protocol = `ws-model-proxy.relay.v${major}`;
      expect(selectWebSocketSubprotocol(new Set([protocol]), "/api/cli/ws")).toBe(protocol);
      expect(parseRelaySubprotocolHeader(protocol).supported).toBe(true);
    }
    for (const protocol of [
      "ws-model-proxy.relay.v3",
      "ws-model-proxy.relay.v7",
      "ws-model-proxy.relay.v04",
      "garbage",
    ])
      expect(selectWebSocketSubprotocol(new Set([protocol]), "/api/cli/ws")).toBe(false);
  });
  it.each([
    ["4.0", "ws-model-proxy.relay.v4", null],
    ["4.10", "ws-model-proxy.relay.v4", null],
    ["5.0", "ws-model-proxy.relay.v4", "upgrade_server"],
    ["4.0", "ws-model-proxy.relay.v5", "upgrade_cli"],
    ["5.0", "", "upgrade_cli"],
    ["5.0", "ws-model-proxy.relay.v05", "upgrade_cli"],
  ])("hello %s is bound to accepted %s", (hello, subprotocol, expected) => {
    expect(helloSubprotocolRefusal(hello, subprotocol)).toBe(expected);
  });
  it("allows only the frozen outbound types, including against future unknown types", () => {
    for (const type of [
      "hello.challenge",
      "hello.ok",
      "protocol.error",
      "heartbeat.pong",
      "trust.lower",
      "agent.update",
      "agent.update.ack",
    ])
      expect(updateChannelAllowsOutbound(type)).toBe(true);
    for (const type of [
      "term.open",
      "file.op",
      "exec.start",
      "relay.request",
      "runtime.define",
      "secret.set",
      "stt.open",
      "future.frame",
    ])
      expect(updateChannelAllowsOutbound(type)).toBe(false);
  });
});
