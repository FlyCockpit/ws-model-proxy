// @vitest-environment jsdom

import { webcrypto } from "node:crypto";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import {
  TERMINAL_BROWSER_BINARY_BUDGET,
  TERMINAL_BROWSER_BINARY_WINDOW_MS,
  TERMINAL_BROWSER_JSON_WINDOW_MS,
} from "@ws-model-proxy/config/terminal-socket-policy";
import { Terminal } from "@xterm/xterm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  base64UrlToBytes,
  buildCliIdentityStatement,
  bytesToBase64Url,
  cliIdentityFingerprint,
  DIRECTION_BROWSER_TO_CLI,
  DIRECTION_CLI_TO_BROWSER,
  decodeTerminalPlaintextV2,
  deriveTerminalSessionKeysV2,
  encodeTerminalData,
  encodeTerminalOutputKey,
  encodeTerminalResize,
  generateEphemeralHandshake,
  importEcdhPublicRaw,
  importTerminalOutputKey,
  openTerminalBytesV2,
  sealTerminalBroadcast,
  sealTerminalBytesV2,
  type TerminalSessionKeys,
} from "@/hooks/use-terminal-crypto";
import type { TerminalSendResult, TerminalSocketHandlers } from "@/hooks/use-terminal-socket";
import { useXterm } from "@/hooks/use-xterm";
import { createMemoryCliPinStore } from "@/lib/terminal-cli-identity";
import { CopyOutGate, createReplayAwareWriter } from "@/lib/terminal-copy-out";
import {
  encodeTerminalImageControl,
  TERMINAL_IMAGE_PASTE,
  TerminalImageTransfer,
} from "@/lib/terminal-images";
import {
  decodeSealedFrame,
  type ListedCli,
  type SealedTerminalFrame,
  type TerminalClientMessage,
  TYPED_COMMAND_MAX_BYTES,
} from "@/lib/terminal-protocol";

import {
  BROWSER_IDENTITY_UNAVAILABLE,
  STEP_DETACHED,
  type TerminalOutputEvent,
  useTerminalSessions,
} from "./use-terminal-sessions";

const socket = vi.hoisted(() => ({
  handlers: null as TerminalSocketHandlers | null,
  /** What the socket did with the message; `sent` unless a test says otherwise. */
  send: vi.fn<(message: TerminalClientMessage) => TerminalSendResult>(() => "sent"),
  sendFrame: vi.fn<(frame: ArrayBuffer) => boolean>(() => true),
}));

const identity = vi.hoisted(() => ({
  status: "ready" as "loading" | "ready" | "failed",
  publicKey: () => null,
  sign: async () => null,
}));

vi.mock("@/hooks/use-terminal-socket", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-terminal-socket")>()),
  useTerminalSocket: (_enabled: boolean, handlers: TerminalSocketHandlers) => {
    socket.handlers = handlers;
    return { status: "open", send: socket.send, sendFrame: socket.sendFrame };
  },
}));

/**
 * A barrier on the browser's sealing: the next browser-to-CLI frame whose plaintext contains
 * `text` waits in sealing until `release` resolves (`entered` runs once it is waiting).
 */
const sealing = vi.hoisted(() => ({
  hold: null as null | { text: string; entered: () => void; release: Promise<void> },
}));

vi.mock("@/hooks/use-terminal-crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/hooks/use-terminal-crypto")>();
  return {
    ...actual,
    useTerminalIdentity: () => identity,
    sealTerminalBytesV2: async (...args: Parameters<typeof actual.sealTerminalBytesV2>) => {
      const hold = sealing.hold;
      const [input] = args;
      if (
        hold &&
        input.direction === actual.DIRECTION_BROWSER_TO_CLI &&
        new TextDecoder().decode(input.plaintext).includes(hold.text)
      ) {
        sealing.hold = null;
        hold.entered();
        await hold.release;
      }
      return actual.sealTerminalBytesV2(...args);
    },
  };
});

const TERMINAL_ID = "dGVybWluYWwtaWQtMDAwMQ";
const VIEWER_ID = "dmlld2VyLWlkLTAwMDAwMQ";
const CLI_ID = "cli-1";
/** A terminal ticket as `nodes.terminals.openTicket` returns it. */
const TICKET = "dGlja2V0LXRpY2tldC10aWNrZXQtdGlja2V0LXRpY2s";
const CLI_SLUG = "desk-01";
const decoder = new TextDecoder();

beforeAll(() => {
  // jsdom has no SubtleCrypto; the hook and the fake CLI both use Node's.
  vi.stubGlobal("crypto", webcrypto);
});

afterEach(() => {
  vi.useRealTimers();
  sealing.hold = null;
  cleanup();
  currentCli = null;
  socket.handlers = null;
  identity.status = "ready";
  socket.send.mockReset();
  socket.send.mockImplementation(() => "sent");
  socket.sendFrame.mockReset();
  socket.sendFrame.mockReturnValue(true);
});

function handlers(): TerminalSocketHandlers {
  if (!socket.handlers) throw new Error("socket handlers are not registered");
  return socket.handlers;
}

function message(value: Parameters<TerminalSocketHandlers["onMessage"]>[0]) {
  act(() => handlers().onMessage(value));
}

function sentOfType<T extends TerminalClientMessage["type"]>(type: T) {
  return socket.send.mock.calls
    .map(([entry]) => entry)
    .filter((entry): entry is Extract<TerminalClientMessage, { type: T }> => entry.type === type);
}

/** `openTicket` first asks for a fresh CLI list; answer it as the relay would. */
async function openAfterList(open: () => void, clis: ListedCli[]) {
  const before = sentOfType("list").length;
  act(open);
  await waitFor(() => expect(sentOfType("list")).toHaveLength(before + 1));
  message({ type: "terminals", clis, terminals: [] });
}

// Captured before any test fakes timers, so `settle` always waits on the real clock.
const realSetTimeout = globalThis.setTimeout;
const SETTLE_TURNS = 50;

/**
 * Lets queued async work finish (WebCrypto runs on the thread pool, then the
 * promise chains that follow it) without waiting on a wall-clock delay. Use it
 * before asserting that something did NOT happen.
 */
async function settle() {
  await act(async () => {
    // Measured WebCrypto landing points under load were 2-7 turns (up to ~70 ms);
    // 50 turns keeps a wide margin for a negative assertion at a few ms per turn.
    for (let turn = 0; turn < SETTLE_TURNS; turn += 1) {
      await new Promise<void>((resolve) => realSetTimeout(resolve, 0));
    }
  });
}

/** Fakes only the clocks the hook's throttle and debounce read; `waitFor` keeps polling. */
function useFakeClock() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
}

/**
 * Moves the fake clock forward, then lets the sealing that timer started finish.
 * While the clock is faked, poll with `vi.waitFor`: Testing Library's `waitFor`
 * waits on a timer the fake clock never fires.
 */
async function advanceClock(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await settle();
}

type Cli = {
  keys: TerminalSessionKeys;
  unicastSeq: bigint;
  viewerId: string;
  output?: { key: Uint8Array; seq: number };
};

type CliKey = Awaited<ReturnType<typeof generateEphemeralHandshake>>;

/** The fake CLI's daemon-lifetime ECDH key, and its identity signing key. */
type FakeCli = {
  ecdh: CliKey;
  identityPublicKey: string;
  sign: (ecdhPublicRaw: Uint8Array, slug?: string) => Promise<string>;
};

async function fakeCli(): Promise<FakeCli> {
  const ecdh = await generateEphemeralHandshake();
  const identity = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const identityRaw = new Uint8Array(await crypto.subtle.exportKey("raw", identity.publicKey));
  return {
    ecdh,
    identityPublicKey: bytesToBase64Url(identityRaw),
    sign: async (ecdhPublicRaw, slug = CLI_SLUG) =>
      bytesToBase64Url(
        new Uint8Array(
          await crypto.subtle.sign(
            { name: "ECDSA", hash: "SHA-256" },
            identity.privateKey,
            Uint8Array.from(buildCliIdentityStatement(slug, ecdhPublicRaw)),
          ),
        ),
      ),
  };
}

let currentCli: FakeCli | null = null;

function requireCli(): FakeCli {
  if (!currentCli) throw new Error("no fake CLI");
  return currentCli;
}

/** The relay's `clis` entry for the fake CLI, with its signed identity. */
async function listedCli(cli: FakeCli): Promise<ListedCli> {
  const publicKey = bytesToBase64Url(cli.ecdh.publicKeyRaw);
  return {
    cliDeviceId: CLI_ID,
    slug: CLI_SLUG,
    publicKey,
    identityPublicKey: cli.identityPublicKey,
    identitySignature: await cli.sign(cli.ecdh.publicKeyRaw),
  };
}

function listedTerminal(viewerAttached: boolean) {
  return {
    terminalId: TERMINAL_ID,
    cliDeviceId: CLI_ID,
    cols: 80,
    rows: 24,
    viewerCount: 1,
    attachedHere: false,
    writerHere: false,
    viewerAttached,
  };
}

/** Plays the CLI side of an attach: derive keys, then `attaching` / `attached`. */
async function attachAsCli(
  viewerId: string,
  attachIndex = 0,
  answerWith?: CliKey,
  /** Runs in the same act as `attached`, before the browser derives keys. */
  afterAttached?: (cli: Cli) => void,
  /** Frames sealed ahead, delivered right after `attached` (before `afterAttached`). */
  sealEarly?: (cli: Cli) => Promise<SealedTerminalFrame[]>,
): Promise<Cli> {
  const attach = await waitFor(() => {
    const entry = sentOfType("attach")[attachIndex];
    expect(entry).toBeTruthy();
    if (!entry) throw new Error("no attach");
    return entry;
  });
  const cli = answerWith ?? requireCli().ecdh;
  const cliNonce = crypto.getRandomValues(new Uint8Array(16));
  const browserPublicRaw = base64UrlToBytes(attach.publicKey);
  const args = {
    browserPrivateKey: cli.privateKey,
    cliPublicKey: await importEcdhPublicRaw(browserPublicRaw),
    browserNonce: base64UrlToBytes(attach.nonce),
    cliNonce,
    terminalId: TERMINAL_ID,
    cliPublicRaw: cli.publicKeyRaw,
    browserPublicRaw,
  };
  const keys = await deriveTerminalSessionKeysV2({ ...args, viewerId });
  const state: Cli = { keys, unicastSeq: 0n, viewerId };
  const early = sealEarly ? await sealEarly(state) : [];
  message({ type: "attaching", terminalId: TERMINAL_ID, viewerId });
  act(() => {
    handlers().onMessage({
      type: "attached",
      terminalId: TERMINAL_ID,
      cliPublicKey: bytesToBase64Url(cli.publicKeyRaw),
      cliNonce: bytesToBase64Url(cliNonce),
    });
    for (const frame of early) handlers().onSealed(frame);
    afterAttached?.(state);
  });
  return state;
}

async function sealUnicast(cli: Cli, plaintext: Uint8Array): Promise<SealedTerminalFrame> {
  cli.unicastSeq += 1n;
  const seq = cli.unicastSeq;
  const body = await sealTerminalBytesV2({
    key: cli.keys.cliToBrowser,
    terminalId: TERMINAL_ID,
    viewerId: cli.viewerId,
    direction: DIRECTION_CLI_TO_BROWSER,
    seq,
    plaintext,
  });
  return { terminalId: TERMINAL_ID, seq: Number(seq), body };
}

async function unicast(cli: Cli, plaintext: Uint8Array) {
  const frame = await sealUnicast(cli, plaintext);
  act(() => handlers().onSealed(frame));
}

async function sealBroadcast(
  outKey: Uint8Array,
  epoch: number,
  seq: number,
  text: string,
): Promise<SealedTerminalFrame> {
  const body = await sealTerminalBroadcast({
    key: await importTerminalOutputKey(outKey),
    terminalId: TERMINAL_ID,
    epoch,
    seq: BigInt(seq),
    plaintext: encodeTerminalData(new TextEncoder().encode(text)),
  });
  return { terminalId: TERMINAL_ID, seq, epoch, body };
}

async function broadcast(outKey: Uint8Array, epoch: number, seq: number, text: string) {
  const frame = await sealBroadcast(outKey, epoch, seq, text);
  act(() => handlers().onSealed(frame));
}

/** Live PTY output is broadcast, even on a fresh open; unicast data is replay. */
async function liveOutput(cli: Cli, value: string) {
  if (!cli.output) {
    cli.output = { key: crypto.getRandomValues(new Uint8Array(32)), seq: 0 };
    await unicast(cli, encodeTerminalOutputKey(1, cli.output.key));
  }
  cli.output.seq += 1;
  await broadcast(cli.output.key, 1, cli.output.seq, value);
}

function text(value: string): Uint8Array {
  return encodeTerminalData(new TextEncoder().encode(value));
}

/** A tab for the listed terminal, with output collected from the start. */
async function listAndSubscribe() {
  currentCli = await fakeCli();
  const view = renderHook(() => useTerminalSessions({ pinStore: createMemoryCliPinStore() }));
  message({
    type: "terminals",
    clis: [await listedCli(currentCli)],
    terminals: [listedTerminal(true)],
  });
  const localId = view.result.current.tabs[0]?.localId;
  if (!localId) throw new Error("no tab");
  const events: TerminalOutputEvent[] = [];
  act(() => {
    view.result.current.subscribeOutput(localId, (event) => events.push(event));
  });
  return { view, localId, events };
}

/** Browser frames as the CLI would open them. */
async function browserFrames(cli: Cli) {
  const frames = [];
  for (const [frame] of socket.sendFrame.mock.calls) {
    const decoded = decodeSealedFrame(frame);
    const seq = BigInt(decoded.seq);
    const plaintext = await openTerminalBytesV2({
      key: cli.keys.browserToCli,
      terminalId: TERMINAL_ID,
      viewerId: cli.viewerId,
      direction: DIRECTION_BROWSER_TO_CLI,
      seq,
      ciphertext: decoded.body,
    });
    const message = decodeTerminalPlaintextV2(plaintext);
    // Compare text, not Uint8Array: jsdom and Node each have their own.
    frames.push(
      message.kind === "data"
        ? { seq: decoded.seq, data: decoder.decode(message.data) }
        : message.kind === "resize"
          ? { seq: decoded.seq, resize: [message.cols, message.rows] }
          : { seq: decoded.seq, kind: message.kind },
    );
  }
  return frames;
}

function outputText(events: TerminalOutputEvent[]): string {
  return events
    .flatMap((event) => (event.kind === "data" ? [decoder.decode(event.data)] : []))
    .join("");
}

async function setup(pinStore = createMemoryCliPinStore()) {
  currentCli = await fakeCli();
  const view = renderHook(() => useTerminalSessions({ pinStore }));
  message({
    type: "terminals",
    clis: [await listedCli(currentCli)],
    terminals: [listedTerminal(true)],
  });
  const cli = await attachAsCli(VIEWER_ID);
  await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
  const tab = view.result.current.tabs[0];
  if (!tab) throw new Error("no tab");
  const events: TerminalOutputEvent[] = [];
  act(() => {
    view.result.current.subscribeOutput(tab.localId, (event) => events.push(event));
  });
  return { view, cli, localId: tab.localId, events, pinStore };
}

async function setupV2() {
  const context = await setup();
  const outKey = crypto.getRandomValues(new Uint8Array(32));
  await unicast(context.cli, encodeTerminalOutputKey(1, outKey));
  await unicast(context.cli, encodeTerminalResize(120, 40));
  await unicast(context.cli, encodeTerminalData(new TextEncoder().encode("hello ")));
  return { ...context, outKey };
}

describe("useTerminalSessions (multi-viewer)", () => {
  it.each(["sent", "closed", "failed", "ending", "missing"])(
    "reports whether an image paste reached the socket (%s)",
    async (result) => {
      const { view, localId } = await setup();
      socket.sendFrame.mockImplementation(() => {
        if (result === "failed") throw new Error("socket failed");
        return result !== "closed";
      });
      if (result === "ending") act(() => view.result.current.endSession(localId));
      // The visible pane has measured its box (taking over needs a size).
      act(() => view.result.current.sendResize(localId, 100, 30));
      let sent = false;
      await act(async () => {
        sent = await view.result.current.pasteImage(
          result === "missing" ? "missing-tab" : localId,
          "0".repeat(32),
          "/tmp/image.png ",
        );
      });
      expect(sent).toBe(result === "sent");
      if (result === "ending" || result === "missing")
        expect(socket.sendFrame).not.toHaveBeenCalled();
    },
  );

  it("decrypts broadcast frames after the unicast output key and PTY size", async () => {
    const { view, events, outKey } = await setupV2();
    await broadcast(outKey, 1, 1, "world");
    await waitFor(() => expect(outputText(events)).toBe("hello world"));
    expect(events).toContainEqual(expect.objectContaining({ kind: "size", cols: 120, rows: 40 }));
    await waitFor(() => {
      expect(view.result.current.tabs[0]).toMatchObject({ ptyCols: 120, ptyRows: 40 });
    });
  });

  it("drops output that finishes decrypting after a detach retired its session", async () => {
    const { events, outKey } = await setupV2();
    await waitFor(() => expect(outputText(events)).toBe("hello "));
    const frame = await sealBroadcast(outKey, 1, 1, "stale");
    // Decryption starts (the receive chain checks the session first, a few microtasks in), then
    // the relay detaches this viewer while WebCrypto is still working.
    act(() => handlers().onSealed(frame));
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
    message({ type: "detached", terminalId: TERMINAL_ID, reason: "slow" });
    await settle();
    expect(outputText(events)).toBe("hello ");
  });

  it("pauses all of a tab's input while Select text is on, and only for the active tab", async () => {
    const { view, cli, localId } = await setupV2();
    act(() => view.result.current.setSelecting("another-tab"));
    expect(view.result.current.selectingLocalId).toBeNull();
    act(() => view.result.current.setSelecting(localId));
    expect(view.result.current.selectingLocalId).toBe(localId);
    act(() => view.result.current.sendInput(localId, "typed while selecting"));
    let pasted = true;
    await act(async () => {
      pasted = await view.result.current.pasteImage(localId, "0".repeat(32), "/tmp/a.png ");
    });
    expect(pasted).toBe(false);
    await settle();
    expect(socket.sendFrame).not.toHaveBeenCalled();
    act(() => view.result.current.setSelecting(null));
    act(() => view.result.current.sendResize(localId, 100, 30));
    act(() => view.result.current.sendInput(localId, "ls"));
    // A takeover resize comes first when this viewer was not the writer.
    await vi.waitFor(() => expect(socket.sendFrame).toHaveBeenCalled());
    const frames = await browserFrames(cli);
    expect(frames.filter((frame) => "data" in frame).map((frame) => frame.data)).toEqual(["ls"]);
  });

  it("holds input queued just before Select text and sends it when the mode ends", async () => {
    const { view, cli, localId } = await setupV2();
    useFakeClock();
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 1, writer: "you" });
    act(() => view.result.current.sendResize(localId, 100, 30));
    await advanceClock(200);
    socket.sendFrame.mockClear();
    act(() => view.result.current.sendInput(localId, "a"));
    // settle() waits on the real clock: the batching window (fake clock) stays open.
    await settle();
    expect(socket.sendFrame).toHaveBeenCalledTimes(1);
    // Within the batching window: queued, not sent yet.
    act(() => view.result.current.sendInput(localId, "b"));
    act(() => view.result.current.setSelecting(localId));
    await advanceClock(200);
    expect(socket.sendFrame).toHaveBeenCalledTimes(1);
    act(() => view.result.current.setSelecting(null));
    await vi.waitFor(() => expect(socket.sendFrame).toHaveBeenCalledTimes(2));
    const frames = await browserFrames(cli);
    expect(frames.filter((frame) => "data" in frame).map((frame) => frame.data)).toEqual([
      "a",
      "b",
    ]);
  });

  it("re-checks Select text after sealing: a frame refused then is held and sent later", async () => {
    const { view, cli, localId } = await setupV2();
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 1, writer: "you" });
    act(() => view.result.current.sendResize(localId, 120, 40));
    // Sent at once (no batching wait), then Select text starts while it is being sealed.
    act(() => {
      view.result.current.sendInput(localId, "typed just before");
      view.result.current.setSelecting(localId);
    });
    await settle();
    const before = await browserFrames(cli);
    expect(before.filter((frame) => "data" in frame)).toEqual([]);
    act(() => view.result.current.setSelecting(null));
    await settle();
    const after = await browserFrames(cli);
    expect(after.filter((frame) => "data" in frame).map((frame) => frame.data)).toEqual([
      "typed just before",
    ]);
  });

  it("keeps input in order when an earlier frame is refused after sealing", async () => {
    const { view, cli, localId } = await setupV2();
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 1, writer: "you" });
    act(() => view.result.current.sendResize(localId, 120, 40));
    act(() => {
      view.result.current.sendInput(localId, "first");
      view.result.current.setSelecting(localId);
    });
    await settle();
    act(() => view.result.current.setSelecting(null));
    act(() => view.result.current.sendInput(localId, "second"));
    await settle();
    const data = (await browserFrames(cli))
      .filter((frame) => "data" in frame)
      .map((frame) => frame.data)
      .join("");
    expect(data).toBe("firstsecond");
  });

  it("does not take over when the tab is hidden while its takeover is sealed", async () => {
    const { view, cli, localId } = await setupV2();
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 2, writer: "other" });
    act(() => view.result.current.sendResize(localId, 100, 30));
    act(() => {
      view.result.current.sendInput(localId, "ls");
      view.result.current.sizeUnavailable(localId);
    });
    await settle();
    expect(await browserFrames(cli)).toEqual([]);
    expect(view.result.current.tabs[0]?.writer).toBe("other");
  });

  it("sends every frame with a higher sequence number than the one before", async () => {
    const { view, localId } = await setupV2();
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 1, writer: "you" });
    act(() => view.result.current.sendResize(localId, 100, 30));
    await settle();
    socket.sendFrame.mockClear();
    useFakeClock();
    // The resize timer (100 ms) fires while "b" waits in its batching window (50 ms after "a"):
    // it flushes "b" and sends the resize behind it.
    act(() => view.result.current.sendResize(localId, 110, 35));
    await advanceClock(60);
    act(() => view.result.current.sendInput(localId, "a"));
    act(() => view.result.current.sendInput(localId, "b"));
    await advanceClock(200);
    await settle();
    const seqs = socket.sendFrame.mock.calls.map(([frame]) => decodeSealedFrame(frame).seq);
    expect(seqs.length).toBeGreaterThanOrEqual(2);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  it("sends nothing more once End session is pressed, even input being sealed", async () => {
    const { view, cli, localId } = await setupV2();
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 1, writer: "you" });
    act(() => view.result.current.sendInput(localId, "being sealed"));
    // The send step has taken the input and is sealing it when End session is pressed.
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
    act(() => view.result.current.endSession(localId));
    await settle();
    expect((await browserFrames(cli)).filter((frame) => "data" in frame)).toEqual([]);
  });

  it("settles a queued image paste as not sent when its attach ends", async () => {
    const { view, localId } = await setupV2();
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 1, writer: "you" });
    let pasted: Promise<boolean> = Promise.resolve(true);
    act(() => {
      pasted = view.result.current.pasteImage(localId, "0".repeat(32), "/tmp/a.png ");
      view.result.current.endSession(localId);
    });
    await expect(pasted).resolves.toBe(false);
  });

  it("does not become the writer when its takeover frames do not reach the socket", async () => {
    const { view, localId } = await setupV2();
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 2, writer: "other" });
    act(() => view.result.current.sendResize(localId, 100, 30));
    socket.sendFrame.mockReturnValue(false);
    act(() => view.result.current.sendInput(localId, "ls"));
    await settle();
    expect(socket.sendFrame).toHaveBeenCalled();
    expect(view.result.current.tabs[0]?.writer).toBe("other");
  });

  it("retires the pane when the CLI rejects this viewer", async () => {
    const { view, localId } = await setupV2();
    const retire = vi.fn();
    act(() => {
      view.result.current.subscribeOutput(localId, () => undefined, undefined, retire);
    });
    message({ type: "rejected", terminalId: TERMINAL_ID, reason: "bad_frame", approvalCode: null });
    expect(retire).toHaveBeenCalled();
  });

  it("delivers output from an ended attach marked retired, however late the pane subscribes", async () => {
    currentCli = await fakeCli();
    const view = renderHook(() => useTerminalSessions({ pinStore: createMemoryCliPinStore() }));
    message({
      type: "terminals",
      clis: [await listedCli(currentCli)],
      terminals: [listedTerminal(true)],
    });
    const cli = await attachAsCli(VIEWER_ID);
    await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
    const localId = view.result.current.tabs[0]?.localId ?? "";
    // Output buffered with no pane subscribed yet; then the shell exits.
    await unicast(cli, text("before exit"));
    await settle();
    message({ type: "exit", terminalId: TERMINAL_ID, exitCode: 0, signal: null });
    await settle();
    const events: TerminalOutputEvent[] = [];
    act(() => {
      view.result.current.subscribeOutput(localId, (event) => events.push(event));
    });
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => event.retired === true)).toBe(true);
  });

  it("does not send a sealed reply once the writer changed", async () => {
    const { view, cli, localId } = await setupV2();
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 2, writer: "you" });
    act(() => {
      view.result.current.sendInput(localId, "\x1b[5;1R", "reply");
      handlers().onMessage({ type: "viewers", terminalId: TERMINAL_ID, count: 2, writer: "other" });
    });
    await settle();
    expect((await browserFrames(cli)).filter((frame) => "data" in frame)).toEqual([]);
  });

  it("never sends input held for one attach to the next", async () => {
    const { view, localId } = await setupV2();
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 1, writer: "you" });
    act(() => view.result.current.setSelecting(localId));
    act(() => view.result.current.sendInput(localId, "held for the old attach"));
    message({ type: "detached", terminalId: TERMINAL_ID, reason: "slow" });
    await waitFor(() => expect(sentOfType("attach")).toHaveLength(2), { timeout: 3_000 });
    const next = await attachAsCli(VIEWER_ID, 1);
    await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
    // The new attach's writer, with a measured box: only retirement can stop the old input.
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 1, writer: "you" });
    act(() => view.result.current.sendResize(localId, 100, 30));
    act(() => view.result.current.setSelecting(localId));
    act(() => view.result.current.setSelecting(null));
    await settle();
    expect((await browserFrames(next)).filter((frame) => "data" in frame)).toEqual([]);
  });

  it("drops a queued reply when the writer moved on before it was sent", async () => {
    const { view, cli, localId } = await setupV2();
    useFakeClock();
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 2, writer: "you" });
    act(() => view.result.current.sendResize(localId, 100, 30));
    await advanceClock(200);
    socket.sendFrame.mockClear();
    act(() => view.result.current.sendInput(localId, "x"));
    // settle() waits on the real clock: the batching window (fake clock) stays open.
    await settle();
    expect(socket.sendFrame).toHaveBeenCalledTimes(1);
    act(() => view.result.current.sendInput(localId, "\x1b[5;1R", "reply"));
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 2, writer: "other" });
    await advanceClock(200);
    expect(socket.sendFrame).toHaveBeenCalledTimes(1);
    const frames = await browserFrames(cli);
    expect(frames.filter((frame) => "data" in frame).map((frame) => frame.data)).toEqual(["x"]);
  });

  it("never takes the writer for wheel input queued before another viewer took over", async () => {
    const { view, cli, localId } = await setupV2();
    useFakeClock();
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 2, writer: "you" });
    act(() => view.result.current.sendResize(localId, 100, 30));
    await advanceClock(200);
    socket.sendFrame.mockClear();
    // The writer scrolls: its wheel report goes out.
    act(() => view.result.current.sendInput(localId, "\x1b[<65;1;1M", "wheel"));
    await settle();
    expect(socket.sendFrame).toHaveBeenCalledTimes(1);
    // The next one waits in the batching window, and another viewer takes over meanwhile.
    act(() => view.result.current.sendInput(localId, "\x1b[<65;1;1M", "wheel"));
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 2, writer: "other" });
    await advanceClock(200);
    expect(socket.sendFrame).toHaveBeenCalledTimes(1);
    expect(view.result.current.tabs[0]?.writer).toBe("other");
    const frames = await browserFrames(cli);
    expect(frames.filter((frame) => "data" in frame).map((frame) => frame.data)).toEqual([
      "\x1b[<65;1;1M",
    ]);
  });

  it("does not send sealed wheel input once the writer changed, nor later", async () => {
    const { view, cli, localId } = await setupV2();
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 2, writer: "you" });
    act(() => view.result.current.sendResize(localId, 100, 30));
    await settle();
    act(() => {
      view.result.current.sendInput(localId, "\x1b[B", "wheel");
      handlers().onMessage({ type: "viewers", terminalId: TERMINAL_ID, count: 2, writer: "other" });
    });
    await settle();
    // Refused after sealing, it is not held for another try (which could take over).
    await new Promise((resolve) => setTimeout(resolve, 100));
    await settle();
    expect((await browserFrames(cli)).filter((frame) => "data" in frame)).toEqual([]);
    expect(view.result.current.tabs[0]?.writer).toBe("other");
  });

  it("does not keep wheel input through Select text: a scroll is for the moment it was made", async () => {
    const { view, cli, localId } = await setupV2();
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 1, writer: "you" });
    act(() => view.result.current.sendResize(localId, 120, 40));
    act(() => {
      view.result.current.sendInput(localId, "\x1b[<65;1;1M", "wheel");
      view.result.current.sendInput(localId, "k");
      view.result.current.setSelecting(localId);
    });
    await settle();
    act(() => view.result.current.setSelecting(null));
    await settle();
    // The key waited and went out; the scroll did not.
    const frames = await browserFrames(cli);
    expect(frames.filter((frame) => "data" in frame).map((frame) => frame.data)).toEqual(["k"]);
  });

  it("drops a follower's wheel input, and takes over only for its keys", async () => {
    const { view, cli, localId } = await setupV2();
    useFakeClock();
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 2, writer: "other" });
    act(() => view.result.current.sendResize(localId, 100, 30));
    act(() => view.result.current.sendInput(localId, "\x1b[<64;1;1M", "wheel"));
    await advanceClock(200);
    expect(socket.sendFrame).not.toHaveBeenCalled();
    expect(view.result.current.tabs[0]?.writer).toBe("other");
    // A scroll and then a key in one batch: the key takes over, the scroll is not sent.
    act(() => {
      view.result.current.sendInput(localId, "\x1b[A", "wheel");
      view.result.current.sendInput(localId, "q");
    });
    await vi.waitFor(() => expect(view.result.current.tabs[0]?.writer).toBe("you"));
    expect(await browserFrames(cli)).toEqual([
      { seq: 1, resize: [100, 30] },
      { seq: 2, data: "q" },
    ]);
  });

  it("never takes over from a hidden or unmeasured tab", async () => {
    const { view, localId } = await setupV2();
    useFakeClock();
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 2, writer: "other" });
    // Never measured: no size to give the PTY.
    act(() => view.result.current.sendInput(localId, "a"));
    await advanceClock(200);
    // Measured, then its box went away (hidden behind an ancestor, or zero-size).
    act(() => view.result.current.sendResize(localId, 100, 30));
    act(() => view.result.current.sizeUnavailable(localId));
    act(() => view.result.current.sendInput(localId, "b"));
    let pasted = true;
    await act(async () => {
      pasted = await view.result.current.pasteImage(localId, "0".repeat(32), "/tmp/a.png ");
    });
    await advanceClock(200);
    expect(pasted).toBe(false);
    expect(socket.sendFrame).not.toHaveBeenCalled();
    expect(view.result.current.tabs[0]?.writer).toBe("other");
  });

  it("updates the writer and viewer count from a viewers message", async () => {
    const { view } = await setupV2();
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 3, writer: "other" });
    expect(view.result.current.tabs[0]).toMatchObject({ writer: "other", viewerCount: 3 });
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 2, writer: "you" });
    expect(view.result.current.tabs[0]).toMatchObject({ writer: "you", viewerCount: 2 });
  });

  it("sends nothing when a follower's box is fitted", async () => {
    const { view, localId } = await setupV2();
    useFakeClock();
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 2, writer: "other" });
    act(() => view.result.current.sendResize(localId, 100, 30));
    await advanceClock(200);
    expect(socket.sendFrame).not.toHaveBeenCalled();
    expect(view.result.current.tabs[0]).toMatchObject({ cols: 100, rows: 30 });
  });

  it("takes over on input: own-size resize first, then data, with increasing seq", async () => {
    const { view, cli, localId } = await setupV2();
    useFakeClock();
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 2, writer: "other" });
    act(() => view.result.current.sendResize(localId, 100, 30));
    act(() => view.result.current.sendInput(localId, "ls"));
    // The writer becomes "you" once the takeover frames actually went out, not before.
    await vi.waitFor(() => expect(socket.sendFrame).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(view.result.current.tabs[0]?.writer).toBe("you"));
    const frames = await browserFrames(cli);
    expect(frames).toEqual([
      { seq: 1, resize: [100, 30] },
      { seq: 2, data: "ls" },
    ]);
    // A second keystroke does not resize again.
    await advanceClock(60);
    act(() => view.result.current.sendInput(localId, "\r"));
    await vi.waitFor(() => expect(socket.sendFrame).toHaveBeenCalledTimes(3));
    const [, , third] = await browserFrames(cli);
    expect(third).toEqual({ seq: 3, data: "\r" });
  });

  it("debounces the writer's resizes into one frame", async () => {
    const { view, cli, localId } = await setupV2();
    useFakeClock();
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 1, writer: "you" });
    act(() => view.result.current.sendResize(localId, 90, 30));
    act(() => view.result.current.sendResize(localId, 91, 31));
    act(() => view.result.current.sendResize(localId, 92, 32));
    await advanceClock(200);
    await vi.waitFor(() => expect(socket.sendFrame).toHaveBeenCalledTimes(1));
    expect(await browserFrames(cli)).toEqual([{ seq: 1, resize: [92, 32] }]);
  });

  it("rotates the epoch: queues an unknown epoch and drops the old one", async () => {
    const { cli, events, outKey } = await setupV2();
    await broadcast(outKey, 1, 1, "a");
    const nextKey = crypto.getRandomValues(new Uint8Array(32));
    // Epoch 2 output arrives before its key: it waits in the queue.
    await broadcast(nextKey, 2, 1, "b");
    await settle();
    expect(outputText(events)).toBe("hello a");
    await unicast(cli, encodeTerminalOutputKey(2, nextKey));
    await waitFor(() => expect(outputText(events)).toBe("hello ab"));
    // The old epoch is gone once the new key is held.
    await broadcast(outKey, 1, 2, "stale");
    await broadcast(nextKey, 2, 2, "c");
    await waitFor(() => expect(outputText(events)).toBe("hello abc"));
    // A replayed broadcast seq is ignored.
    await broadcast(nextKey, 2, 2, "again");
    await settle();
    expect(outputText(events)).toBe("hello abc");
  });

  it("reattaches with backoff after a slow detach", async () => {
    const { view } = await setupV2();
    expect(sentOfType("attach")).toHaveLength(1);
    message({ type: "detached", terminalId: TERMINAL_ID, reason: "slow" });
    expect(view.result.current.tabs[0]).toMatchObject({
      status: expect.objectContaining({ phase: "opening", reopen: "slow" }),
    });
    await waitFor(() => expect(sentOfType("attach")).toHaveLength(2), { timeout: 3_000 });
    await attachAsCli(VIEWER_ID, 1);
    await waitFor(() =>
      expect(view.result.current.tabs[0]).toMatchObject({
        status: { phase: "live", inputDropped: false },
      }),
    );
  });

  it("sends detach for the X button and close for End session", async () => {
    const { view, localId } = await setupV2();
    act(() => view.result.current.detachTab(localId));
    expect(sentOfType("detach")).toEqual([{ type: "detach", terminalId: TERMINAL_ID }]);
    expect(sentOfType("close")).toEqual([]);
    expect(view.result.current.tabs).toEqual([]);
  });

  it("sends close for End session", async () => {
    const { view, localId } = await setupV2();
    act(() => view.result.current.endSession(localId));
    expect(sentOfType("close")).toEqual([
      { type: "close", terminalId: TERMINAL_ID, requestId: expect.any(String) },
    ]);
    expect(sentOfType("detach")).toEqual([]);
  });
});

describe("useTerminalSessions End session until the relay confirms", () => {
  beforeEach(async () => {
    // Handshakes of the previous test may still finish on the shared socket mock.
    await settle();
    socket.send.mockReset();
    socket.send.mockImplementation(() => "sent");
    socket.sendFrame.mockReset();
  });

  function closes() {
    return sentOfType("close");
  }

  it("keeps the tab ending (and deaf to keys) until `closed`, then removes it", async () => {
    const { view, localId } = await setupV2();
    act(() => view.result.current.endSession(localId));
    expect(view.result.current.tabs).toEqual([
      expect.objectContaining({ localId, ending: "pending" }),
    ]);
    act(() => view.result.current.sendInput(localId, "ls\r"));
    await settle();
    expect(socket.sendFrame).not.toHaveBeenCalled();
    // Pressing it again does not send a second close while one is out.
    act(() => view.result.current.endSession(localId));
    expect(closes()).toHaveLength(1);
    message({ type: "closed", terminalId: TERMINAL_ID, requestId: closes()[0]?.requestId ?? null });
    expect(view.result.current.tabs).toEqual([]);
  });

  it("shows dropped input on the live tab", async () => {
    const { view } = await setupV2();
    message({
      type: "error",
      terminalId: TERMINAL_ID,
      code: "input_dropped",
      message: "",
    });
    expect(view.result.current.tabs[0]).toMatchObject({
      status: { phase: "live", inputDropped: true },
    });
  });

  it("attaches again when the relay refuses End session, so the running shell takes keys", async () => {
    const { view, localId } = await setupV2();
    act(() => view.result.current.endSession(localId));
    const attaches = sentOfType("attach").length;
    message({
      type: "error",
      terminalId: TERMINAL_ID,
      requestId: closes()[0]?.requestId,
      code: "invalid",
      message: "",
    });
    expect(view.result.current.tabs[0]).toMatchObject({ localId, ending: "failed" });
    // The ended attach stays ended; a fresh one takes its place.
    await waitFor(() => expect(sentOfType("attach")).toHaveLength(attaches + 1));
    const cli = await attachAsCli(VIEWER_ID, attaches);
    await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 1, writer: "you" });
    socket.sendFrame.mockClear();
    act(() => view.result.current.sendInput(localId, "ls\r"));
    await waitFor(() => expect(socket.sendFrame).toHaveBeenCalledTimes(1));
    expect(await browserFrames(cli)).toEqual([{ seq: 1, data: "ls\r" }]);
  });

  it("sends a close lost with its socket again when the next list still has the terminal", async () => {
    const { view, localId } = await setupV2();
    const listed = await listedCli(requireCli());
    // The socket takes the close into its queue, then closes before it left.
    socket.send.mockImplementation((entry) => (entry.type === "close" ? "queued" : "sent"));
    act(() => view.result.current.endSession(localId));
    const attaches = sentOfType("attach").length;
    act(() => handlers().onDisconnect?.());
    expect(view.result.current.tabs[0]).toMatchObject({ localId, ending: "pending" });
    act(() => handlers().onOpen?.());
    message({ type: "terminals", clis: [listed], terminals: [listedTerminal(true)] });
    expect(closes()).toHaveLength(2);
    expect(closes()[1]?.requestId).not.toBe(closes()[0]?.requestId);
    // No viewer slot is taken again for a terminal being ended.
    await settle();
    expect(sentOfType("attach")).toHaveLength(attaches);
    expect(view.result.current.tabs[0]).toMatchObject({ localId, ending: "pending" });
    // An answer to the lost close changes nothing; the exit does.
    message({ type: "exit", terminalId: TERMINAL_ID, exitCode: 0, signal: null });
    expect(view.result.current.tabs).toEqual([]);
  });

  it("removes the tab when the list after a reconnect no longer has the terminal", async () => {
    const { view, localId } = await setupV2();
    const listed = await listedCli(requireCli());
    act(() => view.result.current.endSession(localId));
    act(() => handlers().onDisconnect?.());
    act(() => handlers().onOpen?.());
    message({ type: "terminals", clis: [listed], terminals: [] });
    expect(view.result.current.tabs).toEqual([]);
    expect(closes()).toHaveLength(1);
  });

  it("sends it on the next socket when no socket took it", async () => {
    const { view, localId } = await setupV2();
    const listed = await listedCli(requireCli());
    socket.send.mockImplementation(() => "closed");
    act(() => view.result.current.endSession(localId));
    expect(view.result.current.tabs[0]).toMatchObject({ localId, ending: "pending" });
    socket.send.mockImplementation(() => "sent");
    act(() => handlers().onDisconnect?.());
    act(() => handlers().onOpen?.());
    message({ type: "terminals", clis: [listed], terminals: [listedTerminal(true)] });
    expect(closes()).toHaveLength(2);
    message({ type: "closed", terminalId: TERMINAL_ID, requestId: closes()[1]?.requestId ?? null });
    expect(view.result.current.tabs).toEqual([]);
  });

  it("answers the relay: not_found ends the tab, rate_limited and a full queue retry, others show", async () => {
    const { view, localId } = await setupV2();
    vi.useFakeTimers();
    try {
      act(() => view.result.current.endSession(localId));
      // Refused unread for rate: sent again after one window, with a fresh id.
      message({
        type: "error",
        terminalId: TERMINAL_ID,
        requestId: closes()[0]?.requestId,
        code: "rate_limited",
        message: "",
      });
      expect(closes()).toHaveLength(1);
      act(() => vi.advanceTimersByTime(TERMINAL_BROWSER_JSON_WINDOW_MS));
      expect(closes()).toHaveLength(2);
      // Refused for another reason: the tab says so and End session works again.
      message({
        type: "error",
        terminalId: TERMINAL_ID,
        requestId: closes()[1]?.requestId,
        code: "invalid",
        message: "",
      });
      expect(view.result.current.tabs[0]).toMatchObject({ localId, ending: "failed" });
      // The socket's queue is full: kept, and sent once a window has passed.
      socket.send.mockImplementation(() => "full");
      act(() => view.result.current.endSession(localId));
      expect(view.result.current.tabs[0]).toMatchObject({ localId, ending: "pending" });
      socket.send.mockImplementation(() => "sent");
      act(() => vi.advanceTimersByTime(TERMINAL_BROWSER_JSON_WINDOW_MS));
      expect(closes()).toHaveLength(4);
      // Gone already: nothing left to end.
      message({
        type: "error",
        terminalId: TERMINAL_ID,
        requestId: closes()[3]?.requestId,
        code: "not_found",
        message: "",
      });
      expect(view.result.current.tabs).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps closing an unopened shell closed with X across a reconnect, without showing it again", async () => {
    currentCli = await fakeCli();
    const view = renderHook(() => useTerminalSessions({ pinStore: createMemoryCliPinStore() }));
    const listed = await listedCli(currentCli);
    message({ type: "terminals", clis: [listed], terminals: [] });
    await openAfterList(
      () => view.result.current.openTicket({ cliDeviceId: CLI_ID, ticket: TICKET }),
      [listed],
    );
    await waitFor(() => expect(sentOfType("open")).toHaveLength(1));
    const open = sentOfType("open")[0];
    message({
      type: "opening",
      terminalId: TERMINAL_ID,
      viewerId: VIEWER_ID,
      requestId: open?.requestId,
    });
    const localId = view.result.current.tabs[0]?.localId ?? "";
    // X before it went live cancels the shell; the tab goes at once.
    act(() => view.result.current.detachTab(localId));
    expect(view.result.current.tabs).toEqual([]);
    expect(closes()).toHaveLength(1);
    act(() => handlers().onDisconnect?.());
    act(() => handlers().onOpen?.());
    message({ type: "terminals", clis: [listed], terminals: [listedTerminal(false)] });
    expect(closes()).toHaveLength(2);
    expect(view.result.current.tabs).toEqual([]);
    expect(sentOfType("attach")).toEqual([]);
    message({ type: "closed", terminalId: TERMINAL_ID, requestId: closes()[1]?.requestId ?? null });
    message({ type: "terminals", clis: [listed], terminals: [] });
    expect(closes()).toHaveLength(2);
  });

  it("brings a shell no tab shows back as a tab when the relay refuses its close", async () => {
    currentCli = await fakeCli();
    const view = renderHook(() => useTerminalSessions({ pinStore: createMemoryCliPinStore() }));
    const listed = await listedCli(currentCli);
    message({ type: "terminals", clis: [listed], terminals: [] });
    await openAfterList(
      () => view.result.current.openTicket({ cliDeviceId: CLI_ID, ticket: TICKET }),
      [listed],
    );
    await waitFor(() => expect(sentOfType("open")).toHaveLength(1));
    message({
      type: "opening",
      terminalId: TERMINAL_ID,
      viewerId: VIEWER_ID,
      requestId: sentOfType("open")[0]?.requestId,
    });
    act(() => view.result.current.detachTab(view.result.current.tabs[0]?.localId ?? ""));
    const lists = sentOfType("list").length;
    message({
      type: "error",
      terminalId: TERMINAL_ID,
      requestId: closes()[0]?.requestId,
      code: "invalid",
      message: "",
    });
    expect(sentOfType("list")).toHaveLength(lists + 1);
    message({ type: "terminals", clis: [listed], terminals: [listedTerminal(false)] });
    expect(view.result.current.tabs).toEqual([
      expect.objectContaining({ terminalId: TERMINAL_ID }),
    ]);
  });

  it("keeps closing an opened shell refused for a substituted key until the relay confirms", async () => {
    currentCli = await fakeCli();
    const view = renderHook(() => useTerminalSessions({ pinStore: createMemoryCliPinStore() }));
    const listed = await listedCli(currentCli);
    message({ type: "terminals", clis: [listed], terminals: [] });
    await openAfterList(
      () => view.result.current.openTicket({ cliDeviceId: CLI_ID, ticket: TICKET }),
      [listed],
    );
    await waitFor(() => expect(sentOfType("open")).toHaveLength(1));
    message({
      type: "opening",
      terminalId: TERMINAL_ID,
      viewerId: VIEWER_ID,
      requestId: sentOfType("open")[0]?.requestId,
    });
    const substituted = await generateEphemeralHandshake();
    message({
      type: "opened",
      terminalId: TERMINAL_ID,
      cliPublicKey: bytesToBase64Url(substituted.publicKeyRaw),
      cliNonce: bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16))),
    });
    await waitFor(() =>
      expect(view.result.current.tabs[0]).toMatchObject({
        status: expect.objectContaining({ phase: "rejected", reason: "identity_mismatch" }),
      }),
    );
    expect(closes()).toHaveLength(1);
    act(() => handlers().onDisconnect?.());
    act(() => handlers().onOpen?.());
    message({ type: "terminals", clis: [listed], terminals: [listedTerminal(false)] });
    expect(closes()).toHaveLength(2);
    expect(view.result.current.tabs).toHaveLength(1);
    expect(sentOfType("attach")).toEqual([]);
  });
});

describe("useTerminalSessions open refused before the relay read it", () => {
  it("matches acks by request id and opens a rate-limited tab again", async () => {
    currentCli = await fakeCli();
    const view = renderHook(() => useTerminalSessions({ pinStore: createMemoryCliPinStore() }));
    const listed = await listedCli(currentCli);
    message({ type: "terminals", clis: [listed], terminals: [] });
    await openAfterList(
      () => view.result.current.openTicket({ cliDeviceId: CLI_ID, ticket: TICKET }),
      [listed],
    );
    await waitFor(() => expect(sentOfType("open")).toHaveLength(1));
    await openAfterList(
      () => view.result.current.openTicket({ cliDeviceId: CLI_ID, ticket: TICKET }),
      [listed],
    );
    await waitFor(() => expect(sentOfType("open")).toHaveLength(2));
    const [refused, kept] = view.result.current.tabs;
    if (!refused || !kept) throw new Error("no tabs");
    const [first, second] = sentOfType("open");
    expect(first?.requestId).toBeTruthy();
    expect(second?.requestId).not.toBe(first?.requestId);
    // The first open was refused unread: no `opening` will come for it.
    message({
      type: "error",
      terminalId: null,
      requestId: first?.requestId,
      code: "rate_limited",
      message: "",
    });
    message({
      type: "opening",
      terminalId: TERMINAL_ID,
      viewerId: VIEWER_ID,
      requestId: second?.requestId,
    });
    expect(view.result.current.tabs).toEqual([
      expect.objectContaining({
        localId: refused.localId,
        terminalId: null,
        status: expect.objectContaining({ phase: "opening" }),
      }),
      expect.objectContaining({ localId: kept.localId, terminalId: TERMINAL_ID }),
    ]);
    // After a backoff, the refused tab sends its open again.
    await waitFor(() => expect(sentOfType("open")).toHaveLength(3), { timeout: 3000 });
    const third = sentOfType("open")[2];
    expect(third?.requestId).not.toBe(first?.requestId);
    // Refused unread, the ticket was not used: the retry sends it again.
    expect(third?.ticket).toBe(TICKET);
    // An open refused as invalid rejects its tab instead.
    message({
      type: "error",
      terminalId: null,
      requestId: third?.requestId,
      code: "invalid",
      message: "",
    });
    expect(view.result.current.tabs[0]).toMatchObject({
      localId: refused.localId,
      status: expect.objectContaining({ phase: "rejected", reason: "invalid" }),
    });
  });
});

describe("useTerminalSessions frames a full socket queue refused", () => {
  it("opens and attaches again with backoff instead of waiting on a frame never sent", async () => {
    currentCli = await fakeCli();
    const view = renderHook(() => useTerminalSessions({ pinStore: createMemoryCliPinStore() }));
    const listed = await listedCli(currentCli);
    message({ type: "terminals", clis: [listed], terminals: [] });
    let refuse = true;
    socket.send.mockImplementation((entry) => {
      if (refuse && (entry.type === "open" || entry.type === "attach")) return "full";
      return "sent";
    });
    await openAfterList(
      () => view.result.current.openTicket({ cliDeviceId: CLI_ID, ticket: TICKET }),
      [listed],
    );
    await waitFor(() => expect(sentOfType("open")).toHaveLength(1));
    expect(view.result.current.tabs[0]).toMatchObject({
      status: expect.objectContaining({ phase: "opening" }),
      terminalId: null,
    });
    refuse = false;
    await waitFor(() => expect(sentOfType("open")).toHaveLength(2), { timeout: 3000 });
    // The refused open is not waiting for an `opening`: the next one goes to the retry.
    const [, retried] = sentOfType("open");
    const localId = view.result.current.tabs[0]?.localId;
    message({
      type: "opening",
      terminalId: TERMINAL_ID,
      viewerId: VIEWER_ID,
      requestId: retried?.requestId,
    });
    expect(view.result.current.tabs[0]).toMatchObject({ localId, terminalId: TERMINAL_ID });

    // An attach a full queue refused is started again too.
    refuse = true;
    const other = renderHook(() => useTerminalSessions({ pinStore: createMemoryCliPinStore() }));
    const attaches = sentOfType("attach").length;
    act(() =>
      handlers().onMessage({
        type: "terminals",
        clis: [listed],
        terminals: [{ ...listedTerminal(true), terminalId: "b3RoZXItdGVybWluYWwtMDI" }],
      }),
    );
    await waitFor(() => expect(sentOfType("attach").length).toBe(attaches + 1));
    refuse = false;
    await waitFor(() => expect(sentOfType("attach").length).toBe(attaches + 2), {
      timeout: 3000,
    });
    expect(other.result.current.tabs[0]).toMatchObject({
      status: expect.objectContaining({ phase: "opening" }),
    });
  });
});

describe("useTerminalSessions open closed before its acknowledgement", () => {
  it("closes the shell when `opening` arrives for a tab already closed", async () => {
    currentCli = await fakeCli();
    const view = renderHook(() => useTerminalSessions({ pinStore: createMemoryCliPinStore() }));
    const listed = await listedCli(currentCli);
    message({ type: "terminals", clis: [listed], terminals: [] });
    // Acks match opens in send order, and key generation can finish in either
    // order, so send the first open before starting the second.
    await openAfterList(
      () => view.result.current.openTicket({ cliDeviceId: CLI_ID, ticket: TICKET }),
      [listed],
    );
    await waitFor(() => expect(sentOfType("open")).toHaveLength(1));
    await openAfterList(
      () => view.result.current.openTicket({ cliDeviceId: CLI_ID, ticket: TICKET }),
      [listed],
    );
    await waitFor(() => expect(sentOfType("open")).toHaveLength(2));
    const [closed, kept] = view.result.current.tabs;
    if (!closed || !kept) throw new Error("no tabs");
    act(() => view.result.current.detachTab(closed.localId));
    // No terminal id yet: nothing to close until the relay names it.
    expect(sentOfType("close")).toEqual([]);

    message({ type: "opening", terminalId: TERMINAL_ID, viewerId: VIEWER_ID });
    expect(sentOfType("close")).toEqual([
      { type: "close", terminalId: TERMINAL_ID, requestId: expect.any(String) },
    ]);
    // The next ack still belongs to the tab that stayed open.
    message({ type: "opening", terminalId: "b3RoZXItdGVybWluYWwtMDI", viewerId: VIEWER_ID });
    expect(view.result.current.tabs).toEqual([
      expect.objectContaining({ localId: kept.localId, terminalId: "b3RoZXItdGVybWluYWwtMDI" }),
    ]);

    const cli = requireCli().ecdh;
    message({
      type: "opened",
      terminalId: TERMINAL_ID,
      cliPublicKey: bytesToBase64Url(cli.publicKeyRaw),
      cliNonce: bytesToBase64Url(crypto.getRandomValues(new Uint8Array(16))),
    });
    await settle();
    expect(view.result.current.tabs).toEqual([
      expect.objectContaining({
        localId: kept.localId,
        status: expect.objectContaining({ phase: "opening" }),
      }),
    ]);
    expect(sentOfType("close")).toHaveLength(1);
    expect(sentOfType("detach")).toEqual([]);
  });
});

describe("useTerminalSessions shell exit", () => {
  it("delivers every frame received before exit, in order, then ends the session", async () => {
    const { view, cli, localId, events, outKey } = await setupV2();
    const nextKey = crypto.getRandomValues(new Uint8Array(32));
    const frames = [
      await sealBroadcast(outKey, 1, 1, "a"),
      await sealUnicast(cli, text("b")),
      // Epoch 2 output arrives before its key; the key comes next.
      await sealBroadcast(nextKey, 2, 1, "d"),
      await sealUnicast(cli, encodeTerminalOutputKey(2, nextKey)),
      await sealUnicast(cli, text("c")),
      await sealBroadcast(nextKey, 2, 2, "e"),
    ];
    const late = await sealUnicast(cli, text("late"));
    // All of it lands in one tick, still queued behind decryption, then exit.
    act(() => {
      for (const frame of frames) handlers().onSealed(frame);
      handlers().onMessage({ type: "exit", terminalId: TERMINAL_ID, exitCode: 0, signal: null });
      handlers().onSealed(late);
    });
    expect(view.result.current.tabs[0]?.status.phase).toBe("exited");
    // The queued epoch-2 frame opens once the key that follows it is read.
    await waitFor(() => expect(outputText(events)).toBe("hello abdce"));
    await settle();
    expect(outputText(events)).toBe("hello abdce");
    expect(view.result.current.tabs[0]?.status.phase).toBe("exited");
    // The session is gone: input goes nowhere and later output is dropped.
    act(() => view.result.current.sendInput(localId, "x"));
    await unicast(cli, text("after"));
    await settle();
    expect(socket.sendFrame).not.toHaveBeenCalled();
    expect(outputText(events)).toBe("hello abdce");
  });

  it("delivers early frames when the shell exits while keys are derived", async () => {
    const { view, events } = await listAndSubscribe();
    await attachAsCli(
      VIEWER_ID,
      0,
      undefined,
      () =>
        handlers().onMessage({ type: "exit", terminalId: TERMINAL_ID, exitCode: 0, signal: null }),
      async (cli) => [await sealUnicast(cli, text("last ")), await sealUnicast(cli, text("words"))],
    );
    await waitFor(() => expect(outputText(events)).toBe("last words"));
    await settle();
    expect(view.result.current.tabs[0]?.status.phase).toBe("exited");
  });
});

describe("useTerminalSessions handshake after the tab ended", () => {
  it("does not revive a tab whose shell exited during key derivation", async () => {
    const { view } = await listAndSubscribe();
    const cli = await attachAsCli(VIEWER_ID, 0, undefined, () =>
      handlers().onMessage({ type: "exit", terminalId: TERMINAL_ID, exitCode: 0, signal: null }),
    );
    await settle();
    expect(view.result.current.tabs[0]?.status.phase).toBe("exited");
    const localId = view.result.current.tabs[0]?.localId ?? "";
    act(() => view.result.current.sendInput(localId, "x"));
    await unicast(cli, text("ghost"));
    await settle();
    expect(socket.sendFrame).not.toHaveBeenCalled();
    expect(view.result.current.tabs[0]?.status.phase).toBe("exited");
  });

  it("does not revive a tab refused during key derivation", async () => {
    const { view, events } = await listAndSubscribe();
    const cli = await attachAsCli(VIEWER_ID, 0, undefined, () =>
      handlers().onMessage({
        type: "rejected",
        terminalId: TERMINAL_ID,
        reason: "denied",
        approvalCode: null,
      }),
    );
    await settle();
    expect(view.result.current.tabs[0]).toMatchObject({
      status: expect.objectContaining({ phase: "rejected", reason: "denied" }),
    });
    await unicast(cli, text("ghost"));
    await settle();
    expect(events).toEqual([]);
  });

  it("keeps the approval code the CLI named when it refuses an unapproved browser", async () => {
    const { view } = await listAndSubscribe();
    await attachAsCli(VIEWER_ID, 0, undefined, () =>
      handlers().onMessage({
        type: "rejected",
        terminalId: TERMINAL_ID,
        reason: "approval_required",
        approvalCode: "ABCD",
      }),
    );
    await settle();
    expect(view.result.current.tabs[0]?.status).toEqual({
      phase: "rejected",
      reason: "approval_required",
      approvalCode: "ABCD",
    });
  });

  it("does not recreate a session for a tab closed during key derivation", async () => {
    const { view, localId, events } = await listAndSubscribe();
    const cli = await attachAsCli(VIEWER_ID, 0, undefined, () =>
      view.result.current.detachTab(localId),
    );
    await settle();
    expect(view.result.current.tabs).toEqual([]);
    expect(sentOfType("detach")).toEqual([{ type: "detach", terminalId: TERMINAL_ID }]);
    act(() => view.result.current.sendInput(localId, "x"));
    await unicast(cli, text("ghost"));
    await settle();
    expect(socket.sendFrame).not.toHaveBeenCalled();
    expect(events).toEqual([]);
  });

  it("does not revive a tab the relay detached during key derivation", async () => {
    const { view } = await listAndSubscribe();
    await attachAsCli(VIEWER_ID, 0, undefined, () =>
      handlers().onMessage({ type: "detached", terminalId: TERMINAL_ID, reason: null }),
    );
    await settle();
    expect(view.result.current.tabs[0]).toMatchObject({
      status: expect.objectContaining({ phase: "opening", reopen: "detached" }),
    });
  });
});

describe("useTerminalSessions CLI identity pinning", () => {
  it("verifies and pins a CLI identity on first use", async () => {
    const { view, pinStore } = await setup();
    const cli = requireCli();
    expect(pinStore.pins.get(CLI_ID)).toBe(cli.identityPublicKey);
    const fingerprint = await cliIdentityFingerprint(base64UrlToBytes(cli.identityPublicKey));
    expect(fingerprint).toMatch(/^([A-Z2-7]{4} ){7}[A-Z2-7]{4}$/);
    await waitFor(() =>
      expect(view.result.current.cliTrust[CLI_ID]).toMatchObject({
        status: "trusted",
        fingerprint,
        firstUse: true,
      }),
    );
  });

  it("refuses a changed identity, then attaches after Trust new key", async () => {
    const previous = await fakeCli();
    const pinStore = createMemoryCliPinStore({ [CLI_ID]: previous.identityPublicKey });
    currentCli = await fakeCli();
    const view = renderHook(() => useTerminalSessions({ pinStore }));
    message({
      type: "terminals",
      clis: [await listedCli(currentCli)],
      terminals: [listedTerminal(true)],
    });
    await waitFor(() =>
      expect(view.result.current.tabs[0]).toMatchObject({
        status: expect.objectContaining({ phase: "rejected", reason: "identity_changed" }),
      }),
    );
    expect(sentOfType("attach")).toEqual([]);
    const trust = view.result.current.cliTrust[CLI_ID];
    expect(trust).toMatchObject({
      status: "changed",
      pinnedFingerprint: await cliIdentityFingerprint(base64UrlToBytes(previous.identityPublicKey)),
      fingerprint: await cliIdentityFingerprint(base64UrlToBytes(currentCli.identityPublicKey)),
    });
    expect(pinStore.pins.get(CLI_ID)).toBe(previous.identityPublicKey);

    if (trust?.status !== "changed") throw new Error("expected a changed identity");
    let applied = false;
    await act(async () => {
      applied = await view.result.current.trustNewKey(CLI_ID, trust);
    });
    expect(applied).toBe(true);
    expect(pinStore.pins.get(CLI_ID)).toBe(currentCli.identityPublicKey);
    expect(view.result.current.cliTrust[CLI_ID]).toMatchObject({ status: "trusted" });
    await attachAsCli(VIEWER_ID);
    await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
  });

  it("pins nothing when the key changes again while the dialog is open", async () => {
    const previous = await fakeCli();
    const pinStore = createMemoryCliPinStore({ [CLI_ID]: previous.identityPublicKey });
    currentCli = await fakeCli();
    const view = renderHook(() => useTerminalSessions({ pinStore }));
    message({
      type: "terminals",
      clis: [await listedCli(currentCli)],
      terminals: [listedTerminal(true)],
    });
    await waitFor(() =>
      expect(view.result.current.cliTrust[CLI_ID]).toMatchObject({ status: "changed" }),
    );
    // The dialog opens on this state.
    const shown = view.result.current.cliTrust[CLI_ID];
    if (shown?.status !== "changed") throw new Error("expected a changed identity");

    // Another signed identity arrives before the user confirms.
    const swapped = await fakeCli();
    currentCli = swapped;
    message({
      type: "terminals",
      clis: [await listedCli(swapped)],
      terminals: [listedTerminal(true)],
    });
    const swappedFingerprint = await cliIdentityFingerprint(
      base64UrlToBytes(swapped.identityPublicKey),
    );
    await waitFor(() =>
      expect(view.result.current.cliTrust[CLI_ID]).toMatchObject({
        status: "changed",
        fingerprint: swappedFingerprint,
      }),
    );

    let applied = true;
    await act(async () => {
      applied = await view.result.current.trustNewKey(CLI_ID, shown);
    });
    expect(applied).toBe(false);
    expect(pinStore.pins.get(CLI_ID)).toBe(previous.identityPublicKey);
    expect(view.result.current.cliTrust[CLI_ID]).toMatchObject({
      status: "changed",
      fingerprint: swappedFingerprint,
      identityPublicKey: swapped.identityPublicKey,
    });
    expect(view.result.current.tabs[0]).toMatchObject({
      status: expect.objectContaining({ phase: "rejected", reason: "identity_changed" }),
    });
    await settle();
    expect(sentOfType("attach")).toEqual([]);
  });

  it("refuses a CLI whose signature does not cover its terminal key", async () => {
    currentCli = await fakeCli();
    const pinStore = createMemoryCliPinStore();
    const view = renderHook(() => useTerminalSessions({ pinStore }));
    const listed = await listedCli(currentCli);
    message({
      type: "terminals",
      // Signed for another slug: the relay cannot re-bind a statement.
      clis: [
        {
          ...listed,
          identitySignature: await currentCli.sign(currentCli.ecdh.publicKeyRaw, "other"),
        },
      ],
      terminals: [listedTerminal(true)],
    });
    await waitFor(() =>
      expect(view.result.current.tabs[0]).toMatchObject({
        status: expect.objectContaining({ phase: "rejected", reason: "identity_invalid" }),
      }),
    );
    expect(view.result.current.cliTrust[CLI_ID]).toEqual({ status: "invalid" });
    expect(sentOfType("attach")).toEqual([]);
    expect(pinStore.pins.size).toBe(0);
  });

  it("refuses a CLI that lists no identity", async () => {
    currentCli = await fakeCli();
    const view = renderHook(() => useTerminalSessions({ pinStore: createMemoryCliPinStore() }));
    const listed = await listedCli(currentCli);
    message({
      type: "terminals",
      clis: [{ ...listed, identityPublicKey: null, identitySignature: null }],
      terminals: [listedTerminal(true)],
    });
    await waitFor(() =>
      expect(view.result.current.cliTrust[CLI_ID]).toEqual({ status: "invalid" }),
    );
    expect(sentOfType("attach")).toEqual([]);
  });

  it("drops a handshake answered with an ECDH key the identity did not sign", async () => {
    currentCli = await fakeCli();
    const view = renderHook(() => useTerminalSessions({ pinStore: createMemoryCliPinStore() }));
    message({
      type: "terminals",
      clis: [await listedCli(currentCli)],
      terminals: [listedTerminal(true)],
    });
    await attachAsCli(VIEWER_ID, 0, await generateEphemeralHandshake());
    await waitFor(() =>
      expect(view.result.current.tabs[0]).toMatchObject({
        status: expect.objectContaining({ phase: "rejected", reason: "identity_mismatch" }),
      }),
    );
    expect(sentOfType("detach")).toEqual([{ type: "detach", terminalId: TERMINAL_ID }]);
    expect(sentOfType("list")).toHaveLength(1);
  });
});

describe("useTerminalSessions browser identity readiness", () => {
  it("holds automatic attaches until the browser identity loads", async () => {
    identity.status = "loading";
    currentCli = await fakeCli();
    const view = renderHook(() => useTerminalSessions({ pinStore: createMemoryCliPinStore() }));
    message({
      type: "terminals",
      clis: [await listedCli(currentCli)],
      terminals: [listedTerminal(true)],
    });
    // The identity check finishes, but no handshake goes out without an identity.
    await waitFor(() =>
      expect(view.result.current.cliTrust[CLI_ID]).toMatchObject({ status: "trusted" }),
    );
    await settle();
    expect(sentOfType("attach")).toEqual([]);
    expect(view.result.current.tabs[0]).toMatchObject({
      status: { phase: "opening", approvalCode: null, reopen: null },
    });

    identity.status = "ready";
    view.rerender();
    await attachAsCli(VIEWER_ID);
    await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
    expect(sentOfType("attach")).toHaveLength(1);
  });

  it("retries a tab refused for a missing browser identity once it loads", async () => {
    currentCli = await fakeCli();
    const view = renderHook(() => useTerminalSessions({ pinStore: createMemoryCliPinStore() }));
    message({
      type: "terminals",
      clis: [await listedCli(currentCli)],
      terminals: [listedTerminal(true)],
    });
    // The mocked identity has no public key, so this attach carries none.
    const first = await waitFor(() => {
      const entry = sentOfType("attach")[0];
      if (!entry) throw new Error("no attach");
      return entry;
    });
    expect(first).not.toHaveProperty("identity");
    message({
      type: "rejected",
      terminalId: TERMINAL_ID,
      reason: "approval_required",
      approvalCode: null,
    });
    expect(view.result.current.tabs[0]).toMatchObject({
      status: expect.objectContaining({ phase: "rejected", reason: "approval_required" }),
    });
    // The identity finishes loading.
    identity.status = "loading";
    view.rerender();
    identity.status = "ready";
    view.rerender();
    await attachAsCli(VIEWER_ID, 1);
    await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
  });

  it("refuses for a browser identity that failed to load, and never waits for it", async () => {
    identity.status = "failed";
    currentCli = await fakeCli();
    const view = renderHook(() => useTerminalSessions({ pinStore: createMemoryCliPinStore() }));
    expect(view.result.current.identityStatus).toBe("failed");
    message({
      type: "terminals",
      clis: [await listedCli(currentCli)],
      terminals: [listedTerminal(true)],
    });
    // It will not load later: the attach goes out without it.
    const first = await waitFor(() => {
      const entry = sentOfType("attach")[0];
      if (!entry) throw new Error("no attach");
      return entry;
    });
    expect(first).not.toHaveProperty("identity");
    message({
      type: "rejected",
      terminalId: TERMINAL_ID,
      reason: "approval_required",
      approvalCode: null,
    });
    expect(view.result.current.tabs[0]).toMatchObject({
      status: { phase: "rejected", reason: BROWSER_IDENTITY_UNAVAILABLE },
    });
    view.rerender();
    await settle();
    expect(sentOfType("attach")).toHaveLength(1);
  });

  it("does not retry other refusals when the identity loads", async () => {
    currentCli = await fakeCli();
    const view = renderHook(() => useTerminalSessions({ pinStore: createMemoryCliPinStore() }));
    message({
      type: "terminals",
      clis: [await listedCli(currentCli)],
      terminals: [listedTerminal(true)],
    });
    await waitFor(() => expect(sentOfType("attach")).toHaveLength(1));
    message({ type: "rejected", terminalId: TERMINAL_ID, reason: "denied", approvalCode: null });
    identity.status = "loading";
    view.rerender();
    identity.status = "ready";
    view.rerender();
    await settle();
    expect(sentOfType("attach")).toHaveLength(1);
    expect(view.result.current.tabs[0]).toMatchObject({
      status: expect.objectContaining({ phase: "rejected" }),
    });
  });
});

describe("useTerminalSessions reconnection", () => {
  it("discards a handshake that finishes after the socket dropped", async () => {
    currentCli = await fakeCli();
    const listed = await listedCli(currentCli);
    const view = renderHook(() => useTerminalSessions({ pinStore: createMemoryCliPinStore() }));
    message({ type: "terminals", clis: [listed], terminals: [listedTerminal(true)] });
    // The socket drops while the browser is still deriving the session keys.
    await attachAsCli(VIEWER_ID, 0, undefined, () => handlers().onDisconnect?.());
    await settle();
    expect(view.result.current.tabs[0]).toMatchObject({
      status: expect.objectContaining({ phase: "opening" }),
    });

    // The next socket lists the terminal again, and the tab reattaches.
    act(() => handlers().onOpen?.());
    message({ type: "terminals", clis: [listed], terminals: [listedTerminal(true)] });
    await attachAsCli(VIEWER_ID, 1);
    await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
  });

  it("drops an identity check that finishes on an earlier socket", async () => {
    currentCli = await fakeCli();
    const listed = await listedCli(currentCli);
    renderHook(() => useTerminalSessions({ pinStore: createMemoryCliPinStore() }));
    act(() => {
      handlers().onMessage({
        type: "terminals",
        clis: [listed],
        terminals: [listedTerminal(true)],
      });
      // Disconnect before the trust check lets the attach go out.
      handlers().onDisconnect?.();
    });
    await settle();
    expect(sentOfType("attach")).toEqual([]);
    act(() => handlers().onOpen?.());
    message({ type: "terminals", clis: [listed], terminals: [listedTerminal(true)] });
    await waitFor(() => expect(sentOfType("attach")).toHaveLength(1));
  });
});

describe("useTerminalSessions terminals gone while disconnected", () => {
  it("marks a tab exited when the next list no longer has its terminal", async () => {
    const { view, localId } = await setup();
    expect(sentOfType("attach")).toHaveLength(1);
    act(() => handlers().onDisconnect?.());
    expect(view.result.current.tabs[0]).toMatchObject({
      status: expect.objectContaining({ phase: "opening" }),
    });

    act(() => handlers().onOpen?.());
    message({
      type: "terminals",
      clis: [await listedCli(requireCli())],
      terminals: [],
    });
    expect(view.result.current.tabs[0]).toMatchObject({
      localId,
      status: { phase: "exited", cause: "gone" },
    });
    await settle();
    expect(sentOfType("attach")).toHaveLength(1);
    // Input to the ended tab goes nowhere.
    act(() => view.result.current.sendInput(localId, "ls\r"));
    await settle();
    expect(socket.sendFrame).not.toHaveBeenCalled();
  });

  it("reattaches a terminal the next list still has", async () => {
    const { view } = await setup();
    act(() => handlers().onDisconnect?.());
    act(() => handlers().onOpen?.());
    message({
      type: "terminals",
      clis: [await listedCli(requireCli())],
      terminals: [listedTerminal(true)],
    });
    expect(view.result.current.tabs[0]).toMatchObject({
      status: expect.objectContaining({ phase: "opening", reopen: null }),
    });
    await attachAsCli(VIEWER_ID, 1);
    await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
  });

  it("does not end a terminal the relay named after the list was requested", async () => {
    currentCli = await fakeCli();
    const listed = await listedCli(currentCli);
    const view = renderHook(() => useTerminalSessions({ pinStore: createMemoryCliPinStore() }));
    act(() => handlers().onOpen?.());
    message({ type: "terminals", clis: [listed], terminals: [] });
    await openAfterList(
      () => view.result.current.openTicket({ cliDeviceId: CLI_ID, ticket: TICKET }),
      [listed],
    );
    await waitFor(() => expect(sentOfType("open")).toHaveLength(1));

    // A new socket asks for the list, then the relay acknowledges the open.
    act(() => handlers().onOpen?.());
    await waitFor(() => expect(sentOfType("open")).toHaveLength(2));
    message({ type: "opening", terminalId: TERMINAL_ID, viewerId: VIEWER_ID });
    // That list was built before the relay registered the terminal.
    message({ type: "terminals", clis: [listed], terminals: [] });
    expect(view.result.current.tabs[0]).toMatchObject({
      terminalId: TERMINAL_ID,
      status: expect.objectContaining({ phase: "opening", reopen: null }),
    });
  });
});

describe("useTerminalSessions CLI list refresh", () => {
  it("opens a CLI that came online after the last list", async () => {
    currentCli = await fakeCli();
    const view = renderHook(() => useTerminalSessions({ pinStore: createMemoryCliPinStore() }));
    // Connected before the CLI came online: the relay listed no CLIs.
    message({ type: "terminals", clis: [], terminals: [] });

    act(() => view.result.current.openTicket({ cliDeviceId: CLI_ID, ticket: TICKET }));
    await waitFor(() => expect(sentOfType("list")).toHaveLength(1));
    // Nothing opens until the fresh list arrives.
    expect(sentOfType("open")).toEqual([]);
    expect(view.result.current.tabs).toEqual([]);

    message({ type: "terminals", clis: [await listedCli(currentCli)], terminals: [] });
    await waitFor(() => expect(sentOfType("open")).toHaveLength(1));
    expect(view.result.current.tabs).toEqual([
      expect.objectContaining({
        cliDeviceId: CLI_ID,
        status: expect.objectContaining({ phase: "opening" }),
      }),
    ]);
  });

  it("keeps a terminal closed with X out of later lists", async () => {
    const { view, localId } = await setupV2();
    const listed = await listedCli(requireCli());
    act(() => view.result.current.detachTab(localId));
    expect(sentOfType("detach")).toEqual([{ type: "detach", terminalId: TERMINAL_ID }]);
    expect(view.result.current.tabs).toEqual([]);

    // Opening the picker refreshes the list. The shell still runs, so the
    // relay names it; it must not come back as a tab or take a viewer slot.
    const attaches = sentOfType("attach").length;
    await act(async () => {
      const refreshed = view.result.current.refreshClis();
      handlers().onMessage({
        type: "terminals",
        clis: [listed],
        terminals: [listedTerminal(true)],
      });
      await refreshed;
    });
    expect(view.result.current.tabs).toEqual([]);
    expect(sentOfType("attach")).toHaveLength(attaches);

    // Once it ends (no longer listed), a new terminal with that id is shown.
    message({ type: "terminals", clis: [listed], terminals: [] });
    message({ type: "terminals", clis: [listed], terminals: [listedTerminal(true)] });
    expect(view.result.current.tabs).toEqual([
      expect.objectContaining({ terminalId: TERMINAL_ID }),
    ]);
  });
});

describe("useTerminalSessions pushed lists", () => {
  beforeEach(async () => {
    // Handshakes of the previous test may still finish on the shared socket mock.
    await settle();
    socket.send.mockReset();
    socket.sendFrame.mockReset();
  });

  it("ends a live tab a pushed snapshot no longer lists", async () => {
    const { view, localId } = await setup();
    await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
    message({
      type: "terminals",
      pushed: true,
      clis: [await listedCli(requireCli())],
      terminals: [],
    });
    expect(view.result.current.tabs[0]).toMatchObject({
      localId,
      status: { phase: "exited", cause: "gone" },
    });
  });

  it("does not end a user terminal that is still attaching when a push omits it", async () => {
    currentCli = await fakeCli();
    const listed = await listedCli(currentCli);
    const view = renderHook(() => useTerminalSessions({ pinStore: createMemoryCliPinStore() }));
    message({ type: "terminals", clis: [listed], terminals: [listedTerminal(true)] });
    expect(view.result.current.tabs[0]?.status.phase).toBe("opening");
    message({ type: "terminals", pushed: true, clis: [listed], terminals: [] });
    expect(view.result.current.tabs[0]?.status.phase).toBe("opening");
  });
});

describe("useTerminalSessions terminal tickets", () => {
  /** Plays the relay and CLI side of an open: `opening`, then `opened` with derived keys. */
  async function openAsCli(): Promise<Cli> {
    const open = await waitFor(() => {
      const entry = sentOfType("open")[0];
      if (!entry) throw new Error("no open");
      return entry;
    });
    message({
      type: "opening",
      terminalId: TERMINAL_ID,
      viewerId: VIEWER_ID,
      requestId: open.requestId,
    });
    const cli = requireCli().ecdh;
    const cliNonce = crypto.getRandomValues(new Uint8Array(16));
    const browserPublicRaw = base64UrlToBytes(open.publicKey);
    const keys = await deriveTerminalSessionKeysV2({
      browserPrivateKey: cli.privateKey,
      cliPublicKey: await importEcdhPublicRaw(browserPublicRaw),
      browserNonce: base64UrlToBytes(open.nonce),
      cliNonce,
      terminalId: TERMINAL_ID,
      cliPublicRaw: cli.publicKeyRaw,
      browserPublicRaw,
      viewerId: VIEWER_ID,
    });
    message({
      type: "opened",
      terminalId: TERMINAL_ID,
      cliPublicKey: bytesToBase64Url(cli.publicKeyRaw),
      cliNonce: bytesToBase64Url(cliNonce),
    });
    return { keys, unicastSeq: 0n, viewerId: VIEWER_ID };
  }

  async function openWith(typedCommand?: string) {
    currentCli = await fakeCli();
    const view = renderHook(() => useTerminalSessions({ pinStore: createMemoryCliPinStore() }));
    const listed = await listedCli(currentCli);
    message({ type: "terminals", clis: [listed], terminals: [] });
    await openAfterList(
      () =>
        view.result.current.openTicket({
          cliDeviceId: CLI_ID,
          ticket: TICKET,
          ...(typedCommand !== undefined ? { typedCommand } : {}),
        }),
      [listed],
    );
    return view;
  }

  function pasteMode(view: Awaited<ReturnType<typeof openWith>>, initial = false) {
    const localId = view.result.current.tabs[0]?.localId ?? "";
    let on = initial;
    act(() => view.result.current.registerPasteMode(localId, () => on));
    return (next: boolean) =>
      act(() => {
        on = next;
        view.result.current.pasteModeChanged(localId);
      });
  }

  it.each(["echo queued", "echo a\necho b"])(
    "cancels %j when IME composition stays uncommitted across the quiet timeout",
    async (command) => {
      const view = await openWith(command);
      const cli = await openAsCli();
      await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
      const localId = view.result.current.tabs[0]?.localId ?? "";
      pasteMode(view, true);
      const globals = globalThis as unknown as Record<string, unknown>;
      const saved = { ResizeObserver: globals.ResizeObserver, matchMedia: globals.matchMedia };
      globals.ResizeObserver = class {
        observe() {}
        disconnect() {}
      };
      globals.matchMedia = () => ({
        matches: false,
        addListener() {},
        removeListener() {},
        addEventListener() {},
        removeEventListener() {},
      });
      const context: Partial<CanvasRenderingContext2D> = {
        measureText: () => ({ width: 8 }) as TextMetrics,
        createLinearGradient: () => ({ addColorStop() {} }),
        fillRect() {},
        clearRect() {},
        getImageData: () => ({ data: new Uint8ClampedArray([0, 0, 0, 255]) }) as ImageData,
      };
      const canvas = vi
        .spyOn(HTMLCanvasElement.prototype, "getContext")
        .mockImplementation(() => context as CanvasRenderingContext2D);
      const container = document.body.appendChild(document.createElement("div"));
      const xterm = renderHook(() =>
        useXterm({
          active: true,
          selecting: false,
          follow: null,
          shiftEnter: "off",
          onResize() {},
          onData: (data, origin) => view.result.current.sendInput(localId, data, origin),
        }),
      );
      try {
        act(() => xterm.result.current.containerRef(container));
        const textarea = container.querySelector("textarea");
        if (!textarea) throw new Error("xterm not open");
        useFakeClock();
        await liveOutput(cli, "$ ");
        await settle();
        await advanceClock(100);
        act(() => {
          textarea.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
          textarea.value = "漢";
          textarea.dispatchEvent(
            new CompositionEvent("compositionupdate", { data: "漢", bubbles: true }),
          );
        });
        expect(view.result.current.tabs[0]?.typedCommandNote?.reason).toBe("typedFirst");
        await advanceClock(2500);
        expect(socket.sendFrame).not.toHaveBeenCalled();
        act(() => {
          textarea.dispatchEvent(
            new CompositionEvent("compositionend", { data: "漢", bubbles: true }),
          );
        });
        await advanceClock(400);
        expect((await browserFrames(cli)).filter((frame) => "data" in frame)).toEqual([
          { seq: 1, data: "漢" },
        ]);
      } finally {
        xterm.unmount();
        container.remove();
        canvas.mockRestore();
        Object.assign(globals, saved);
      }
    },
  );

  it.each(["fresh open", "reattach"])(
    "%s: delayed split replay cannot authorize multi-line typing, even after parsing",
    async (attach) => {
      const view = await openWith("echo a\necho b");
      let cli = await openAsCli();
      await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
      const localId = view.result.current.tabs[0]?.localId ?? "";
      if (attach === "reattach") {
        // The command was waiting when its first attach ended.
        message({ type: "detached", terminalId: TERMINAL_ID, reason: "slow" });
        await waitFor(() => expect(sentOfType("attach")).toHaveLength(1));
        cli = await attachAsCli(VIEWER_ID);
        await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
        message({ type: "viewers", terminalId: TERMINAL_ID, count: 1, writer: "you" });
      }
      const term = new Terminal();
      let pending = 0;
      const writer = createReplayAwareWriter(
        {
          reset: () => term.reset(),
          write: (data, callback) => {
            pending += 1;
            term.write(data, () => {
              pending -= 1;
              callback?.();
              view.result.current.pasteModeChanged(localId);
            });
          },
        },
        new CopyOutGate(),
      );
      let unsubscribe = () => {};
      act(() => {
        view.result.current.registerPasteMode(
          localId,
          () => pending === 0 && term.modes.bracketedPasteMode,
        );
        unsubscribe = view.result.current.subscribeOutput(
          localId,
          (event) => {
            if (event.kind === "data") writer.write(event.data, event.replay);
          },
          () => writer.reset(),
          () => writer.retire(),
        );
      });
      try {
        useFakeClock();
        // Historical prompt: this chunk is fully parsed, and the next chunk is delayed
        // longer than both the quiet period and the fallback note's grace period.
        await unicast(cli, text("\x1b[?2004h$ "));
        await settle();
        await advanceClock(2100);
        expect(pending).toBe(0);
        expect(term.modes.bracketedPasteMode).toBe(true);
        expect(socket.sendFrame).not.toHaveBeenCalled();
        expect(view.result.current.tabs[0]?.typedCommandNote?.reason).toBe("unsupported");
        // Later replay proves the actual shell had already disabled safe paste.
        await unicast(cli, text("\x1b[?2004lrunning"));
        await settle();
        await advanceClock(400);
        expect(term.modes.bracketedPasteMode).toBe(false);
        expect(socket.sendFrame).not.toHaveBeenCalled();
        // Even a replay ending with safe paste on is insufficient; without a live
        // boundary the note and Copy fallback must remain.
        await unicast(cli, text("\x1b[?2004h$ "));
        await settle();
        await advanceClock(400);
        expect(term.modes.bracketedPasteMode).toBe(true);
        expect(socket.sendFrame).not.toHaveBeenCalled();
        expect(view.result.current.tabs[0]?.typedCommandNote?.reason).toBe("unsupported");
        await liveOutput(cli, "\x1b[?2004lrunning");
        await settle();
        await advanceClock(400);
        expect(socket.sendFrame).not.toHaveBeenCalled();
        // Live output with safe paste on comes after the note: the command has ended.
        await liveOutput(cli, "\x1b[?2004h$ ");
        await settle();
        await advanceClock(400);
        expect(socket.sendFrame).not.toHaveBeenCalled();
        expect(view.result.current.tabs[0]?.typedCommandNote?.reason).toBe("unsupported");
      } finally {
        unsubscribe();
        writer.dispose();
        term.dispose();
      }
    },
  );

  it("waits to declare a multi-line command unsupported while xterm still has pending writes", async () => {
    const view = await openWith("echo a\necho b");
    const cli = await openAsCli();
    await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
    const localId = view.result.current.tabs[0]?.localId ?? "";
    let pending = true;
    let supported = false;
    act(() => {
      view.result.current.registerPasteMode(
        localId,
        () => !pending && supported,
        () => pending,
      );
    });
    useFakeClock();
    await liveOutput(cli, "\x1b[?2004h$ ");
    await settle();
    // Grace timer fires while xterm has not yet parsed the queued write.
    await advanceClock(2100);
    expect(view.result.current.tabs[0]?.typedCommandNote).toBeUndefined();
    // Once xterm parses the write and enables bracketed paste, the command types normally.
    pending = false;
    supported = true;
    act(() => view.result.current.pasteModeChanged(localId));
    await advanceClock(400);
    await settle();
    expect(view.result.current.tabs[0]?.typedCommandNote).toBeUndefined();
    expect(socket.sendFrame).toHaveBeenCalled();
  });

  it.each(["echo queued", "echo a\necho b"])(
    "cancels %j as soon as an image upload starts, before the quiet timeout",
    async (command) => {
      const view = await openWith(command);
      const cli = await openAsCli();
      await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
      const localId = view.result.current.tabs[0]?.localId ?? "";
      pasteMode(view, true);
      let release = () => {};
      const upload = vi.spyOn(TerminalImageTransfer.prototype, "upload").mockImplementation(
        () =>
          new Promise((resolve) => {
            release = () =>
              resolve({ id: "0".repeat(32), text: "/tmp/image.png ", cancel: () => {} });
          }),
      );
      try {
        useFakeClock();
        await liveOutput(cli, "$ ");
        await settle();
        await advanceClock(100);
        let uploading: ReturnType<typeof view.result.current.uploadImage> | undefined;
        act(() => {
          uploading = view.result.current.uploadImage(
            localId,
            new File(["image"], "image.png", { type: "image/png" }),
            () => {},
          );
        });
        expect(upload).toHaveBeenCalledTimes(1);
        expect(view.result.current.tabs[0]?.typedCommandNote?.reason).toBe("typedFirst");
        await advanceClock(2500);
        expect(socket.sendFrame).not.toHaveBeenCalled();
        await act(async () => {
          release();
          const attachment = await uploading;
          if (!attachment) throw new Error("upload did not start");
          await view.result.current.pasteImage(localId, attachment.id, attachment.text);
        });
        await advanceClock(400);
        expect(socket.sendFrame).toHaveBeenCalledTimes(1);
        const frame = socket.sendFrame.mock.calls[0]?.[0];
        if (!frame) throw new Error("no image paste frame");
        const sealed = decodeSealedFrame(frame);
        const plaintext = await openTerminalBytesV2({
          key: cli.keys.browserToCli,
          terminalId: TERMINAL_ID,
          viewerId: cli.viewerId,
          direction: DIRECTION_BROWSER_TO_CLI,
          seq: BigInt(sealed.seq),
          ciphertext: sealed.body,
        });
        expect(Array.from(plaintext)).toEqual(
          Array.from(
            encodeTerminalImageControl(TERMINAL_IMAGE_PASTE, "0".repeat(32), "/tmp/image.png "),
          ),
        );
        expect(view.result.current.tabs[0]?.typedCommandNote?.reason).toBe("typedFirst");
      } finally {
        release();
        upload.mockRestore();
      }
    },
  );

  it.each(["printf a\nprintf b", "echo\thi"])(
    "waits for safe paste, then sends %j once, bracketed with no Enter",
    async (command) => {
      const view = await openWith(command);
      const cli = await openAsCli();
      await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
      const setPaste = pasteMode(view);
      // Another tab's safe-paste mode never authorizes this tab.
      act(() => view.result.current.registerPasteMode("another-tab", () => true));
      useFakeClock();
      await liveOutput(cli, "$ ");
      await settle();
      await advanceClock(1000);
      expect(socket.sendFrame).not.toHaveBeenCalled();
      expect(view.result.current.tabs[0]?.typedCommandNote ?? null).toBeNull();
      setPaste(true);
      await advanceClock(400);
      expect(await browserFrames(cli)).toEqual([
        { seq: 1, data: `\x1b[200~${command.replaceAll("\n", "\r")}\x1b[201~` },
      ]);
      expect(view.result.current.tabs[0]?.typedCommandNote ?? null).toBeNull();
      setPaste(false);
      setPaste(true);
      await unicast(cli, text("another prompt"));
      await advanceClock(2500);
      expect(socket.sendFrame).toHaveBeenCalledTimes(1);
    },
  );

  it.each([true, false])(
    "shows one note per command: the person's own paste after the note (dismissed: %s) brings none back",
    async (dismissed) => {
      // A shell without safe paste (dash): the note, then the person pastes the copied lines.
      const command = "echo a\necho b\necho c";
      const view = await openWith(command);
      const cli = await openAsCli();
      await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
      pasteMode(view);
      const localId = view.result.current.tabs[0]?.localId ?? "";
      useFakeClock();
      await liveOutput(cli, "$ ");
      await settle();
      await advanceClock(2100);
      expect(view.result.current.tabs[0]?.typedCommandNote?.reason).toBe("unsupported");
      if (dismissed) act(() => view.result.current.dismissTypedCommandNote(localId));
      act(() => view.result.current.sendInput(localId, command, "user"));
      await advanceClock(2500);
      // Not dismissed: the same note stays (it already ended the command); dismissed: none.
      expect(view.result.current.tabs[0]?.typedCommandNote?.reason ?? null).toBe(
        dismissed ? null : "unsupported",
      );
      // Only the person's paste went out; the command was never typed as well.
      expect((await browserFrames(cli)).filter((f) => "data" in f).map((f) => f.data)).toEqual([
        command,
      ]);
    },
  );

  it.each([true, false])(
    "decides a frame in flight when the safe-paste grace ends when it settles (paste still on: %s)",
    async (stillOn) => {
      const view = await openWith("echo a\necho b");
      const cli = await openAsCli();
      await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
      const setPaste = pasteMode(view, true);
      useFakeClock();
      await liveOutput(cli, "$ ");
      await settle();
      let entered = () => {};
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release = () => {};
      sealing.hold = {
        text: "echo a",
        entered,
        release: new Promise<void>((resolve) => {
          release = resolve;
        }),
      };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
        await started;
      });
      if (!stillOn) setPaste(false);
      // The grace ends while the frame is being sealed: no note yet, it is being typed.
      await advanceClock(2100);
      expect(view.result.current.tabs[0]?.typedCommandNote ?? null).toBeNull();
      await act(async () => release());
      await settle();
      await advanceClock(400);
      const frames = async () =>
        (await browserFrames(cli)).filter((f) => "data" in f).map((f) => f.data);
      if (stillOn) {
        expect(await frames()).toEqual(["\x1b[200~echo a\recho b\x1b[201~"]);
        expect(view.result.current.tabs[0]?.typedCommandNote ?? null).toBeNull();
        return;
      }
      // Refused after sealing: one note, nothing typed, and never typed later.
      expect(await frames()).toEqual([]);
      expect(view.result.current.tabs[0]?.typedCommandNote?.reason).toBe("unsupported");
      setPaste(true);
      await liveOutput(cli, "$ ");
      await advanceClock(2500);
      expect(await frames()).toEqual([]);
    },
  );

  it("never types a command once its note said safe paste was not confirmed", async () => {
    const view = await openWith("echo a\necho b");
    const cli = await openAsCli();
    await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
    const setPaste = pasteMode(view);
    useFakeClock();
    await liveOutput(cli, "$ ");
    await settle();
    await advanceClock(2100);
    expect(view.result.current.tabs[0]?.typedCommandNote?.reason).toBe("unsupported");
    // `exec bash` in a dash tab: the new shell turns safe paste on.
    setPaste(true);
    await liveOutput(cli, "\x1b[?2004h$ ");
    await settle();
    await advanceClock(2500);
    expect(socket.sendFrame).not.toHaveBeenCalled();
    expect(view.result.current.tabs[0]?.typedCommandNote?.reason).toBe("unsupported");
  });

  it("sends the maximum command in one frame, without mixing a terminal reply into it", async () => {
    const command = ("a".repeat(2048) + "\n").repeat(129).slice(0, TYPED_COMMAND_MAX_BYTES);
    const view = await openWith(command);
    const cli = await openAsCli();
    await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
    pasteMode(view, true);
    const localId = view.result.current.tabs[0]?.localId ?? "";
    useFakeClock();
    await liveOutput(cli, "$ ");
    await settle();
    act(() => view.result.current.sendInput(localId, "\x1b[?1;2c", "reply"));
    await advanceClock(400);
    const frames = await browserFrames(cli);
    expect(frames).toHaveLength(2);
    expect(frames[0]).toMatchObject({ data: "\x1b[?1;2c" });
    expect(frames[1]).toMatchObject({
      data: `\x1b[200~${command.replaceAll("\n", "\r")}\x1b[201~`,
    });
    expect(socket.sendFrame).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["", "unsafe"],
    ["echo a\n", "unsafe"],
    ["a".repeat(2049), "tooLarge"],
  ] as const)("keeps a refusal with the opened tab (%j)", async (command, reason) => {
    const view = await openWith(command);
    await waitFor(() =>
      expect(view.result.current.tabs[0]?.typedCommandNote).toEqual({ command, reason }),
    );
  });

  it.each(["x", "\x1b[200~a\rb\x1b[201~"])(
    "refuses after the person typed or pasted %j first, but replies do not count",
    async (input) => {
      const view = await openWith("echo a\necho b");
      const cli = await openAsCli();
      await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
      const setPaste = pasteMode(view);
      const localId = view.result.current.tabs[0]?.localId ?? "";
      useFakeClock();
      act(() => view.result.current.sendInput(localId, input, "user"));
      await advanceClock(100);
      await liveOutput(cli, "$ ");
      setPaste(true);
      await advanceClock(2500);
      expect((await browserFrames(cli)).filter((f) => "data" in f).map((f) => f.data)).toEqual([
        input,
      ]);
      expect(view.result.current.tabs[0]?.typedCommandNote?.reason).toBe("typedFirst");
    },
  );

  it.each(["echo queued", "echo a\necho b"])(
    "returns %j to waiting when output arrives during sealing, without holding replies",
    async (command) => {
      const view = await openWith(command);
      const cli = await openAsCli();
      await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
      pasteMode(view, true);
      const localId = view.result.current.tabs[0]?.localId ?? "";
      useFakeClock();
      await liveOutput(cli, "$ ");
      await settle();
      let entered = () => {};
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release = () => {};
      sealing.hold = {
        text: "echo",
        entered,
        release: new Promise<void>((resolve) => {
          release = resolve;
        }),
      };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
        await started;
      });
      await advanceClock(500);
      await liveOutput(cli, "more startup output\n$ ");
      await settle();
      act(() => view.result.current.sendInput(localId, "\x1b[0n", "reply"));
      await act(async () => release());
      await settle();
      expect(
        (await browserFrames(cli)).filter((frame) => "data" in frame).map((frame) => frame.data),
      ).toEqual(["\x1b[0n"]);
      await advanceClock(200);
      expect(socket.sendFrame).toHaveBeenCalledTimes(1);
      await advanceClock(150);
      const expected = command.includes("\n")
        ? `\x1b[200~${command.replaceAll("\n", "\r")}\x1b[201~`
        : command;
      expect(
        (await browserFrames(cli)).filter((frame) => "data" in frame).map((frame) => frame.data),
      ).toEqual(["\x1b[0n", expected]);
      await liveOutput(cli, "echoed output");
      await advanceClock(400);
      expect(socket.sendFrame).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["mode", "selecting", "detach", "user"] as const)(
    "rechecks paste safety after sealing and %s",
    async (change) => {
      const command = "echo a\necho b";
      const view = await openWith(command);
      const cli = await openAsCli();
      await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
      const setPaste = pasteMode(view, true);
      const localId = view.result.current.tabs[0]?.localId ?? "";
      useFakeClock();
      await liveOutput(cli, "$ ");
      await settle();
      let entered = () => {};
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let release = () => {};
      sealing.hold = {
        text: "echo a",
        entered,
        release: new Promise<void>((resolve) => {
          release = resolve;
        }),
      };
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
        await started;
      });
      setPaste(false);
      if (change === "selecting") act(() => view.result.current.setSelecting(localId));
      if (change === "detach")
        message({ type: "detached", terminalId: TERMINAL_ID, reason: "slow" });
      if (change === "user") act(() => view.result.current.sendInput(localId, "x"));
      await act(async () => release());
      await settle();
      if (change === "detach") {
        await advanceClock(2000);
        vi.useRealTimers();
        await waitFor(() => expect(sentOfType("attach")).toHaveLength(1), { timeout: 3000 });
        const next = await attachAsCli(VIEWER_ID, 0);
        await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
        act(() => view.result.current.sendResize(localId, 100, 30));
        useFakeClock();
        // Even an old view still reporting mode on is insufficient: this attach
        // has not shown fresh output yet.
        setPaste(true);
        await advanceClock(400);
        expect((await browserFrames(next)).filter((f) => "data" in f)).toEqual([]);
        setPaste(false);
        await liveOutput(next, "$ ");
        await advanceClock(400);
        expect((await browserFrames(next)).filter((f) => "data" in f)).toEqual([]);
        setPaste(true);
        await advanceClock(400);
        expect((await browserFrames(next)).filter((f) => "data" in f).map((f) => f.data)).toEqual([
          "\x1b[200~echo a\recho b\x1b[201~",
        ]);
        return;
      }
      if (change === "selecting") act(() => view.result.current.setSelecting(null));
      await advanceClock(2500);
      expect((await browserFrames(cli)).filter((f) => "data" in f).map((f) => f.data)).toEqual(
        change === "user" ? ["x"] : [],
      );
      expect(view.result.current.tabs[0]?.typedCommandNote?.reason).toBe(
        change === "user" ? "typedFirst" : "unsupported",
      );
      // After its note the command is never typed, even once safe paste is on again.
      setPaste(true);
      await advanceClock(400);
      expect((await browserFrames(cli)).filter((f) => "data" in f).map((f) => f.data)).toEqual(
        change === "user" ? ["x"] : [],
      );
    },
  );

  it("redeems the ticket in its open instead of naming the node", async () => {
    await openWith();
    await waitFor(() => expect(sentOfType("open")).toHaveLength(1));
    const [open] = sentOfType("open");
    expect(open).toMatchObject({ type: "open", ticket: TICKET });
    expect(open).not.toHaveProperty("cliDeviceId");
  });

  it("types the queued command once the shell shows output, without a newline, once", async () => {
    const view = await openWith("nvidia-smi -L");
    const cli = await openAsCli();
    await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
    // Nothing is typed before the shell printed anything.
    await settle();
    expect(socket.sendFrame).not.toHaveBeenCalled();
    await unicast(cli, text("$ "));
    await waitFor(() => expect(socket.sendFrame).toHaveBeenCalledTimes(1));
    await unicast(cli, text("more output"));
    await settle();
    expect(await browserFrames(cli)).toEqual([{ seq: 1, data: "nvidia-smi -L" }]);
  });

  it("waits for the shell's first output however long it takes, even when the tab is shown and measured", async () => {
    const view = await openWith("nvidia-smi -L");
    const cli = await openAsCli();
    await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
    const localId = view.result.current.tabs[0]?.localId ?? "";
    // Showing and measuring the tab resumes a command already waiting for quiet, nothing more.
    act(() => view.result.current.sendResize(localId, 100, 30));
    await act(async () => new Promise((resolve) => realSetTimeout(resolve, 600)));
    expect((await browserFrames(cli)).filter((frame) => "data" in frame)).toEqual([]);
    await unicast(cli, text("$ "));
    await waitFor(async () =>
      expect((await browserFrames(cli)).filter((frame) => "data" in frame)).toEqual([
        expect.objectContaining({ data: "nvidia-smi -L" }),
      ]),
    );
  });

  it("neither types nor retries a pending command once the page unmounts", async () => {
    const view = await openWith("nvidia-smi -L");
    const cli = await openAsCli();
    await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
    useFakeClock();
    await unicast(cli, text("$ "));
    await settle();
    // The command waits for quiet when the page goes away.
    view.unmount();
    socket.sendFrame.mockReturnValue(false);
    await advanceClock(1_000);
    await advanceClock(1_000);
    expect(socket.sendFrame).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("holds the queued command while Select text is on and types it after", async () => {
    const view = await openWith("nvidia-smi -L");
    const cli = await openAsCli();
    await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
    const localId = view.result.current.tabs[0]?.localId ?? "";
    act(() => view.result.current.setSelecting(localId));
    useFakeClock();
    await unicast(cli, text("$ "));
    await settle();
    await advanceClock(1_000);
    expect(socket.sendFrame).not.toHaveBeenCalled();
    act(() => view.result.current.setSelecting(null));
    await advanceClock(1_000);
    await vi.waitFor(() => expect(socket.sendFrame).toHaveBeenCalledTimes(1));
    expect(await browserFrames(cli)).toEqual([{ seq: 1, data: "nvidia-smi -L" }]);
  });

  it("keeps a follower's queued command until its tab is measured, then types it", async () => {
    const view = await openWith("nvidia-smi -L");
    const cli = await openAsCli();
    await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
    const localId = view.result.current.tabs[0]?.localId ?? "";
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 2, writer: "other" });
    useFakeClock();
    await unicast(cli, text("$ "));
    await settle();
    await advanceClock(1_000);
    // No measured box: taking over is impossible, and the command must not be lost.
    expect(socket.sendFrame).not.toHaveBeenCalled();
    act(() => view.result.current.sendResize(localId, 100, 30));
    await advanceClock(1_000);
    await vi.waitFor(() => expect(socket.sendFrame).toHaveBeenCalledTimes(2));
    expect(await browserFrames(cli)).toEqual([
      { seq: 1, resize: [100, 30] },
      { seq: 2, data: "nvidia-smi -L" },
    ]);
  });

  it("keeps a typed command whose frame was being sealed when the session detached", async () => {
    const view = await openWith("nvidia-smi -L");
    const cli = await openAsCli();
    await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
    const localId = view.result.current.tabs[0]?.localId ?? "";
    act(() => view.result.current.sendResize(localId, 100, 30));
    useFakeClock();
    await unicast(cli, text("$ "));
    await settle();
    // The quiet timer fires and the command is sealed; the relay detaches while it is.
    let entered = () => {};
    const sealStarted = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let release = () => {};
    sealing.hold = {
      text: "nvidia-smi -L",
      entered,
      release: new Promise<void>((resolve) => {
        release = resolve;
      }),
    };
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
      await sealStarted;
      handlers().onMessage({ type: "detached", terminalId: TERMINAL_ID, reason: "slow" });
      release();
    });
    await settle();
    expect((await browserFrames(cli)).filter((frame) => "data" in frame)).toEqual([]);
    // Still waiting for the next attach: it is typed there. (The reattach backoff runs on the
    // fake clock.)
    await advanceClock(2_000);
    vi.useRealTimers();
    await waitFor(() => expect(sentOfType("attach")).toHaveLength(1), { timeout: 3_000 });
    // Recorded frames before this point use the previous attach's keys.
    socket.sendFrame.mockClear();
    const next = await attachAsCli(VIEWER_ID, 0);
    await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
    await unicast(next, text("$ "));
    await waitFor(
      async () =>
        expect(
          (await browserFrames(next)).filter((frame) => "data" in frame).map((f) => f.data),
        ).toEqual(["nvidia-smi -L"]),
      { timeout: 3_000 },
    );
  });

  it("never types a command again when a tab with a sent command reattaches", async () => {
    const view = await openWith("echo a\necho b");
    const cli = await openAsCli();
    await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
    const setPaste = pasteMode(view, true);
    const localId = view.result.current.tabs[0]?.localId ?? "";
    useFakeClock();
    await liveOutput(cli, "$ ");
    await settle();
    await advanceClock(400);
    expect((await browserFrames(cli)).filter((f) => "data" in f)).toHaveLength(1);
    message({ type: "detached", terminalId: TERMINAL_ID, reason: "slow" });
    await advanceClock(2000);
    vi.useRealTimers();
    await waitFor(() => expect(sentOfType("attach")).toHaveLength(1), { timeout: 3000 });
    // Recorded frames before this point use the previous attach's keys.
    socket.sendFrame.mockClear();
    const next = await attachAsCli(VIEWER_ID, 0);
    await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
    act(() => view.result.current.sendResize(localId, 100, 30));
    useFakeClock();
    setPaste(false);
    await unicast(next, text("$ "));
    setPaste(true);
    await advanceClock(2500);
    expect((await browserFrames(next)).filter((f) => "data" in f)).toEqual([]);
    expect(view.result.current.tabs[0]?.typedCommandNote).toBeFalsy();
  });

  it("makes a listed tab active after a disconnect removed the active opening tab", async () => {
    const view = await openWith();
    await waitFor(() => expect(sentOfType("open")).toHaveLength(1));
    const opening = view.result.current.tabs[0]?.localId;
    expect(view.result.current.activeLocalId).toBe(opening);
    act(() => handlers().onDisconnect?.());
    expect(view.result.current.tabs).toEqual([]);
    expect(view.result.current.activeLocalId).toBeNull();
  });

  it("types only once the shell's output has been quiet for a moment", async () => {
    const view = await openWith("nvidia-smi -L");
    const cli = await openAsCli();
    await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
    useFakeClock();
    await unicast(cli, text("Welcome to desk-01\n"));
    await settle();
    await advanceClock(200);
    // More output restarts the quiet period.
    await unicast(cli, text("$ "));
    await settle();
    await advanceClock(200);
    expect(socket.sendFrame).not.toHaveBeenCalled();
    await advanceClock(150);
    await vi.waitFor(() => expect(socket.sendFrame).toHaveBeenCalledTimes(1));
    expect(await browserFrames(cli)).toEqual([{ seq: 1, data: "nvidia-smi -L" }]);
  });

  it.each([
    ["a trailing newline", "echo one\n"],
    ["an escape", "echo \x1b[201~"],
    ["text past ASCII", "echo 'héllo'"],
  ])("never types a command that holds %s", async (_label, command) => {
    const view = await openWith(command);
    const cli = await openAsCli();
    await waitFor(() => expect(view.result.current.tabs[0]?.status.phase).toBe("live"));
    useFakeClock();
    await unicast(cli, text("$ "));
    await settle();
    await advanceClock(1_000);
    expect(socket.sendFrame).not.toHaveBeenCalled();
  });

  it("rejects the tab when the relay refuses its ticket, and never sends it again", async () => {
    const view = await openWith();
    await waitFor(() => expect(sentOfType("open")).toHaveLength(1));
    message({
      type: "error",
      terminalId: null,
      requestId: sentOfType("open")[0]?.requestId,
      code: "ticket_invalid",
      message: "",
    });
    expect(view.result.current.tabs[0]).toMatchObject({
      status: expect.objectContaining({ phase: "rejected", reason: "ticket_invalid" }),
    });
    // A new socket restarts pending opens; this one has no ticket left to send.
    act(() => handlers().onOpen?.());
    await settle();
    expect(sentOfType("open")).toHaveLength(1);
  });
});

describe("useTerminalSessions operator-terminal tabs (runtimes.steps.attach)", () => {
  async function openStepTab() {
    currentCli = await fakeCli();
    const view = renderHook(() => useTerminalSessions({ pinStore: createMemoryCliPinStore() }));
    const listed = await listedCli(currentCli);
    message({ type: "terminals", clis: [listed], terminals: [] });
    await openAfterList(
      () =>
        view.result.current.openTicket({ cliDeviceId: CLI_ID, ticket: TICKET, stepId: "step-1" }),
      [listed],
    );
    await waitFor(() => expect(sentOfType("open")).toHaveLength(1));
    message({
      type: "opening",
      terminalId: TERMINAL_ID,
      viewerId: VIEWER_ID,
      requestId: sentOfType("open")[0]?.requestId,
    });
    const localId = view.result.current.tabs[0]?.localId ?? "";
    return { view, listed, localId };
  }

  it("keeps the tab through lists, which never name operator terminals", async () => {
    const { view, listed } = await openStepTab();
    expect(view.result.current.tabs[0]?.stepId).toBe("step-1");
    message({ type: "terminals", pushed: true, clis: [listed], terminals: [] });
    await act(async () => {
      const refreshed = view.result.current.refreshClis();
      handlers().onMessage({ type: "terminals", clis: [listed], terminals: [] });
      await refreshed;
    });
    expect(view.result.current.tabs).toHaveLength(1);
    expect(view.result.current.tabs[0]?.status.phase).toBe("opening");
  });

  it("asks for a fresh attach from the step after a reconnect, never re-attaching by id", async () => {
    const { view, listed } = await openStepTab();
    act(() => handlers().onDisconnect?.());
    act(() => handlers().onOpen?.());
    message({ type: "terminals", clis: [listed], terminals: [] });
    await settle();
    expect(view.result.current.tabs[0]).toMatchObject({
      status: expect.objectContaining({ phase: "rejected", reason: STEP_DETACHED }),
    });
    expect(sentOfType("attach")).toEqual([]);
  });

  it("detaches with X and never closes an operator terminal", async () => {
    const { view, localId } = await openStepTab();
    act(() => view.result.current.detachTab(localId));
    expect(sentOfType("close")).toEqual([]);
    expect(sentOfType("detach")).toEqual([{ type: "detach", terminalId: TERMINAL_ID }]);
    expect(view.result.current.tabs).toEqual([]);
  });
});

describe("useTerminalSessions frame budget", () => {
  /**
   * Advance the fake clock until no more frames go out. A step waiting for budget sets its timer
   * only after a real-time seal, so one large advance can leave later steps still waiting.
   */
  async function drainBudget(sentAt: readonly number[]) {
    for (let idle = 0; idle < 3; ) {
      const before = sentAt.length;
      await advanceClock(TERMINAL_BROWSER_BINARY_WINDOW_MS / 4);
      idle = sentAt.length === before ? idle + 1 : 0;
    }
  }

  it("keeps the sealed frames of input and replies within the relay's per-terminal budget", async () => {
    const { view, localId, cli } = await setup();
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 1, writer: "you" });
    useFakeClock();
    const sentAt: number[] = [];
    socket.sendFrame.mockImplementation(() => {
      sentAt.push(performance.now());
      return true;
    });
    // A key and an automatic reply every 50 ms: two frames per drain.
    const keys = 150;
    for (let index = 0; index < keys; index += 1) {
      act(() => {
        view.result.current.sendInput(localId, "x", "user");
        view.result.current.sendInput(localId, "\x1b[0n", "reply");
      });
      await advanceClock(50);
    }
    await drainBudget(sentAt);
    for (const start of sentAt) {
      const inWindow = sentAt.filter(
        (at) => at >= start && at < start + TERMINAL_BROWSER_BINARY_WINDOW_MS,
      );
      expect(inWindow.length).toBeLessThanOrEqual(TERMINAL_BROWSER_BINARY_BUDGET);
    }
    // Nothing was lost: the frames that waited went out later, in order.
    const typed = (await browserFrames(cli))
      .flatMap((frame) => ("data" in frame ? [frame.data] : []))
      .join("")
      .replaceAll("\x1b[0n", "");
    expect(typed).toBe("x".repeat(keys));
  }, 60_000);

  it("splits input that piled up into more frames than the budget across later steps", async () => {
    const { view, localId, cli } = await setup();
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 1, writer: "you" });
    useFakeClock();
    const sentAt: number[] = [];
    socket.sendFrame.mockImplementation(() => {
      sentAt.push(performance.now());
      return true;
    });
    // Alternating keys and replies made at once: one frame per run, far past the budget.
    const keys = 200;
    act(() => {
      for (let index = 0; index < keys; index += 1) {
        view.result.current.sendInput(localId, "x", "user");
        view.result.current.sendInput(localId, "\x1b[0n", "reply");
      }
    });
    await drainBudget(sentAt);
    for (const start of sentAt) {
      const inWindow = sentAt.filter(
        (at) => at >= start && at < start + TERMINAL_BROWSER_BINARY_WINDOW_MS,
      );
      expect(inWindow.length).toBeLessThanOrEqual(TERMINAL_BROWSER_BINARY_BUDGET);
    }
    const typed = (await browserFrames(cli))
      .flatMap((frame) => ("data" in frame ? [frame.data] : []))
      .join("")
      .replaceAll("\x1b[0n", "");
    expect(typed).toBe("x".repeat(keys));
  }, 60_000);
});

// Round 6 (reviewer B's B-GATEWAY): the real useXterm on the real session gateway and sealing. A
// mouse press is in progress when another viewer takes the writer; a touch elsewhere on the page
// makes compatibility mouse events. xterm's document listener of that press must not see them, or
// its release report would go out as `user` input and take the writer back. Round 7 (reviewer A's
// A-GATEWAY-TOUCH, reviewer B's B6-GATEWAY touchpress): the same for a press xterm took from a tap's
// own mousedown, whose release is still pending, or never reached the document.
describe("a touch elsewhere and a terminal's mouse press in progress", () => {
  it.each([
    ["B-GATEWAY", "a mouse press"],
    ["A-GATEWAY-TOUCH", "a tap's press, its release pending"],
    ["B6-GATEWAY touchpress", "a tap's press, its release stopped before the document"],
  ] as const)(
    "%s (%s): the writer stays the other viewer and no data frame is sent",
    async (_id, kind) => {
      const globals = globalThis as unknown as Record<string, unknown>;
      const saved = { ResizeObserver: globals.ResizeObserver, matchMedia: globals.matchMedia };
      globals.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
      globals.matchMedia = () => ({
        matches: false,
        addListener() {},
        removeListener() {},
        addEventListener() {},
        removeEventListener() {},
      });
      const context: Partial<CanvasRenderingContext2D> = {
        measureText: () => ({ width: 8 }) as TextMetrics,
        createLinearGradient: () => ({ addColorStop() {} }),
        fillRect() {},
        clearRect() {},
        getImageData: () => ({ data: new Uint8ClampedArray([0, 0, 0, 255]) }) as ImageData,
      };
      const canvas = vi
        .spyOn(HTMLCanvasElement.prototype, "getContext")
        .mockImplementation(() => context as CanvasRenderingContext2D);
      const fire = (target: EventTarget, type: string, byTouch: boolean) => {
        const event = new MouseEvent(type, {
          bubbles: true,
          cancelable: true,
          clientX: 40,
          clientY: 40,
          buttons: type === "mousedown" ? 1 : 0,
          detail: type === "click" ? 1 : 0,
        });
        Object.defineProperty(event, "sourceCapabilities", {
          value: { firesTouchEvents: byTouch },
        });
        target.dispatchEvent(event);
      };
      const touchAt = (target: EventTarget, type: string, fingers: number) => {
        const event = new Event(type, { bubbles: true, cancelable: true });
        const touches = Array.from({ length: fingers }, (_, identifier) => ({
          identifier,
          clientX: 40,
          clientY: 40,
        }));
        Object.defineProperty(event, "touches", { value: touches });
        // A lift's changed finger is the last one down (where they all are); others change them all.
        const lifted = { identifier: fingers, clientX: 40, clientY: 40 };
        Object.defineProperty(event, "changedTouches", {
          value: type === "touchend" || type === "touchcancel" ? [lifted] : touches,
        });
        target.dispatchEvent(event);
      };
      let term: Terminal | null = null;
      try {
        const session = await setupV2();
        message({ type: "viewers", terminalId: TERMINAL_ID, count: 2, writer: "you" });
        act(() => session.view.result.current.sendResize(session.localId, 100, 30));
        await settle();
        const open = Terminal.prototype.open;
        const spy = vi.spyOn(Terminal.prototype, "open").mockImplementation(function (
          this: Terminal,
          parent: HTMLElement,
        ) {
          term = this;
          open.call(this, parent);
        });
        const container = document.body.appendChild(document.createElement("div"));
        const xterm = renderHook(() =>
          useXterm({
            active: true,
            selecting: false,
            follow: { cols: 80, rows: 24 },
            shiftEnter: "off",
            onResize() {},
            onData: (data, origin) =>
              session.view.result.current.sendInput(session.localId, data, origin),
          }),
        );
        act(() => xterm.result.current.containerRef(container));
        spy.mockRestore();
        const opened: Terminal | null = term;
        if (!opened) throw new Error("no xterm");
        const terminal: Terminal = opened;
        const element = terminal.element;
        if (!element) throw new Error("xterm not open");
        await new Promise<void>((resolve) => terminal.write("\x1b[?1002h\x1b[?1006h", resolve));
        const core = (
          terminal as unknown as {
            _core: {
              _charSizeService: { width: number; height: number };
              _renderService: {
                dimensions: {
                  css: {
                    cell: { width: number; height: number };
                    canvas: { width: number; height: number };
                  };
                };
              };
            };
          }
        )._core;
        Object.assign(core._charSizeService, { width: 8, height: 16 });
        Object.assign(core._renderService.dimensions.css.cell, { width: 8, height: 16 });
        Object.assign(core._renderService.dimensions.css.canvas, { width: 640, height: 384 });
        if (kind === "a mouse press") {
          // A mouse press in the terminal; its release is pending on the document.
          element.dispatchEvent(
            new PointerEvent("pointerdown", { pointerType: "mouse", bubbles: true }),
          );
          act(() => fire(element, "mousedown", false));
        } else {
          // The pane's own tap; xterm takes its compatibility mousedown as a press.
          element.dispatchEvent(
            new PointerEvent("pointerdown", { pointerType: "touch", bubbles: true }),
          );
          touchAt(element, "touchstart", 1);
          element.dispatchEvent(
            new PointerEvent("pointerup", { pointerType: "touch", bubbles: true }),
          );
          touchAt(element, "touchend", 0);
          act(() => fire(element, "mousedown", true));
          if (kind !== "a tap's press, its release pending") {
            // Something on the page stops the tap's own mouseup before it reaches the document.
            const stop = (event: Event) => event.stopPropagation();
            element.addEventListener("mouseup", stop);
            act(() => fire(element, "mouseup", true));
            element.removeEventListener("mouseup", stop);
          }
        }
        await settle();
        message({ type: "viewers", terminalId: TERMINAL_ID, count: 2, writer: "other" });
        act(() => xterm.result.current.attached());
        socket.sendFrame.mockClear();
        // A finger elsewhere on the page.
        const outside = document.body.appendChild(document.createElement("div"));
        outside.dispatchEvent(
          new PointerEvent("pointerdown", { pointerType: "touch", bubbles: true }),
        );
        touchAt(outside, "touchstart", 1);
        outside.dispatchEvent(
          new PointerEvent("pointerup", { pointerType: "touch", bubbles: true }),
        );
        touchAt(outside, "touchend", 0);
        act(() => {
          for (const type of ["mousemove", "mousedown", "mouseup", "click"])
            fire(outside, type, true);
        });
        await settle();
        expect.soft(session.view.result.current.tabs[0]?.writer).toBe("other");
        expect
          .soft((await browserFrames(session.cli)).filter((frame) => "data" in frame))
          .toEqual([]);
        // The mouse's own release ends the press (xterm takes its listener off the document).
        act(() => fire(document.body, "mouseup", false));
        xterm.unmount();
      } finally {
        canvas.mockRestore();
        globals.ResizeObserver = saved.ResizeObserver;
        globals.matchMedia = saved.matchMedia;
      }
    },
  );

  // Round 8 (reviewer A's A7-RESIDUAL-B): the same with a press made while this viewer was the
  // writer, the pane then following. With sourceCapabilities (Chromium) the outside tap's events
  // are a touch's and are held back. Without them (Safari, Firefox) its plain mouseup cannot be told
  // from the mouse's own release: the accepted, documented gap (the release note, the header of
  // terminal-touch-mouse.ts). This RESIDUAL case asserts what happens there now, so that a change
  // to it shows up: the release goes out as this viewer's input and takes the writer back.
  it.each([
    ["A7-RESIDUAL-B with sourceCapabilities", true],
    ["RESIDUAL A7-RESIDUAL-B without sourceCapabilities", false],
  ] as const)("%s: an outside tap during a mouse press made as the writer", async (_id, caps) => {
    const globals = globalThis as unknown as Record<string, unknown>;
    const saved = { ResizeObserver: globals.ResizeObserver, matchMedia: globals.matchMedia };
    globals.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    globals.matchMedia = () => ({
      matches: false,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
    });
    const context: Partial<CanvasRenderingContext2D> = {
      measureText: () => ({ width: 8 }) as TextMetrics,
      createLinearGradient: () => ({ addColorStop() {} }),
      fillRect() {},
      clearRect() {},
      getImageData: () => ({ data: new Uint8ClampedArray([0, 0, 0, 255]) }) as ImageData,
    };
    const canvas = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockImplementation(() => context as CanvasRenderingContext2D);
    const fire = (target: EventTarget, type: string, byTouch: boolean) => {
      const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        clientX: 40,
        clientY: 40,
        buttons: type === "mousedown" ? 1 : 0,
        detail: type === "click" ? 1 : 0,
      });
      if (caps)
        Object.defineProperty(event, "sourceCapabilities", {
          value: { firesTouchEvents: byTouch },
        });
      target.dispatchEvent(event);
    };
    const touchAt = (target: EventTarget, type: string, fingers: number) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      const touches = Array.from({ length: fingers }, (_, identifier) => ({
        identifier,
        clientX: 40,
        clientY: 40,
      }));
      Object.defineProperty(event, "touches", { value: touches });
      // A lift's changed finger is the last one down (where they all are); others change them all.
      const lifted = { identifier: fingers, clientX: 40, clientY: 40 };
      Object.defineProperty(event, "changedTouches", {
        value: type === "touchend" || type === "touchcancel" ? [lifted] : touches,
      });
      target.dispatchEvent(event);
    };
    let term: Terminal | null = null;
    try {
      const session = await setupV2();
      message({ type: "viewers", terminalId: TERMINAL_ID, count: 2, writer: "you" });
      act(() => session.view.result.current.sendResize(session.localId, 100, 30));
      await settle();
      const open = Terminal.prototype.open;
      const spy = vi.spyOn(Terminal.prototype, "open").mockImplementation(function (
        this: Terminal,
        parent: HTMLElement,
      ) {
        term = this;
        open.call(this, parent);
      });
      const container = document.body.appendChild(document.createElement("div"));
      const xterm = renderHook(
        (follow: { cols: number; rows: number } | null) =>
          useXterm({
            active: true,
            selecting: false,
            follow,
            shiftEnter: "off",
            onResize() {},
            onData: (data, origin) =>
              session.view.result.current.sendInput(session.localId, data, origin),
          }),
        { initialProps: null as { cols: number; rows: number } | null },
      );
      act(() => xterm.result.current.containerRef(container));
      spy.mockRestore();
      const opened: Terminal | null = term;
      if (!opened) throw new Error("no xterm");
      const terminal: Terminal = opened;
      const element = terminal.element;
      if (!element) throw new Error("xterm not open");
      await new Promise<void>((resolve) => terminal.write("\x1b[?1002h\x1b[?1006h", resolve));
      const core = (
        terminal as unknown as {
          _core: {
            _charSizeService: { width: number; height: number };
            _renderService: {
              dimensions: {
                css: {
                  cell: { width: number; height: number };
                  canvas: { width: number; height: number };
                };
              };
            };
          };
        }
      )._core;
      Object.assign(core._charSizeService, { width: 8, height: 16 });
      Object.assign(core._renderService.dimensions.css.cell, { width: 8, height: 16 });
      Object.assign(core._renderService.dimensions.css.canvas, { width: 640, height: 384 });
      // A mouse press in the terminal while this viewer is the writer; its release is pending.
      element.dispatchEvent(
        new PointerEvent("pointerdown", { pointerType: "mouse", bubbles: true }),
      );
      act(() => fire(element, "mousedown", false));
      await settle();
      // Another viewer takes the writer; the pane follows.
      message({ type: "viewers", terminalId: TERMINAL_ID, count: 2, writer: "other" });
      xterm.rerender({ cols: 80, rows: 24 });
      socket.sendFrame.mockClear();
      // A finger taps outside every pane, within the input window the press opened.
      const outside = document.body.appendChild(document.createElement("div"));
      outside.dispatchEvent(
        new PointerEvent("pointerdown", { pointerType: "touch", bubbles: true }),
      );
      touchAt(outside, "touchstart", 1);
      outside.dispatchEvent(new PointerEvent("pointerup", { pointerType: "touch", bubbles: true }));
      touchAt(outside, "touchend", 0);
      act(() => {
        for (const type of ["mousemove", "mousedown", "mouseup", "click"])
          fire(outside, type, true);
      });
      await settle();
      const sent = (await browserFrames(session.cli)).filter((frame) => "data" in frame);
      if (caps) {
        expect(session.view.result.current.tabs[0]?.writer).toBe("other");
        expect(sent).toEqual([]);
        // The mouse's own release ends the press (xterm takes its listener off the document).
        act(() => fire(document.body, "mouseup", false));
      } else {
        // The documented gap: the tap's mouseup is taken as the mouse's release.
        expect(session.view.result.current.tabs[0]?.writer).toBe("you");
        expect(sent.map((frame) => frame.data)).toEqual(["\x1b[<0;6;3m"]);
      }
      xterm.unmount();
    } finally {
      canvas.mockRestore();
      globals.ResizeObserver = saved.ResizeObserver;
      globals.matchMedia = saved.matchMedia;
    }
  });
});

// Round 9 (owner decision): a touch scroll's input is the person's own input, as a tap's or a
// key's is: a follower's swipe in a mouse app takes over and is sent. The desktop wheel stays
// writer-only. The real useXterm and wheel provenance on the real session gateway and sealing.
describe("touch scrolling and the writer, through the real gateway", () => {
  /** The number of SGR wheel-down reports `data` is made of, or -1 if it holds anything else. */
  const wheelDowns = (data: string) => {
    const [head, ...reports] = data.split("\x1b[<65;");
    return head === "" && reports.every((report) => /^\d+;\d+M$/.test(report))
      ? reports.length
      : -1;
  };
  async function mounted(writer: "you" | "other") {
    const globals = globalThis as unknown as Record<string, unknown>;
    const saved = { ResizeObserver: globals.ResizeObserver, matchMedia: globals.matchMedia };
    globals.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    globals.matchMedia = () => ({
      matches: false,
      addListener() {},
      removeListener() {},
      addEventListener() {},
      removeEventListener() {},
    });
    const context: Partial<CanvasRenderingContext2D> = {
      measureText: () => ({ width: 8 }) as TextMetrics,
      createLinearGradient: () => ({ addColorStop() {} }),
      fillRect() {},
      clearRect() {},
      getImageData: () => ({ data: new Uint8ClampedArray([0, 0, 0, 255]) }) as ImageData,
    };
    const canvas = vi
      .spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockImplementation(() => context as CanvasRenderingContext2D);
    const restore = () => {
      canvas.mockRestore();
      globals.ResizeObserver = saved.ResizeObserver;
      globals.matchMedia = saved.matchMedia;
    };
    const session = await setupV2();
    message({ type: "viewers", terminalId: TERMINAL_ID, count: 2, writer: "you" });
    act(() => session.view.result.current.sendResize(session.localId, 100, 30));
    await settle();
    let term: Terminal | null = null;
    const open = Terminal.prototype.open;
    const spy = vi.spyOn(Terminal.prototype, "open").mockImplementation(function (
      this: Terminal,
      parent: HTMLElement,
    ) {
      term = this;
      open.call(this, parent);
    });
    const container = document.body.appendChild(document.createElement("div"));
    // Not following a size: touch scrolling is the pane's (a follower whose PTY size is not
    // known yet, or a takeover that comes while a swipe is under way).
    const xterm = renderHook(() =>
      useXterm({
        active: true,
        selecting: false,
        follow: null,
        shiftEnter: "off",
        onResize() {},
        onData: (data, origin) =>
          session.view.result.current.sendInput(session.localId, data, origin),
      }),
    );
    act(() => xterm.result.current.containerRef(container));
    spy.mockRestore();
    const opened: Terminal | null = term;
    if (!opened) throw new Error("no xterm");
    const terminal: Terminal = opened;
    const element = terminal.element;
    if (!element) throw new Error("xterm not open");
    await new Promise<void>((resolve) => terminal.write("\x1b[?1000h\x1b[?1006h", resolve));
    const core = (
      terminal as unknown as {
        _core: {
          _charSizeService: { width: number; height: number };
          _renderService: {
            dimensions: {
              css: {
                cell: { width: number; height: number };
                canvas: { width: number; height: number };
              };
            };
          };
        };
      }
    )._core;
    Object.assign(core._charSizeService, { width: 8, height: 16 });
    Object.assign(core._renderService.dimensions.css.cell, { width: 8, height: 16 });
    Object.assign(core._renderService.dimensions.css.canvas, { width: 640, height: 384 });
    if (writer === "other")
      message({ type: "viewers", terminalId: TERMINAL_ID, count: 2, writer: "other" });
    await settle();
    socket.sendFrame.mockClear();
    let lastY = 0;
    const touchAt = (type: string, y: number | null) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      const touches = y === null ? [] : [{ identifier: 0, clientX: 40, clientY: y }];
      Object.defineProperty(event, "touches", { value: touches });
      // A lift's changed finger is where it was last.
      Object.defineProperty(event, "changedTouches", {
        value: y === null ? [{ identifier: 0, clientX: 40, clientY: lastY }] : touches,
      });
      if (y !== null) lastY = y;
      element.dispatchEvent(event);
    };
    /** A one-finger swipe up by `lines` rows (16 px each): toward newer output, wheel down. */
    const swipe = (lines: number) =>
      act(() => {
        touchAt("touchstart", 300);
        for (let step = 1; step <= lines; step += 1) touchAt("touchmove", 300 - step * 16 - 1);
        touchAt("touchend", null);
      });
    const sentData = async () =>
      (await browserFrames(session.cli)).filter((frame) => "data" in frame);
    return { session, element, xterm, swipe, sentData, restore };
  }

  it("a follower's swipe in a mouse app takes over, and its wheel reports are sent", async () => {
    const m = await mounted("other");
    try {
      m.swipe(4);
      await vi.waitFor(() => expect(m.session.view.result.current.tabs[0]?.writer).toBe("you"));
      await settle();
      const frames = await browserFrames(m.session.cli);
      // Takeover: the resize first, then the scroll's input.
      expect(frames.findIndex((frame) => "resize" in frame)).toBeLessThan(
        frames.findIndex((frame) => "data" in frame),
      );
      const data = (await m.sentData()).map((frame) => frame.data).join("");
      expect(wheelDowns(data)).toBeGreaterThanOrEqual(3);
      m.xterm.unmount();
    } finally {
      m.restore();
    }
  });

  it("the writer's swipe is sent, and so is its desktop wheel", async () => {
    const m = await mounted("you");
    try {
      m.swipe(4);
      await settle();
      const data = (await m.sentData()).map((frame) => frame.data).join("");
      expect(wheelDowns(data)).toBeGreaterThanOrEqual(3);
      expect(m.session.view.result.current.tabs[0]?.writer).toBe("you");
      // The control for the follower's case below: the same desktop wheel makes a report.
      const before = (await m.sentData()).length;
      act(() => {
        m.element.dispatchEvent(
          new WheelEvent("wheel", {
            deltaY: 1,
            deltaMode: WheelEvent.DOM_DELTA_LINE,
            clientX: 40,
            clientY: 40,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      await vi.waitFor(async () => expect((await m.sentData()).length).toBeGreaterThan(before));
      m.xterm.unmount();
    } finally {
      m.restore();
    }
  });

  it("a follower's desktop wheel is still dropped: no takeover, nothing sent", async () => {
    const m = await mounted("other");
    try {
      act(() => {
        m.element.dispatchEvent(
          new WheelEvent("wheel", {
            deltaY: 1,
            deltaMode: WheelEvent.DOM_DELTA_LINE,
            clientX: 40,
            clientY: 40,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      await settle();
      await new Promise((resolve) => setTimeout(resolve, 100));
      await settle();
      expect(m.session.view.result.current.tabs[0]?.writer).toBe("other");
      expect(await m.sentData()).toEqual([]);
      m.xterm.unmount();
    } finally {
      m.restore();
    }
  });
});
