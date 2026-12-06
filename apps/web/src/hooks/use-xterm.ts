import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { type RefCallback, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { useLatestRef } from "@/hooks/use-latest-ref";
import {
  CopyOutGate,
  clipboardTypesIncludeImage,
  createReplayAwareWriter,
  type Osc52Copy,
  wireTerminalCopyOut,
} from "@/lib/terminal-copy-out";
import { type FitEvent, INITIAL_FIT_STATE, isFitHeld, reduceFit } from "@/lib/terminal-fit-state";
import { clipboardPrefersText } from "@/lib/terminal-image-clipboard";
import type { TerminalImageAttachment } from "@/lib/terminal-images";
import { stripPasteMarkers } from "@/lib/terminal-key-encoding";
import { TERMINAL_FONT_DEFAULT } from "@/lib/terminal-key-gestures";
import { newlineSequence } from "@/lib/terminal-keys";
import type { TerminalShiftEnterMode } from "@/lib/terminal-settings";
import { TERMINAL_FONT_FAMILY, TERMINAL_THEME } from "@/lib/terminal-theme";
import {
  isTouchScrollWheel,
  type TouchScrollWiring,
  wireTouchScroll,
} from "@/lib/terminal-touch-scroll";
import {
  boundTerminalSize,
  sameSize,
  type TerminalInputOrigin,
  type TerminalSize,
  TerminalUserInputGate,
  terminalDataOrigin,
} from "@/lib/terminal-writer";

type XtermHandlers = {
  /** Paste mode may have changed after queued output was parsed. */
  onPasteModeChange?: () => void;
  /**
   * Input for the PTY: text (UTF-8), or raw bytes for xterm's binary mouse reports. `origin`
   * tells the session hook's send-time gateway what it is (a reply or the desktop wheel's input
   * never claims the writer; a touch scroll's is `user`, as a key's is). An empty `user`
   * notification marks composition start before xterm has any committed bytes to send.
   */
  onData: (data: string | Uint8Array, origin: Exclude<TerminalInputOrigin, "typed">) => void;
  onImage?: (file: File) => Promise<TerminalImageAttachment>;
  onImagePaste?: (attachment: TerminalImageAttachment, data: string) => Promise<boolean>;
  onImageError?: (error: unknown) => void;
  /** This pane's own fitted size changed. A follower reports it without resizing xterm. */
  onResize: (size: TerminalSize) => void;
  /** The box has no measurable size (hidden or zero-size): a size from before must not be sent. */
  onSizeUnavailable?: () => void;
  /** A program asked to copy text (OSC 52) while copy-out was allowed. */
  onCopy?: (copy: Osc52Copy) => void;
  /**
   * The session input goes to now (any value compared by identity), or null when none. An image
   * paste only pastes into the session it started in: a reattach meanwhile cancels it.
   */
  currentSession?: () => unknown;
  /**
   * Typed keyboard data (not a paste, a wheel or a reply) on its way out: returns what to send
   * instead (the key row's latched Ctrl/Alt applied), or the data itself.
   */
  transformInput?: (data: string, applicationCursor: boolean) => string;
  /** A text size change was applied and the terminal refitted to it. */
  onFontApplied?: (geometry: TerminalGeometry) => void;
};

export type TerminalGeometry = { fontSize: number; cols: number; rows: number };

/**
 * What on-screen controls (the Utilities key row, the Paste and Photo dialogs) do to this
 * terminal. Each call must come from the person's own event handler: it counts as their input,
 * so a viewer who is not the writer takes over, exactly as a key typed on the keyboard does.
 */
export type TerminalControls = {
  /** Send key bytes as typed input (latched modifiers are the caller's). */
  sendKeys: (data: string) => void;
  /** Paste text as the person's paste: bracketed when the program asked for it. */
  paste: (text: string) => void;
  /** Upload images and type their paths, as a pasted image is. */
  pasteImages: (files: File[]) => void;
  /** Arrows send `ESC O x` (DECCKM) instead of `ESC [ x`. */
  applicationCursor: () => boolean;
  /** The program asked for bracketed paste. */
  bracketedPaste: () => boolean;
  /** The terminal has keyboard focus (on a phone: its keyboard is up). */
  focused: () => boolean;
  focus: () => void;
  blur: () => void;
  /** The element that holds the terminal's keyboard focus (to hand focus back to it). */
  focusTarget: () => HTMLElement | null;
  /** The terminal's size now, in cells. */
  size: () => { cols: number; rows: number } | null;
};

type ControlsImpl = Pick<TerminalControls, "sendKeys" | "paste" | "pasteImages">;

type XtermOptions = XtermHandlers & {
  /** Render at this PTY size (someone else is typing), or null to fit the box. */
  follow: TerminalSize | null;
  /** What Shift+Enter and Ctrl+Enter send. */
  shiftEnter: TerminalShiftEnterMode;
  /** Select text mode: input is paused, including image pastes that finish uploading meanwhile. */
  selecting: boolean;
  /**
   * The text size in px (default 13). A change refits: the writer resizes the PTY, a follower
   * only rescales.
   */
  fontSize?: number;
  /**
   * The pane is the visible tab. A hidden pane never fits or reports a size, and it drops any
   * gesture authorization it had.
   */
  active: boolean;
};

/** Option+click selects text on a Mac even in a mouse-reporting app (no report is sent). */
const MAC_PLATFORM = /Mac|iPhone|iPad|iPod/;

/** A key that only modifies others: pressing it alone is not input. */
const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "AltGraph", "CapsLock"]);

export function useXterm(options: XtermOptions): {
  containerRef: RefCallback<HTMLDivElement>;
  /**
   * The element xterm is open in, or null before the pane mounts. Effects
   * declared after this hook see a live xterm whenever this is non-null, and a
   * new value means a new xterm instance.
   */
  host: HTMLDivElement | null;
  /** Write output. `replay` marks scrollback replay, whose OSC 52 copies are never honored. */
  write: (data: Uint8Array, replay?: boolean) => void;
  reset: () => void;
  /**
   * The session ended: drop gesture authorization and keep copy-out closed for anything it still
   * sends. The screen stays until the next attach resets it.
   */
  retire: () => void;
  /** A newer attach's output arrived: copy-out may open again after a fresh gesture. */
  attached: () => void;
  focus: () => void;
  /**
   * Apply a PTY size change in output order, while following: after the data
   * written before it is parsed, and before the data written after it.
   */
  followResize: (size: TerminalSize) => void;
  /** The scrollback and screen as plain text, for Select text mode. */
  snapshot: () => string;
  /** Whether xterm still has queued writes not yet parsed (bracketed paste mode may change). */
  hasPendingWrites: () => boolean;
  /** On-screen controls for this terminal (a stable object). */
  controls: TerminalControls;
} {
  const handlersRef = useLatestRef<XtermHandlers>(options);
  const followRef = useLatestRef(options.follow);
  const shiftEnterRef = useLatestRef(options.shiftEnter);
  const selectingRef = useLatestRef(options.selecting);
  const activeRef = useLatestRef(options.active);
  const fontSize = options.fontSize ?? TERMINAL_FONT_DEFAULT;
  const fontSizeRef = useLatestRef(fontSize);
  /** The current xterm's input paths for on-screen controls, owned by the xterm effect. */
  const controlsImplRef = useRef<ControlsImpl | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const pendingWritesRef = useRef(0);
  const writerRef = useRef<ReturnType<typeof createReplayAwareWriter> | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  /** The current xterm's touch scrolling, owned by the xterm effect. */
  const touchScrollRef = useRef<TouchScrollWiring | null>(null);
  const [gate] = useState(() => new CopyOutGate());
  const [inputGate] = useState(() => new TerminalUserInputGate());
  const ownSizeRef = useRef<TerminalSize | null>(null);
  /** The size the box last measured (whatever xterm shows while queued output catches up). */
  const measuredRef = useRef<TerminalSize | null>(null);
  /**
   * No size reported since this xterm opened, or the box was reported unmeasurable: the next
   * measured size is reported even if xterm already has it (a writer fitted at xterm's default
   * size would otherwise never tell the session hook it is measurable, and could not take over
   * again later).
   */
  const sizeUnavailableRef = useRef(true);
  /** Set while this hook resizes xterm itself, so onResize does not echo it. */
  const suppressResizeRef = useRef(false);
  /**
   * What holds xterm's size back: PTY sizes still in xterm's output queue, a takeover's fit
   * waiting for its barrier, a layout due once the queue drains (see terminal-fit-state.ts).
   */
  const fitStateRef = useRef(INITIAL_FIT_STATE);
  const [container, setContainer] = useState<HTMLDivElement | null>(null);

  /** Apply `event` to the fit state; returns whether to lay out now. */
  const dispatchFit = useCallback((event: FitEvent): boolean => {
    const transition = reduceFit(fitStateRef.current, event);
    fitStateRef.current = transition.state;
    return transition.layout;
  }, []);

  const resizeQuietly = useCallback((size: TerminalSize) => {
    const term = termRef.current;
    if (!term || (term.cols === size.cols && term.rows === size.rows)) return;
    suppressResizeRef.current = true;
    try {
      term.resize(size.cols, size.rows);
    } finally {
      suppressResizeRef.current = false;
    }
  }, []);

  /**
   * Fit own box, or record own size and show the PTY size while following. Returns whether the
   * box could be measured: only then is a size reported.
   */
  const layout = useCallback((): boolean => {
    const fit = fitRef.current;
    if (!fit) return false;
    const follow = followRef.current;
    // A hidden tab, or a workspace hidden on other pages, has no real box: measuring it would
    // resize the PTY for everyone, and FitAddon would turn a zero-size box into 2x1. It still
    // shows a follower's output at the PTY size, so text written while hidden wraps correctly.
    const element = termRef.current?.element;
    const box = element?.parentElement;
    const measurable =
      activeRef.current &&
      !!element &&
      !!box &&
      !element.closest("[hidden]") &&
      box.clientWidth > 0 &&
      box.clientHeight > 0;
    if (!measurable) {
      sizeUnavailableRef.current = true;
      handlersRef.current.onSizeUnavailable?.();
      if (follow && fitStateRef.current.queuedSizes === 0) resizeQuietly(follow);
      return false;
    }
    const proposed = fit.proposeDimensions();
    // Never below the floor (a smaller box clips the terminal instead), and never above what the
    // CLI accepts (tiny text in a big box leaves the rest of the box empty).
    const own = proposed ? boundTerminalSize({ cols: proposed.cols, rows: proposed.rows }) : null;
    if (own) measuredRef.current = own;
    const wasUnavailable = sizeUnavailableRef.current && own !== null;
    if (wasUnavailable) sizeUnavailableRef.current = false;
    if (!follow) {
      const term = termRef.current;
      // Output queued at an earlier size is still being parsed: report the fitted size (the PTY
      // may follow it now) but leave xterm's size to the queued events and the deferred fit.
      if (isFitHeld(fitStateRef.current)) {
        // A takeover's fit lays out once its barrier passes; otherwise the last queued size does.
        dispatchFit({ type: "layoutHeld" });
        if (own && (wasUnavailable || !sameSize(own, ownSizeRef.current))) {
          ownSizeRef.current = own;
          handlersRef.current.onResize(own);
        }
        return own !== null;
      }
      if (term && own && (term.cols !== own.cols || term.rows !== own.rows))
        term.resize(own.cols, own.rows);
      else if (term && own && wasUnavailable) handlersRef.current.onResize(own);
      return own !== null;
    }
    if (own && (wasUnavailable || !sameSize(own, ownSizeRef.current))) {
      ownSizeRef.current = own;
      handlersRef.current.onResize(own);
    }
    if (fitStateRef.current.queuedSizes === 0) resizeQuietly(follow);
    return own !== null;
  }, [activeRef, dispatchFit, followRef, handlersRef, resizeQuietly]);

  useEffect(() => {
    if (!container) return;
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: TERMINAL_FONT_FAMILY,
      fontSize: fontSizeRef.current,
      lineHeight: 1.2,
      // Option+drag selects text on a Mac even while tmux or an app has the mouse.
      macOptionClickForcesSelection: true,
      scrollback: 5000,
      theme: TERMINAL_THEME,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(container);
    termRef.current = term;
    fitRef.current = fit;
    dispatchFit({ type: "opened" });
    sizeUnavailableRef.current = true;
    // A new xterm starts with no authorization: gestures made in the old one do not carry over.
    gate.clearReplay();
    gate.disarm();
    inputGate.disarm();
    pendingWritesRef.current = 0;
    // Count every write the replay-aware writer hands to xterm, including reset
    // barriers and split replay tails. A pending write can turn paste mode off.
    const writer = createReplayAwareWriter(
      {
        write: (data, callback) => {
          pendingWritesRef.current += 1;
          term.write(data, () => {
            if (termRef.current !== term) return;
            pendingWritesRef.current -= 1;
            callback?.();
            handlersRef.current.onPasteModeChange?.();
          });
        },
        reset: () => term.reset(),
      },
      gate,
    );
    writerRef.current = writer;
    type ImagePaste = {
      attachment: TerminalImageAttachment;
      sent: Promise<boolean> | null;
    };
    let imagePaste: ImagePaste | null = null;
    /**
     * Set while a modified F3 keydown is being handled: xterm emits the key's data synchronously
     * in that dispatch, and its `ESC [ 1 ; m R` is then the key, not a cursor report.
     */
    let modifiedF3 = false;
    let modifiedF3Timer: ReturnType<typeof setTimeout> | null = null;
    // A one-finger vertical swipe scrolls like the wheel (a mouse app gets wheel reports); what it
    // sends is the person's input, as a key's is, and takes the writer from someone else. Following
    // (the pane shows the writer's size), touch is left to the browser: the follow box pans on both
    // axes and sends nothing. Select text and a hidden tab take no touch either.
    const touchScroll = wireTouchScroll(term, container, {
      enabled: () => activeRef.current && !selectingRef.current && followRef.current === null,
      onTap: () => gate.armFromUserGesture(),
    });
    touchScrollRef.current = touchScroll;
    /**
     * The wheel event xterm's own wheel listener is handling. xterm calls the custom wheel handler
     * first thing in both of its wheel paths (a mouse app's wheel report, the alternate screen's
     * arrow key) and emits that input synchronously before the listener returns. Data is the
     * wheel's only while a listener of that very event is running: the window's current event
     * (`window.event`, set around every listener call and restored after, nested dispatches
     * included) is it. A key, paste, input or focus event dispatched from inside the wheel's
     * dispatch is the current event while its own listeners run, so its data keeps its own origin.
     * A microtask ends the wheel's turn as soon as xterm's listener returns from a real wheel, so
     * a later listener or a promise continuation never counts. Nothing outside this hook holds the
     * terminal, so nothing else can make xterm emit while the wheel's listeners run. Covers the
     * desktop wheel and the touch scroll's wheel events alike; which of the two it is decides the
     * origin in `forward`.
     */
    const view = container.ownerDocument.defaultView;
    let wheelEvent: WheelEvent | null = null;
    term.attachCustomWheelEventHandler((event) => {
      wheelEvent = event;
      queueMicrotask(() => {
        if (wheelEvent === event) wheelEvent = null;
      });
      return true;
    });
    /** A desktop wheel's, not a touch scroll's (`isTouchScrollWheel`). */
    const handlingDesktopWheel = () =>
      wheelEvent !== null && view?.event === wheelEvent && !isTouchScrollWheel(wheelEvent);
    /**
     * Everything xterm emits goes out through here with its origin. A follower sends only real
     * input (never a reply, and only right after a real gesture); the session hook's gateway
     * applies the rest at send time.
     */
    const forward = (data: string | Uint8Array, text: string) => {
      // xterm answering a touch's release with the release of an earlier touch press whose own
      // release never reached it: not this touch's input, and nothing to send.
      if (touchScroll.foreignRelease(view?.event)) return;
      const dataOrigin =
        pasting || view?.event?.type === "paste" ? "user" : terminalDataOrigin(text, modifiedF3);
      if (dataOrigin === "user") modifiedF3 = false;
      // The desktop wheel's input only scrolls: the gateway sends it only from the writer. A touch
      // scroll's is the person's own input, as a tap or a key is: it stays `user` and takes the
      // writer. (Known limit, older than the `wheel` origin: a desktop wheel's input sealed before
      // another viewer's takeover can reach the CLI after it, and the CLI makes this viewer the
      // writer again. Only the CLI can refuse it; see TerminalInputOrigin.)
      const origin = dataOrigin === "user" && handlingDesktopWheel() ? "wheel" : dataOrigin;
      if (followRef.current !== null) {
        if (origin !== "user" || !inputGate.armed(performance.now())) return;
      }
      if (imagePaste && typeof data === "string")
        imagePaste.sent =
          handlersRef.current.onImagePaste?.(imagePaste.attachment, data) ?? Promise.resolve(false);
      else handlersRef.current.onData(typedKeyData(data, origin), origin);
    };
    /**
     * Data from a key typed on the keyboard (a phone's sends text, often without a usable keydown)
     * gets the key row's latched modifiers. A paste, a wheel or touch scroll's input, and replies
     * never do.
     */
    const typedKeyData = (
      data: string | Uint8Array,
      origin: Exclude<TerminalInputOrigin, "typed">,
    ): string | Uint8Array => {
      const transform = handlersRef.current.transformInput;
      if (!transform || typeof data !== "string" || origin !== "user" || pasting) return data;
      if (view?.event?.type === "paste") return data;
      if (wheelEvent !== null && view?.event === wheelEvent) return data;
      return transform(data, term.modes.applicationCursorKeysMode);
    };
    const disposeCopyOut = wireTerminalCopyOut(
      term,
      gate,
      (data) => forward(data, data),
      (copy) => handlersRef.current.onCopy?.(copy),
    );
    // Mouse reports in the X10/normal encodings (no SGR) arrive as a binary string: one byte per
    // character, sent as those bytes rather than UTF-8.
    const binarySub = term.onBinary((data) => {
      forward(
        Uint8Array.from(data, (char) => char.charCodeAt(0) & 0xff),
        data,
      );
    });
    // Shift+Enter / Ctrl+Enter: send the newline sequence instead of xterm's CR. Handled on
    // keydown (preventDefault also stops the keypress) and swallowed on keypress and keyup.
    term.attachCustomKeyEventHandler((event) => {
      const sequence = newlineSequence(shiftEnterRef.current, event);
      if (sequence === null) return true;
      if (event.type === "keydown") {
        event.preventDefault();
        term.input(sequence, true);
      }
      return false;
    });
    const resizeSub = term.onResize((size) => {
      if (suppressResizeRef.current || size.cols < 1 || size.rows < 1) return;
      ownSizeRef.current = { cols: size.cols, rows: size.rows };
      handlersRef.current.onResize(size);
    });
    const armInput = () => inputGate.arm(performance.now());
    const startComposition = () => {
      armInput();
      if (activeRef.current && !selectingRef.current) handlersRef.current.onData("", "user");
    };
    // A modifier pressed alone sends nothing, so it must not let other data through.
    const armKey = (event: KeyboardEvent) => {
      if (MODIFIER_KEYS.has(event.key)) return;
      armInput();
      if (
        event.key === "F3" &&
        (event.shiftKey || event.ctrlKey || event.altKey || event.metaKey)
      ) {
        modifiedF3 = true;
        // Only for this keydown's own data.
        if (modifiedF3Timer) clearTimeout(modifiedF3Timer);
        modifiedF3Timer = setTimeout(() => {
          modifiedF3Timer = null;
          modifiedF3 = false;
        }, 0);
      }
    };
    // Text from an input event alone (some mobile keyboards and dictation send no keydown or
    // composition) is still typing.
    const armTextInput = () => {
      armInput();
      gate.armFromUserGesture();
    };
    // A click claims the writer only in a mouse-reporting app. The desktop wheel never does (a
    // touch scroll does, through its own input, which is `user`), and neither does a Mac
    // Option+click, which selects text instead of sending a report.
    const armClick = (event: MouseEvent) => {
      if (term.modes.mouseTrackingMode === "none") return;
      if (event.altKey && MAC_PLATFORM.test(navigator.platform)) return;
      armInput();
    };
    // Any press in the pane opens the copy window: tmux and agents copy on mouse release. A
    // finger counts only as a tap, decided in its touchend once every finger on the page is known:
    // a swipe is a scroll, not a press; a touch with a second finger anywhere is no tap; and a
    // touch that outlived its interaction (a reset, a retire, a new attach, the pane hidden or
    // following) is no tap of this one. A touch's pointer events open nothing. The mouse events a
    // touch makes (focus, a click report, `armClick`'s writer claim, xterm's release report from the
    // document) act only after its tap here: a finger that went down on a pane since replaced (a
    // remount, a closed tab) lifts with no touchend, and its click lands on this terminal. The
    // document's owner of those events (terminal-touch-mouse.ts) decides before any listener here.
    // The one exception, a long press's context menu while its finger is still down, only focuses:
    // no user input (no keystroke or mouse-button report), no writer claim, no copy window. A
    // program that enabled focus reports (DECSET 1004) still gets xterm's `ESC [ I`, as a reply.
    const armCopy = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      gate.armFromUserGesture();
    };
    let disposed = false;
    let uploading = false;
    /** Set while this hook pastes text itself: a paste is never a key for a latched modifier. */
    let pasting = false;
    const pasteText = (text: string) => {
      pasting = true;
      try {
        term.paste(text);
      } finally {
        pasting = false;
      }
    };
    const pasteImages = async (files: File[], fallbackText = "") => {
      if (uploading) {
        handlersRef.current.onImageError?.(new Error("busy"));
        return;
      }
      uploading = true;
      let pastedImages = 0;
      // The session this paste belongs to. A reattach meanwhile is another session: nothing from
      // this paste (its path or the clipboard-text fallback) goes into it.
      const session = handlersRef.current.currentSession?.() ?? null;
      const sameSession = () => (handlersRef.current.currentSession?.() ?? null) === session;
      try {
        for (const file of files) {
          const upload = handlersRef.current.onImage;
          if (!upload) throw new Error("unavailable");
          // react-doctor-disable-next-line react-doctor/async-await-in-loop -- images paste one after another, in the order given: each path is typed only after the previous one was sent, and the first failure stops the rest
          const attachment = await upload(file);
          const paste: ImagePaste = { attachment, sent: null };
          let forwarded = false;
          try {
            if (disposed || termRef.current !== term) return;
            // Select text started while this uploaded: `inert` pauses only new input, so drop
            // the paste here rather than type a path behind the frozen copy.
            if (selectingRef.current) throw new Error("selecting");
            if (!sameSession()) throw new Error("failed");
            // The person moved to another tab while this uploaded: a hidden pane types nothing.
            if (!activeRef.current) throw new Error("hidden");
            // The transfer can outlive the user-input gate. Arm it again so a
            // follower's deliberate path paste can claim the writer normally.
            armInput();
            imagePaste = paste;
            term.paste(attachment.text);
            // xterm emits onData synchronously. Clear the context before
            // awaiting encryption, so subsequent keystrokes stay ordinary input.
            imagePaste = null;
            forwarded = (await paste.sent) ?? false;
            if (!forwarded) throw new Error("unavailable");
          } finally {
            imagePaste = null;
            if (!forwarded) attachment.cancel();
          }
          pastedImages += 1;
        }
      } catch (error) {
        if (disposed || termRef.current !== term) return;
        if (
          pastedImages === 0 &&
          fallbackText.length > 0 &&
          !selectingRef.current &&
          sameSession() &&
          activeRef.current &&
          error instanceof Error &&
          (error.message === "update" || error.message === "unavailable")
        ) {
          armInput();
          pasteText(fallbackText);
        } else handlersRef.current.onImageError?.(error);
      } finally {
        uploading = false;
      }
    };
    const onPaste = (event: ClipboardEvent) => {
      gate.armFromUserGesture();
      armInput();
      const types = event.clipboardData ? Array.from(event.clipboardData.types) : [];
      const text = event.clipboardData?.getData("text/plain") ?? "";
      // Browsers commonly report an image clipboard as just "Files".
      const files = Array.from(event.clipboardData?.items ?? [])
        .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
        .flatMap((item) => {
          const file = item.getAsFile();
          return file ? [file] : [];
        });
      if (files.length === 0 && !clipboardTypesIncludeImage(types)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      // Office-style apps include a rendered image alongside copied cells or
      // slides. Preserve the user's text when this is a rich-text clipboard.
      if (clipboardPrefersText(types, text, event.clipboardData?.getData("text/html") ?? "")) {
        term.paste(text);
        return;
      }
      if (files.length > 0) {
        void pasteImages(files, text);
        return;
      }
      if (text.length > 0) term.paste(text);
      else handlersRef.current.onImageError?.(new Error("unsupported"));
    };
    const onDragOver = (event: DragEvent) => {
      if (!Array.from(event.dataTransfer?.types ?? []).includes("Files")) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    };
    const onDrop = (event: DragEvent) => {
      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      if (files.some((file) => !file.type.startsWith("image/"))) {
        handlersRef.current.onImageError?.(new Error("unsupported"));
        return;
      }
      term.focus();
      void pasteImages(files);
    };
    const controlsImpl: ControlsImpl = {
      sendKeys: (data) => {
        if (disposed || !activeRef.current || selectingRef.current || data.length === 0) return;
        // The person's own key, from its event handler: real input, as a keydown is.
        armTextInput();
        handlersRef.current.onData(data, "user");
      },
      paste: (text) => {
        if (disposed || !activeRef.current || selectingRef.current) return;
        const clean = stripPasteMarkers(text);
        if (clean.length === 0) return;
        armTextInput();
        pasteText(clean);
      },
      pasteImages: (files) => {
        if (disposed || files.length === 0) return;
        // Input is paused during Select text (and a hidden pane takes none): no upload starts.
        if (selectingRef.current) {
          handlersRef.current.onImageError?.(new Error("selecting"));
          return;
        }
        if (!activeRef.current) {
          handlersRef.current.onImageError?.(new Error("hidden"));
          return;
        }
        void pasteImages(files);
      },
    };
    controlsImplRef.current = controlsImpl;
    container.addEventListener("keydown", armKey, true);
    container.addEventListener("compositionstart", startComposition, true);
    container.addEventListener("compositionupdate", armInput, true);
    container.addEventListener("compositionend", armInput, true);
    container.addEventListener("beforeinput", armTextInput, true);
    container.addEventListener("input", armTextInput, true);
    container.addEventListener("mousedown", armClick, true);
    container.addEventListener("pointerdown", armCopy, true);
    container.addEventListener("pointerup", armCopy, true);
    term.textarea?.addEventListener("paste", onPaste, true);
    container.addEventListener("dragover", onDragOver);
    container.addEventListener("drop", onDrop);
    const observer = new ResizeObserver(() => {
      layout();
    });
    observer.observe(container);
    layout();
    return () => {
      disposed = true;
      if (controlsImplRef.current === controlsImpl) controlsImplRef.current = null;
      observer.disconnect();
      touchScroll.dispose();
      if (touchScrollRef.current === touchScroll) touchScrollRef.current = null;
      container.removeEventListener("keydown", armKey, true);
      container.removeEventListener("compositionstart", startComposition, true);
      container.removeEventListener("compositionupdate", armInput, true);
      container.removeEventListener("compositionend", armInput, true);
      container.removeEventListener("beforeinput", armTextInput, true);
      container.removeEventListener("input", armTextInput, true);
      container.removeEventListener("mousedown", armClick, true);
      container.removeEventListener("pointerdown", armCopy, true);
      container.removeEventListener("pointerup", armCopy, true);
      term.textarea?.removeEventListener("paste", onPaste, true);
      container.removeEventListener("dragover", onDragOver);
      container.removeEventListener("drop", onDrop);
      if (modifiedF3Timer) clearTimeout(modifiedF3Timer);
      disposeCopyOut();
      binarySub.dispose();
      writer.dispose();
      if (writerRef.current === writer) writerRef.current = null;
      resizeSub.dispose();
      term.dispose();
      if (termRef.current === term) termRef.current = null;
      if (fitRef.current === fit) fitRef.current = null;
    };
  }, [
    activeRef,
    container,
    dispatchFit,
    followRef,
    fontSizeRef,
    gate,
    handlersRef,
    inputGate,
    layout,
    selectingRef,
    shiftEnterRef,
  ]);

  // Touch stops being the pane's (hidden, Select text, following): the touch or coasting scroll in
  // progress ends with it (a touch still down is no tap and scrolls no more), so it cannot pick up
  // again if touch is the pane's again before its next frame. Run with the refs `enabled()` reads (also updated in layout effects).
  const touchEnabled = options.active && !options.selecting && options.follow === null;
  useLayoutEffect(() => {
    if (!touchEnabled) touchScrollRef.current?.cancel();
  }, [touchEnabled]);

  // Becoming the visible tab lays out again (its box may have changed while hidden); hiding drops
  // any gesture authorization, so nothing typed or clicked before counts later.
  const { active } = options;
  useEffect(() => {
    if (!container) return;
    if (active) {
      // The writer reports its size again: a resize skipped while hidden must still reach the
      // PTY (the session hook sends it only if it differs from the last one sent). Only a
      // measured box has a size to report, and it is the measured one: xterm may still show an
      // earlier size while queued output catches up.
      if (layout() && !followRef.current) {
        // Read after layout(): it measured the box as it is now.
        const measured = measuredRef.current;
        if (measured) handlersRef.current.onResize(measured);
      }
    } else {
      gate.disarm();
      inputGate.disarm();
      // Hidden, it has no box: the session hook takes no size from it, and when it is shown
      // again it reports its size (even an unchanged one), which resumes input waiting for it.
      sizeUnavailableRef.current = true;
      handlersRef.current.onSizeUnavailable?.();
    }
  }, [active, container, followRef, gate, handlersRef, inputGate, layout]);

  const followCols = options.follow?.cols ?? null;
  const followRows = options.follow?.rows ?? null;
  // Entering or leaving follow mode, or a new PTY size: lay out again. Leaving follow mode
  // (taking over) fits the box only once the output already queued is parsed: that output was
  // written at the PTY size it follows, and fitting first would draw it at the new size.
  useEffect(() => {
    if (!container || (followCols === null) !== (followRows === null)) return;
    const term = termRef.current;
    if (followCols === null && term) {
      dispatchFit({ type: "takeover" });
      const fit = fitStateRef.current.lastFit;
      term.write("", () => {
        if (termRef.current !== term) return;
        // PTY sizes queued before the barrier still apply first; the last one runs the fit.
        if (dispatchFit({ type: "barrierPassed", fit })) layout();
      });
      return;
    }
    // Following again: a writer fit still waiting no longer applies.
    if (dispatchFit({ type: "followed" })) layout();
  }, [container, dispatchFit, followCols, followRows, layout]);

  // A new text size: xterm measures the new cell on the next frame, then the pane refits. The
  // writer's new cols x rows reach the PTY through onResize; a follower keeps the PTY size and
  // only rescales.
  useEffect(() => {
    const term = termRef.current;
    if (!container || !term || term.options.fontSize === fontSize) return;
    term.options.fontSize = fontSize;
    const frame = requestAnimationFrame(() => {
      if (termRef.current !== term) return;
      layout();
      handlersRef.current.onFontApplied?.({ fontSize, cols: term.cols, rows: term.rows });
    });
    return () => cancelAnimationFrame(frame);
  }, [container, fontSize, handlersRef, layout]);

  const [controls] = useState<TerminalControls>(() => ({
    sendKeys: (data) => controlsImplRef.current?.sendKeys(data),
    paste: (text) => controlsImplRef.current?.paste(text),
    pasteImages: (files) => controlsImplRef.current?.pasteImages(files),
    applicationCursor: () => termRef.current?.modes.applicationCursorKeysMode ?? false,
    bracketedPaste: () =>
      pendingWritesRef.current === 0 &&
      termRef.current?.options.ignoreBracketedPasteMode !== true &&
      (termRef.current?.modes.bracketedPasteMode ?? false),
    focused: () => {
      const textarea = termRef.current?.textarea;
      return !!textarea && textarea.ownerDocument.activeElement === textarea;
    },
    focus: () => termRef.current?.focus(),
    blur: () => termRef.current?.blur(),
    focusTarget: () => termRef.current?.textarea ?? null,
    size: () => {
      const term = termRef.current;
      return term ? { cols: term.cols, rows: term.rows } : null;
    },
  }));

  const write = useCallback((data: Uint8Array, replay = false) => {
    writerRef.current?.write(data, replay);
  }, []);
  const reset = useCallback(() => {
    // A reset comes before a scrollback replay (a new attach): no gesture from before it counts,
    // and the screen resets in output order (see createReplayAwareWriter).
    gate.disarm();
    inputGate.disarm();
    // A touch belongs to the attach it began on: one still down is void (no tap, no scroll).
    touchScrollRef.current?.cancel();
    writerRef.current?.reset();
  }, [gate, inputGate]);
  const retire = useCallback(() => {
    gate.disarm();
    inputGate.disarm();
    touchScrollRef.current?.cancel();
    writerRef.current?.retire();
  }, [gate, inputGate]);
  const attached = useCallback(() => {
    touchScrollRef.current?.cancel();
    gate.attached();
  }, [gate]);
  const focus = useCallback(() => {
    termRef.current?.focus();
  }, []);
  const followResize = useCallback(
    (size: TerminalSize) => {
      const term = termRef.current;
      if (!term) return;
      // xterm parses writes asynchronously. Resize once everything written so
      // far is parsed, and before anything written after this is. A size that arrived while
      // following still applies after a takeover: the output around it was written at it.
      const followedWhenQueued = followRef.current !== null;
      dispatchFit({ type: "sizeQueued" });
      term.write("", () => {
        if (termRef.current !== term) return;
        // The last queued size runs a takeover fit whose barrier already passed, or a writer's
        // layout these sizes held back (a takeover's fit still waiting for its barrier runs then).
        const due = dispatchFit({ type: "sizeApplied", following: followRef.current !== null });
        if (followedWhenQueued || followRef.current) resizeQuietly(size);
        if (due) layout();
      });
    },
    [dispatchFit, followRef, layout, resizeQuietly],
  );

  const snapshot = useCallback(() => {
    const buffer = termRef.current?.buffer.active;
    if (!buffer) return "";
    const lines: string[] = [];
    for (let index = 0; index < buffer.length; index += 1) {
      const line = buffer.getLine(index);
      if (!line) continue;
      // A wrapped row continues the previous line: join it back into one.
      const text = line.translateToString(true);
      if (line.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
      else lines.push(text);
    }
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return lines.join("\n");
  }, []);

  const hasPendingWrites = useCallback(() => !termRef.current || pendingWritesRef.current > 0, []);

  return {
    containerRef: setContainer,
    host: container,
    write,
    reset,
    retire,
    attached,
    focus,
    followResize,
    snapshot,
    hasPendingWrites,
    controls,
  };
}
