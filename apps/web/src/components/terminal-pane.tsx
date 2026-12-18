import { Button } from "@ws-model-proxy/ui/components/button";
import { toast } from "@ws-model-proxy/ui/lib/toast";
import { cn } from "@ws-model-proxy/ui/lib/utils";
import { useCallback, useState } from "react";
import { useTranslation } from "react-i18next";
import { CodeSnippet } from "@/components/code-snippet";
import { WideContent } from "@/components/wide-content";
import { useTerminalCopy } from "@/hooks/use-terminal-copy";
import { useTerminalPane } from "@/hooks/use-terminal-pane";
import type { TerminalOutputEvent, TypedCommandNote } from "@/hooks/use-terminal-sessions";
import type { TerminalControls, TerminalGeometry } from "@/hooks/use-xterm";
import type { TerminalImageAttachment } from "@/lib/terminal-images";
import { TERMINAL_FONT_DEFAULT } from "@/lib/terminal-key-gestures";
import { TERMINAL_FONT_FAMILY } from "@/lib/terminal-theme";
import type { TerminalInputOrigin, TerminalSize } from "@/lib/terminal-writer";
import { useUiPreferences } from "@/stores/ui-preferences";

type TerminalPaneProps = {
  typedCommandNote?: TypedCommandNote | null;
  /** Dismiss on the note: the tab's command shows no note again. */
  dismissTypedCommandNote?: (localId: string) => void;
  registerPasteMode?: (
    localId: string,
    read: (() => boolean) | null,
    isPending?: (() => boolean) | null,
  ) => void;
  pasteModeChanged?: (localId: string) => void;
  localId: string;
  active: boolean;
  /**
   * The id of this pane's tab, for its tabpanel's label; null on a phone, whose header has a
   * picker instead of tabs (the pane is then a region named `label`).
   */
  tabId: string | null;
  label: string;
  panelId: string;
  follow: TerminalSize | null;
  /** Select text mode is on for this pane. */
  selecting: boolean;
  onDoneSelecting: () => void;
  sendInput: (localId: string, data: string | Uint8Array, origin?: TerminalInputOrigin) => void;
  uploadImage: (
    localId: string,
    file: File,
    progress: (percent: number) => void,
  ) => Promise<TerminalImageAttachment>;
  pasteImage: (localId: string, id: string, data: string) => Promise<boolean>;
  sendResize: (localId: string, cols: number, rows: number) => void;
  sizeUnavailable: (localId: string) => void;
  /** See useTerminalPane `focusRequest`. */
  focusRequest: number;
  currentSession: (localId: string) => unknown;
  /** See useTerminalPane `registerControls`. */
  registerControls?: (localId: string, controls: TerminalControls | null) => void;
  onFontApplied?: (localId: string, geometry: TerminalGeometry) => void;
  subscribeOutput: (
    localId: string,
    listener: (event: TerminalOutputEvent) => void,
    reset?: () => void,
    retire?: () => void,
  ) => () => void;
};

export function TerminalPane(props: TerminalPaneProps) {
  const { t } = useTranslation("terminals");
  const [uploadPercent, setUploadPercent] = useState<number | null>(null);
  const shiftEnter = useUiPreferences((prefs) => prefs.terminalShiftEnter);
  const fontSize = useUiPreferences((prefs) => prefs.terminalFontSize) ?? TERMINAL_FONT_DEFAULT;
  const setFontSize = useUiPreferences((prefs) => prefs.setTerminalFontSize);
  const copy = useTerminalCopy();
  const { containerRef, selectionText, focusTerminal, fontBadge } = useTerminalPane({
    ...props,
    shiftEnter,
    fontSize,
    setFontSize,
    onCopy: copy.onCopy,
    // A copy prompted before a new attach belongs to the old one.
    onReset: copy.clear,
    onImage: async (file) => {
      setUploadPercent(0);
      try {
        return await props.uploadImage(props.localId, file, setUploadPercent);
      } finally {
        setUploadPercent(null);
      }
    },
    onImageError: (error) => {
      const reason = error instanceof Error ? error.message : "other";
      switch (reason) {
        case "update":
          toast.error(t("imagePaste.update"));
          break;
        case "too_large":
          toast.error(t("imagePaste.tooLarge"));
          break;
        case "unsupported":
          toast.error(t("imagePaste.unsupported"));
          break;
        case "busy":
          toast.error(t("imagePaste.busy"));
          break;
        case "selecting":
          toast.error(t("imagePaste.selecting"));
          break;
        case "hidden":
          toast.error(t("imagePaste.hidden"));
          break;
        case "limit":
          toast.error(t("imagePaste.limit"));
          break;
        case "node_limit":
          toast.error(t("imagePaste.nodeLimit"));
          break;
        case "overloaded":
          toast.error(t("imagePaste.overloaded"));
          break;
        case "timeout":
          toast.error(t("imagePaste.timeout"));
          break;
        default:
          toast.error(t("imagePaste.failed"));
      }
    },
  });
  return (
    <div
      id={props.panelId}
      {...(props.tabId
        ? { role: "tabpanel", "aria-labelledby": props.tabId }
        : { role: "region", "aria-label": props.label })}
      className={cn(
        // Padding sits here, not on the xterm box: FitAddon measures that box's
        // border-box height, so padding there would overflow by a row.
        "absolute inset-0 min-w-0 bg-(--term-bg) py-2 ps-3 pe-1",
        props.active ? "visible" : "invisible",
      )}
      aria-hidden={props.active ? undefined : true}
    >
      <div
        ref={containerRef}
        // Select text: the live terminal takes no focus, keys, or mouse until it ends.
        inert={selectionText !== null}
        // The pane sits inside the page scroller, so it chains vertical scroll into it like any
        // other nested box: restoring the layout puts the sections below on the same page.
        className={cn(
          // theme-exempt: the terminal is dark in both site themes (lib/terminal-theme.ts)
          "h-full min-h-0 w-full min-w-0 [&_.xterm-viewport]:[scrollbar-color:#3a414b_transparent]",
          // Following: the PTY-sized terminal sits top-left in a two-axis
          // scroll box, and the area it does not cover is shaded. This box cannot be split into
          // a vertical scroller around WideContent: xterm opens directly in it and FitAddon
          // measures it as the pane's size, so it must stay the pane-sized box itself.
          // Sideways scroll stays contained; vertical scroll reaches the page.
          // A two-finger pinch sets the text size (useTerminalPane), so the browser never
          // pinch-zooms the page here.
          props.follow
            ? "touch-pan-x touch-pan-y overflow-x-auto overflow-y-auto overscroll-x-contain bg-(--term-shade) [&>.xterm]:w-fit"
            : // Writing: a one-finger swipe scrolls the terminal like the wheel (useXterm), so
              // the browser keeps no touch gesture. Following, the box pans natively.
              "touch-none overflow-x-hidden overflow-y-hidden [&_*]:touch-none",
        )}
      />
      {props.typedCommandNote ? (
        <CommandNote
          note={props.typedCommandNote}
          hidden={selectionText !== null}
          onDismiss={() => {
            props.dismissTypedCommandNote?.(props.localId);
            focusTerminal();
          }}
          onRemoved={focusTerminal}
        />
      ) : null}
      {selectionText !== null ? (
        <SelectTextOverlay
          text={selectionText}
          fontSize={fontSize}
          onDone={props.onDoneSelecting}
        />
      ) : null}
      {copy.pending && selectionText === null ? (
        // Closing the bar removes the focused button: focus goes back to the terminal.
        <CopyBar
          onCopy={() => {
            copy.copyPending();
            focusTerminal();
          }}
          onDismiss={() => {
            copy.clear();
            focusTerminal();
          }}
        />
      ) : null}
      {fontBadge !== null && selectionText === null ? (
        <div
          role="status"
          className="pointer-events-none absolute top-2 left-1/2 z-20 -translate-x-1/2 rounded-md border border-(--term-border) bg-(--term-chrome) px-2 py-1 font-mono text-(--term-fg) text-xs"
        >
          {t("utilities.sizeBadge", {
            size: fontBadge.fontSize,
            cols: fontBadge.cols,
            rows: fontBadge.rows,
          })}
        </div>
      ) : null}
      {uploadPercent !== null ? (
        <div
          role="status"
          className="pointer-events-none absolute bottom-3 start-3 rounded-md bg-background px-3 py-2 text-sm text-foreground shadow-sm"
        >
          {t("imagePaste.uploading", { percent: uploadPercent })}
        </div>
      ) : null}
    </div>
  );
}

/**
 * A program's copy waiting for a click. It sits over the bottom of the pane rather than taking
 * layout space, so showing it never refits the terminal (which would resize the PTY).
 */
function CopyBar({ onCopy, onDismiss }: { onCopy: () => void; onDismiss: () => void }) {
  const { t } = useTranslation("terminals");
  return (
    <section
      aria-label={t("copyOut.promptTitle")}
      className="absolute inset-x-0 bottom-0 flex min-w-0 flex-wrap items-center justify-between gap-2 border-(--term-border) border-t bg-(--term-chrome) px-3 py-1.5 text-(--term-fg) text-sm"
    >
      <div className="min-w-0" role="status">
        <p>{t("copyOut.promptTitle")}</p>
        <p className="text-(--term-muted) text-xs">{t("copyOut.promptBody")}</p>
      </div>
      <div className="flex shrink-0 gap-2">
        <Button type="button" size="touch" variant="ghost" onClick={onDismiss}>
          {t("copyOut.dismiss")}
        </Button>
        <Button type="button" size="touch" variant="secondary" onClick={onCopy}>
          {t("copyOut.promptAction")}
        </Button>
      </div>
    </section>
  );
}

/** Select text: a frozen plain-text copy of the terminal that selects and copies natively. */
function SelectTextOverlay({
  text,
  fontSize,
  onDone,
}: {
  text: string;
  fontSize: number;
  onDone: () => void;
}) {
  const { t } = useTranslation("terminals");
  // Open at the bottom, where the newest output is, once per opening: a stable callback, so a
  // re-render never scrolls the person away from history they are selecting.
  const scrollToNewest = useCallback((node: HTMLDivElement | null) => {
    if (node) node.scrollTop = node.scrollHeight;
  }, []);
  return (
    <div className="absolute inset-0 flex min-h-0 min-w-0 flex-col bg-(--term-bg)">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-(--term-border) border-b bg-(--term-chrome) px-3 py-1.5 text-(--term-fg) text-sm">
        <div className="min-w-0" role="status">
          <p>{t("selectText.paused")}</p>
          <p className="text-(--term-muted) text-xs">{t("selectText.tmuxNote")}</p>
        </div>
        <Button type="button" size="touch" variant="secondary" onClick={onDone}>
          {t("selectText.done")}
        </Button>
      </div>
      {/* Lines keep their terminal width: the box scrolls vertically, and wide lines scroll
          sideways in WideContent. */}
      <div
        ref={scrollToNewest}
        // A scrollable region must be reachable by keyboard to scroll it.
        tabIndex={0}
        role="region"
        aria-label={t("selectText.label")}
        className="min-h-0 min-w-0 flex-1 overflow-x-hidden overflow-y-auto"
      >
        {/* Its own tab stop: the sideways scroller is a separate box from the vertical one. */}
        <WideContent tabIndex={0} role="region" aria-label={t("selectText.wideLabel")}>
          <pre
            style={{ fontFamily: TERMINAL_FONT_FAMILY, fontSize }}
            className="w-fit select-text whitespace-pre py-2 ps-3 pe-1 text-(--term-fg) leading-[1.2]"
          >
            {text}
          </pre>
        </WideContent>
      </div>
    </div>
  );
}

/** Stays with the tab after Run removed the item from the waiting list. */
function CommandNote({
  note,
  hidden,
  onDismiss,
  onRemoved,
}: {
  note: TypedCommandNote;
  hidden: boolean;
  onDismiss: () => void;
  /** The note went away with focus inside it (typed automatically, dismissed): focus the terminal. */
  onRemoved: () => void;
}) {
  const { t } = useTranslation("terminals");
  const restoreFocus = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node) return;
      return () => {
        // Automatic typing also removes this note, including its focused copy/review controls.
        if (node.contains(document.activeElement)) onRemoved();
      };
    },
    [onRemoved],
  );
  return (
    <div
      ref={restoreFocus}
      hidden={hidden}
      className="absolute inset-x-3 top-2 z-20 flex max-h-[calc(100%-1rem)] min-w-0 flex-col gap-2 overflow-x-hidden overflow-y-auto rounded-md border bg-popover p-3 text-popover-foreground"
    >
      <p role="status" className="text-sm">
        {t(`typedCommandReason.${note.reason}`)}
      </p>
      <CodeSnippet
        code={note.command}
        copyLabel={t("copyCommand")}
        reviewLabel={t("commandLabel")}
      />
      <Button type="button" size="touch" variant="ghost" className="self-end" onClick={onDismiss}>
        {t("dismiss")}
      </Button>
    </div>
  );
}
