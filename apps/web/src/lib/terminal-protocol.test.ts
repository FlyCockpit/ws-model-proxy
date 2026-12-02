import { describe, expect, it } from "vitest";

import {
  decodeSealedFrame,
  encodeSealedFrame,
  parseTerminalServerMessage,
  TERMINAL_INPUT_FRAME_MAX_BYTES,
  TYPED_COMMAND_MAX_BYTES,
  typableCommand,
  typedCommandRefusal,
} from "./terminal-protocol";

describe("typableCommand", () => {
  it("allows ASCII, tabs and inner LF, but no trailing Enter or other characters", () => {
    for (const command of ["echo hello", "printf a\n\tprintf b", "echo\thello"]) {
      expect(typableCommand(command)).toBe(true);
      expect(typedCommandRefusal(command)).toBeNull();
    }
    for (const command of ["", "echo hi\n", "echo café", "echo \u202eevil", "a\x7fb", "a\x9bb"]) {
      expect(typedCommandRefusal(command)).toBe("unsafe");
    }
    for (let code = 0; code < 32; code++) {
      if (code === 9 || code === 10) continue;
      expect(typedCommandRefusal(`a${String.fromCharCode(code)}b`)).toBe("unsafe");
    }
  });

  it("fits the markers in one frame and refuses any line over 2048 bytes", () => {
    expect(TERMINAL_INPUT_FRAME_MAX_BYTES).toBe(256 * 1024);
    expect(TYPED_COMMAND_MAX_BYTES).toBe(256 * 1024 - 12);
    const text = ("a".repeat(2048) + "\n").repeat(129).slice(0, TYPED_COMMAND_MAX_BYTES);
    expect(typedCommandRefusal(text)).toBeNull();
    expect(typedCommandRefusal(text + "a")).toBe("tooLarge");
    expect(typedCommandRefusal("a".repeat(2048))).toBeNull();
    expect(typedCommandRefusal("a".repeat(2049))).toBe("tooLarge");
    expect(typedCommandRefusal("x\n" + "a".repeat(2049) + "\ny")).toBe("tooLarge");
  });
});

function frameWithMetadata(metadata: unknown, body = new Uint8Array([1, 2, 3])): ArrayBuffer {
  const meta = new TextEncoder().encode(JSON.stringify(metadata));
  const out = new Uint8Array(4 + meta.byteLength + body.byteLength);
  new DataView(out.buffer).setUint32(0, meta.byteLength, false);
  out.set(meta, 4);
  out.set(body, 4 + meta.byteLength);
  return out.buffer;
}

describe("parseTerminalServerMessage", () => {
  it("reads opening and attaching with the viewer id", () => {
    expect(
      parseTerminalServerMessage({ type: "opening", terminalId: "t1", viewerId: "v1" }),
    ).toEqual({ type: "opening", terminalId: "t1", viewerId: "v1", requestId: null });
    expect(parseTerminalServerMessage({ type: "opening", terminalId: "t1" })).toEqual({
      type: "opening",
      terminalId: "t1",
      viewerId: null,
      requestId: null,
    });
    // The request id of the `open` it answers.
    expect(
      parseTerminalServerMessage({ type: "opening", terminalId: "t1", requestId: "open_1" }),
    ).toMatchObject({ requestId: "open_1" });
    expect(
      parseTerminalServerMessage({ type: "attaching", terminalId: "t1", viewerId: "v2" }),
    ).toEqual({ type: "attaching", terminalId: "t1", viewerId: "v2" });
    expect(parseTerminalServerMessage({ type: "attaching", terminalId: "t1" })).toBeNull();
  });

  it("reads viewers and rejects an unknown writer label", () => {
    expect(
      parseTerminalServerMessage({ type: "viewers", terminalId: "t1", count: 3, writer: "other" }),
    ).toEqual({ type: "viewers", terminalId: "t1", count: 3, writer: "other" });
    expect(
      parseTerminalServerMessage({ type: "viewers", terminalId: "t1", count: 1, writer: "me" }),
    ).toBeNull();
    expect(
      parseTerminalServerMessage({ type: "viewers", terminalId: "t1", count: -1, writer: "none" }),
    ).toBeNull();
  });

  it("reads the detached reason", () => {
    expect(
      parseTerminalServerMessage({ type: "detached", terminalId: "t1", reason: "slow" }),
    ).toEqual({ type: "detached", terminalId: "t1", reason: "slow" });
    expect(
      parseTerminalServerMessage({ type: "detached", terminalId: "t1", reason: "self" }),
    ).toEqual({ type: "detached", terminalId: "t1", reason: "self" });
    expect(parseTerminalServerMessage({ type: "detached", terminalId: "t1" })).toEqual({
      type: "detached",
      terminalId: "t1",
      reason: null,
    });
  });

  it("reads a close confirmation with its request id", () => {
    expect(
      parseTerminalServerMessage({ type: "closed", terminalId: "t1", requestId: "close_1" }),
    ).toEqual({ type: "closed", terminalId: "t1", requestId: "close_1" });
    expect(parseTerminalServerMessage({ type: "closed" })).toBeNull();
  });

  it("reads the request id an error answers, with or without a terminal", () => {
    expect(
      parseTerminalServerMessage({ type: "error", code: "rate_limited", requestId: "close_1" }),
    ).toMatchObject({ code: "rate_limited", terminalId: null, requestId: "close_1" });
  });

  it("reads viewer fields on listed terminals and the CLI identity", () => {
    const parsed = parseTerminalServerMessage({
      type: "terminals",
      clis: [
        {
          cliDeviceId: "c1",
          slug: "desk-01",
          publicKey: "pk",
          identityPublicKey: "ik",
          identitySignature: "sig",
        },
        { cliDeviceId: "c2", publicKey: null },
      ],
      terminals: [
        {
          terminalId: "t1",
          cliDeviceId: "c1",
          label: "box",
          viewerAttached: true,
          viewerCount: 2,
          attachedHere: true,
          writerHere: false,
        },
        { terminalId: "t2", cliDeviceId: "c2", viewerAttached: true },
      ],
    });
    expect(parsed).toEqual({
      type: "terminals",
      clis: [
        {
          cliDeviceId: "c1",
          slug: "desk-01",
          publicKey: "pk",
          identityPublicKey: "ik",
          identitySignature: "sig",
        },
        {
          cliDeviceId: "c2",
          slug: null,
          publicKey: null,
          identityPublicKey: null,
          identitySignature: null,
        },
      ],
      pushed: false,
      terminals: [
        {
          terminalId: "t1",
          cliDeviceId: "c1",
          cols: 80,
          rows: 24,
          viewerCount: 2,
          attachedHere: true,
          writerHere: false,
          viewerAttached: true,
        },
        {
          terminalId: "t2",
          cliDeviceId: "c2",
          cols: 80,
          rows: 24,
          viewerCount: 1,
          attachedHere: false,
          writerHere: false,
          viewerAttached: true,
        },
      ],
    });
  });
});

describe("sealed frames", () => {
  it("round-trips a browser frame without an epoch", () => {
    const body = new Uint8Array([9, 8, 7]);
    const decoded = decodeSealedFrame(encodeSealedFrame({ terminalId: "t1", seq: 4, body }));
    expect(decoded).toEqual({ terminalId: "t1", seq: 4, body });
    expect("epoch" in decoded).toBe(false);
  });

  it("keeps the epoch of a broadcast frame", () => {
    const decoded = decodeSealedFrame(
      frameWithMetadata({ type: "term.sealed", terminalId: "t1", seq: 2, epoch: 3 }),
    );
    expect(decoded.epoch).toBe(3);
    expect(decoded.seq).toBe(2);
  });

  it("rejects an out-of-range or non-integer epoch", () => {
    for (const epoch of [0, -1, 1.5, 2 ** 32, "1"]) {
      expect(() =>
        decodeSealedFrame(
          frameWithMetadata({ type: "term.sealed", terminalId: "t1", seq: 1, epoch }),
        ),
      ).toThrow();
    }
  });
});
