import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import type { AppRouterClient } from "@ws-model-proxy/api/routers/index";
import { Button } from "@ws-model-proxy/ui/components/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@ws-model-proxy/ui/components/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@ws-model-proxy/ui/components/dialog";
import { Skeleton } from "@ws-model-proxy/ui/components/skeleton";
import { toast } from "@ws-model-proxy/ui/lib/toast";
import { cn } from "@ws-model-proxy/ui/lib/utils";
import { Maximize2, Minimize2, TextSelect, X } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { CodeSnippet } from "@/components/code-snippet";
import { InlineRetry } from "@/components/inline-retry";
import { LiveUpdatesNotice } from "@/components/live-updates-notice";
import { refusalMessage } from "@/components/nodes/refusal";
import { PageHeading } from "@/components/page-stub";
import { OperatorStepItem } from "@/components/runtimes/operator-step-item";
import { EndSessionDialog, PhoneTerminalHeader } from "@/components/terminal-header";
import { TerminalKeyRow } from "@/components/terminal-key-row";
import { TerminalNodeRow } from "@/components/terminal-node-row";
import { TerminalPane } from "@/components/terminal-pane";
import { TerminalSettingsMenu } from "@/components/terminal-settings-menu";
import { TerminalUtilities } from "@/components/terminal-utilities";
import { TimeAgo } from "@/components/time-ago";
import { WideContent } from "@/components/wide-content";
import { useAbortOnUnmount } from "@/hooks/use-abort-on-unmount";
import { useHideAppChrome } from "@/hooks/use-hide-app-chrome";
import { useMediaQuery } from "@/hooks/use-media-query";
import { type ReorderDrag, usePointerReorder } from "@/hooks/use-pointer-reorder";
import { useTerminalLayout } from "@/hooks/use-terminal-layout";
import { useTerminalModifiersLifetime } from "@/hooks/use-terminal-modifiers-lifetime";
import {
  type OpenTicketInput,
  type TerminalTab,
  useTerminalSessions,
} from "@/hooks/use-terminal-sessions";
import type { TerminalControls } from "@/hooks/use-xterm";
import { nodeLiveInterval } from "@/lib/node-live-updates";
import { refusalText } from "@/lib/refusal-text";
import { applySavedOrder, moveItem } from "@/lib/saved-order";
import type { CliTrust } from "@/lib/terminal-cli-identity";
import {
  TERMINAL_PHONE_HEADER_QUERY,
  terminalNoticeKey,
  terminalNoticeNeeded,
} from "@/lib/terminal-header";
import { typableCommand } from "@/lib/terminal-protocol";
import { tabApprovalCode, tabEnded, tabRejection } from "@/lib/terminal-tab-status";
import { TERMINAL_CHROME_VARS } from "@/lib/terminal-theme";
import { followSize, writerStatusKey } from "@/lib/terminal-writer";
import { useNodeLive } from "@/stores/node-live";
import { useUiPreferences } from "@/stores/ui-preferences";
import { orpc } from "@/utils/orpc";

export const Route = createFileRoute("/$lang/_auth/_app/terminals")({
  staticData: { pendingShape: "detail" },
  component: TerminalsPage,
});

/** The size a terminal opens at before the browser pane fits it. */
const INITIAL_SIZE = { cols: 120, rows: 32 };

/** Recently closed queued commands listed under the waiting ones. */
const RECENTLY_CLOSED_SHOWN = 10;

const APPROVAL_COMMAND_PREFIX = "wsmp terminal approve";

/** Refusal reasons with their own copy; anything else shows the generic line. */
const KNOWN_REJECTIONS: ReadonlySet<string> = new Set([
  "identity_changed",
  "identity_invalid",
  "identity_mismatch",
  "offline",
  "not_found",
  "not_granted",
  "unsupported",
  "cli_too_old",
  "limit",
  "invalid",
  "ticket_invalid",
  "bad_handshake",
  "bad_cwd",
  "step_detached",
  "browser_identity_unavailable",
  "approval_required",
]);

/**
 * How often the node list refreshes while the node live updates are down, so a node going
 * offline or coming back shows without a reload. While they are live, their events refresh it.
 */
const NODES_REFRESH_MS = 5_000;

type Sessions = ReturnType<typeof useTerminalSessions>;
type OpenTerminal = (input: OpenTicketInput) => void;

function TerminalsPage() {
  const { t } = useTranslation(["terminals"]);
  const sessions = useTerminalSessions();
  const liveStatus = useNodeLive((state) => state.status);
  const nodes = useQuery({
    ...orpc.nodes.list.queryOptions(),
    refetchInterval: nodeLiveInterval(liveStatus, NODES_REFRESH_MS),
  });
  const slugOf = (nodeId: string) => nodes.data?.nodes.find((node) => node.id === nodeId)?.slug;
  const terminalsOff = (nodeId: string) =>
    nodes.data?.nodes.find((node) => node.id === nodeId)?.browserTerminalsOff === true;
  // A ticket is used up by its open: take one only once the socket and identity are ready, so
  // the open goes out at once (and a queued command is never decided for nothing).
  const ready = sessions.status === "open" && sessions.identityStatus !== "loading";
  const hasTabs = sessions.tabs.length > 0;
  // Maximize applies only while there is a terminal to show.
  const maximized = useUiPreferences((prefs) => prefs.terminalMaximized) && hasTabs;
  // Maximized, the terminal takes the whole viewport: the app's header, navigation and sidebar
  // step aside (the tabs and toolbar stay, so tabs switch and maximize turns off from here).
  useHideAppChrome(maximized);
  // One tree for both layouts: the workspace keeps its element position, so toggling maximize
  // never remounts the xterms (a new xterm starts empty; output already shown is not replayed).
  // The first section is the visible page height the app frame provides (--app-page-height):
  // flex gives the terminal whatever the heading and card chrome leave, however tall they wrap.
  // Restored, the sections below follow it and the page scrolls; maximized, it is the page.
  // With no terminal open there is no workspace: the heading alone, and the sections below
  // follow it directly.
  return (
    <div className="flex min-w-0 flex-col gap-6">
      {/* No minimum height: when the keyboard leaves little room the terminal shrinks with it
          (the 20x5 terminal floor still applies) instead of reaching below the visible area.
          The section is a size container: when it is short (a phone with the keyboard open, a
          landscape phone), the heading and the card's description give their space to the
          terminal. Tabs, status and controls always stay. */}
      <div
        className={cn(
          "flex min-w-0 flex-col gap-6",
          hasTabs && "h-(--app-page-height) [container-type:size]",
        )}
      >
        {maximized ? null : (
          <div className={cn(hasTabs && SHORT_SECTION_HIDDEN)}>
            <PageHeading page="terminals" />
          </div>
        )}
        {hasTabs ? (
          <TerminalWorkspace sessions={sessions} slugOf={slugOf} maximized={maximized} />
        ) : sessions.status !== "open" ? (
          <p className="text-sm text-muted-foreground" role="status">
            {t(`terminals:socket.${sessions.status}`)}
          </p>
        ) : null}
      </div>
      {maximized ? null : (
        <>
          <WaitingSteps sessions={sessions} ready={ready} slugOf={slugOf} />
          <QueuedCommands
            ready={ready}
            openTerminal={sessions.openTicket}
            slugOf={slugOf}
            terminalsOff={terminalsOff}
          />
          <TerminalNodes ready={ready} openTerminal={sessions.openTicket} />
        </>
      )}
    </div>
  );
}

/** Hidden when the terminal section is short (see the section's container). */
const SHORT_SECTION_HIDDEN = "[@container(max-height:32rem)]:hidden";

const tabIdOf = (localId: string) => `terminal-tab-${localId}`;
const nodeHandleIdOf = (nodeId: string) => `terminal-node-move-${nodeId}`;

/** Where a drag would drop, beside the item at `index` (none on the dragged one itself). */
function dropMarkOf(drag: ReorderDrag | null, index: number): "before" | "after" | null {
  if (!drag || drag.to !== index || drag.from === index) return null;
  return drag.to < drag.from ? "before" : "after";
}

/** Focus an element after React has moved it (a moved element can lose focus). */
function refocus(id: string) {
  requestAnimationFrame(() => document.getElementById(id)?.focus());
}
const panelIdOf = (localId: string) => `terminal-panel-${localId}`;

function TerminalWorkspace({
  sessions,
  slugOf,
  maximized,
}: {
  sessions: Sessions;
  slugOf: (nodeId: string) => string | undefined;
  maximized: boolean;
}) {
  const { t } = useTranslation(["terminals", "dashboard"]);
  const { activeLocalId } = sessions;
  const layout = useTerminalLayout();
  // The person's saved order (terminal ids); new tabs and tabs still opening follow it.
  const tabs = applySavedOrder(sessions.tabs, (tab) => tab.terminalId, layout.tabOrder);
  const active = tabs.find((tab) => tab.localId === activeLocalId) ?? null;
  const [announcement, setAnnouncement] = useState("");
  const tabName = (tab: TerminalTab) => slugOf(tab.cliDeviceId) ?? t("terminals:unknownNode");
  // A tab still opening has no terminal id, so it has no place in the saved order to move to.
  const canMove = (tab: TerminalTab) => layout.ready && tab.terminalId !== null && tabs.length > 1;
  const moveTab = (from: number, to: number) => {
    const moved = tabs[from];
    if (!moved || !canMove(moved) || to < 0 || to >= tabs.length || to === from) return;
    const saved = layout.saveTabOrder(moveItem(tabs, from, to).map((tab) => tab.terminalId));
    if (!saved) return;
    // Announce where the tab now shows: tabs still opening stay after the saved ones.
    const position = applySavedOrder(sessions.tabs, (tab) => tab.terminalId, saved).indexOf(moved);
    setAnnouncement(
      t("terminals:order.moved", {
        name: tabName(moved),
        position: position + 1,
        count: tabs.length,
      }),
    );
  };
  const reorder = usePointerReorder({ axis: "x", onMove: moveTab });
  // Select text is the session hook's: it pauses that tab's input, and switching or closing tabs
  // ends it there.
  const selecting = active !== null && sessions.selectingLocalId === active.localId;
  const [focusRequest, setFocusRequest] = useState(0);
  // Each pane's on-screen controls; the Utilities menu, its dialogs and the key row act on the
  // visible one.
  const controlsRef = useRef(new Map<string, TerminalControls>());
  const registerControls = useCallback((localId: string, controls: TerminalControls | null) => {
    if (controls) controlsRef.current.set(localId, controls);
    else controlsRef.current.delete(localId);
  }, []);
  const activeControls = () =>
    activeLocalId === null ? null : (controlsRef.current.get(activeLocalId) ?? null);
  const [cells, setCells] = useState<{ cols: number; rows: number } | null>(null);
  const keysShown = useUiPreferences((prefs) => prefs.terminalKeysShown);
  const setMaximized = useUiPreferences((prefs) => prefs.setTerminalMaximized);
  // Phones get one fixed header row (picker, ⋯, Maximize/Restore); wider screens keep the tabs.
  const phone = useMediaQuery(TERMINAL_PHONE_HEADER_QUERY);
  const [newTerminalOpen, setNewTerminalOpen] = useState(false);
  const toggleSelecting = () => sessions.setSelecting(selecting ? null : (active?.localId ?? null));
  useTerminalModifiersLifetime();
  // Arrow keys, Home and End move between tabs (the tabs pattern); focus stays on the tab list.
  // With Alt+Shift, Left and Right move the focused tab itself.
  const onTabKeyDown = (event: KeyboardEvent, index: number) => {
    const current = tabs[index];
    if (
      current &&
      canMove(current) &&
      event.altKey &&
      event.shiftKey &&
      (event.key === "ArrowLeft" || event.key === "ArrowRight")
    ) {
      event.preventDefault();
      moveTab(index, index + (event.key === "ArrowLeft" ? -1 : 1));
      refocus(tabIdOf(current.localId));
      return;
    }
    const last = tabs.length - 1;
    const next =
      event.key === "ArrowRight"
        ? index === last
          ? 0
          : index + 1
        : event.key === "ArrowLeft"
          ? index === 0
            ? last
            : index - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : null;
    const tab = next === null ? undefined : tabs[next];
    if (!tab) return;
    event.preventDefault();
    sessions.selectTab(tab.localId);
    document.getElementById(tabIdOf(tab.localId))?.focus();
  };
  return (
    <Card className={cn("min-h-0 flex-1", maximized && "rounded-none py-2 ring-0")}>
      {maximized ? null : (
        <CardHeader className={SHORT_SECTION_HIDDEN}>
          <CardTitle className="text-base">{t("terminals:workspaceTitle")}</CardTitle>
          <CardDescription>{t("terminals:workspaceDescription")}</CardDescription>
        </CardHeader>
      )}
      <CardContent
        className={cn("flex min-h-0 min-w-0 flex-1 flex-col gap-3", maximized && "gap-2 px-2")}
      >
        {sessions.status !== "open" && !(phone && tabs.length > 0) ? (
          <p className="text-sm text-muted-foreground" role="status">
            {t(`terminals:socket.${sessions.status}`)}
          </p>
        ) : null}
        {tabs.length === 0 ? null : (
          <>
            {phone ? (
              <PhoneTerminalHeader
                tabs={tabs}
                active={active}
                nameOf={tabName}
                onSelect={(localId) => sessions.selectTab(localId)}
                onNewTerminal={() => setNewTerminalOpen(true)}
                controls={activeControls}
                cells={cells}
                onCells={setCells}
                selecting={selecting}
                onToggleSelecting={toggleSelecting}
                maximized={maximized}
                onToggleMaximized={() => setMaximized(!maximized)}
                onDetach={sessions.detachTab}
                onEndSession={sessions.endSession}
              />
            ) : (
              <div className="flex min-w-0 items-center gap-2">
                <WideContent
                  role="tablist"
                  aria-label={t("terminals:workspaceTitle")}
                  className="flex flex-1 gap-2"
                >
                  {tabs.map((tab, index) => (
                    <Button
                      key={tab.localId}
                      ref={reorder.itemRef(index)}
                      {...(canMove(tab) ? reorder.handleProps(index) : {})}
                      id={tabIdOf(tab.localId)}
                      type="button"
                      role="tab"
                      aria-selected={tab.localId === activeLocalId}
                      aria-controls={panelIdOf(tab.localId)}
                      tabIndex={tab.localId === activeLocalId ? 0 : -1}
                      variant={tab.localId === activeLocalId ? "secondary" : "ghost"}
                      size="touch"
                      aria-keyshortcuts={
                        canMove(tab) ? "Alt+Shift+ArrowLeft Alt+Shift+ArrowRight" : undefined
                      }
                      title={canMove(tab) ? t("terminals:order.moveTabHint") : undefined}
                      className={cn(
                        "shrink-0 select-none font-mono [-webkit-touch-callout:none]",
                        reorder.drag?.from === index && "opacity-50",
                        dropMarkOf(reorder.drag, index) === "before" &&
                          "shadow-[inset_2px_0_0_0_var(--primary)]",
                        dropMarkOf(reorder.drag, index) === "after" &&
                          "shadow-[inset_-2px_0_0_0_var(--primary)]",
                      )}
                      // Mouse down does not move focus to the tab; the click decides where it goes.
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={(event) => {
                        sessions.selectTab(tab.localId);
                        // A pointer click (detail > 0) hands focus to the terminal, even on the
                        // tab that is already active; keyboard activation keeps it on the tabs.
                        if (event.detail > 0) setFocusRequest((count) => count + 1);
                      }}
                      onKeyDown={(event) => onTabKeyDown(event, index)}
                    >
                      <span>{tabName(tab)}</span>
                      <span className="text-xs text-muted-foreground">
                        {t(`terminals:phase.${tab.status.phase}`)}
                      </span>
                    </Button>
                  ))}
                </WideContent>
                <span className="sr-only" role="status" aria-live="polite">
                  {announcement}
                </span>
                <TerminalToolbar
                  maximized={maximized}
                  selecting={selecting}
                  canSelect={active !== null}
                  onToggleSelecting={toggleSelecting}
                  utilities={
                    <TerminalUtilities
                      controls={activeControls}
                      disabled={active === null}
                      cells={cells}
                      onCells={setCells}
                    />
                  }
                />
              </div>
            )}
            {active && !phone ? (
              <TabStatus sessions={sessions} tab={active} nameOf={tabName} />
            ) : null}
            <div
              style={TERMINAL_CHROME_VARS}
              className="relative min-h-0 w-full min-w-0 flex-1 overflow-hidden rounded-md bg-(--term-bg)"
            >
              {/* Phones have no status row: what must still be said shows over the terminal (at
                  the bottom during Select text, whose bar is at the top). */}
              {active && phone && (sessions.status !== "open" || terminalNoticeNeeded(active)) ? (
                // A new message (another refusal, End session failing again) is a new notice,
                // shown even if the person closed the one before.
                <TerminalNotice
                  key={`${sessions.status}|${terminalNoticeKey(active)}`}
                  sessions={sessions}
                  tab={active}
                  placement={selecting ? "bottom" : "top"}
                />
              ) : null}
              {/* Panes stay in session order: they are stacked, and moving one would move its
                  xterm. Only the tab strip follows the saved order. */}
              {sessions.tabs.map((tab) => (
                <TerminalPane
                  key={tab.localId}
                  localId={tab.localId}
                  tabId={phone ? null : tabIdOf(tab.localId)}
                  label={tabName(tab)}
                  panelId={panelIdOf(tab.localId)}
                  active={tab.localId === activeLocalId}
                  follow={followSize(tab)}
                  selecting={selecting && tab.localId === activeLocalId}
                  onDoneSelecting={() => sessions.setSelecting(null)}
                  sendInput={sessions.sendInput}
                  typedCommandNote={tab.typedCommandNote}
                  dismissTypedCommandNote={sessions.dismissTypedCommandNote}
                  registerPasteMode={sessions.registerPasteMode}
                  pasteModeChanged={sessions.pasteModeChanged}
                  uploadImage={sessions.uploadImage}
                  pasteImage={sessions.pasteImage}
                  sendResize={sessions.sendResize}
                  sizeUnavailable={sessions.sizeUnavailable}
                  focusRequest={focusRequest}
                  currentSession={sessions.currentSession}
                  registerControls={registerControls}
                  onFontApplied={(localId, geometry) => {
                    if (localId === activeLocalId)
                      setCells({ cols: geometry.cols, rows: geometry.rows });
                  }}
                  subscribeOutput={sessions.subscribeOutput}
                />
              ))}
            </div>
            {/* Shown or hidden only by the person's choice (Utilities), never by a keyboard
                guess: it is useful without the keyboard too, and each change resizes the PTY. */}
            {keysShown && active ? <TerminalKeyRow controls={activeControls} /> : null}
          </>
        )}
      </CardContent>
      <NewTerminalDialog
        open={newTerminalOpen}
        onOpenChange={setNewTerminalOpen}
        ready={sessions.status === "open" && sessions.identityStatus !== "loading"}
        openTerminal={sessions.openTicket}
      />
    </Card>
  );
}

/**
 * New terminal… from the phone picker: the page's own node list (Browser terminals), in a
 * dialog that closes once a terminal opens.
 */
function NewTerminalDialog({
  open,
  onOpenChange,
  ready,
  openTerminal,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  ready: boolean;
  openTerminal: OpenTerminal;
}) {
  const { t } = useTranslation(["terminals"]);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(var(--app-page-height,100dvh)-1rem)] sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{t("terminals:header.newTerminalTitle")}</DialogTitle>
          <DialogDescription>{t("terminals:nodesDescription")}</DialogDescription>
        </DialogHeader>
        {open ? (
          <TerminalNodeList
            ready={ready}
            reorderable={false}
            openTerminal={(input) => {
              openTerminal(input);
              onOpenChange(false);
            }}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/** Maximize, Select text, Utilities, and the terminal settings menu, beside the tabs. */
function TerminalToolbar({
  maximized,
  selecting,
  canSelect,
  onToggleSelecting,
  utilities,
}: {
  maximized: boolean;
  selecting: boolean;
  canSelect: boolean;
  onToggleSelecting: () => void;
  utilities: ReactNode;
}) {
  const { t } = useTranslation(["terminals"]);
  const setMaximized = useUiPreferences((prefs) => prefs.setTerminalMaximized);
  const maximizeLabel = maximized
    ? t("terminals:toolbar.restore")
    : t("terminals:toolbar.maximize");
  return (
    <div className="flex shrink-0 gap-1">
      <Button
        type="button"
        variant={selecting ? "secondary" : "ghost"}
        size="icon-touch"
        aria-pressed={selecting}
        aria-label={t("terminals:toolbar.selectText")}
        title={t("terminals:toolbar.selectText")}
        disabled={!canSelect}
        onClick={onToggleSelecting}
      >
        <TextSelect aria-hidden="true" />
      </Button>
      {utilities}
      <TerminalSettingsMenu />
      <Button
        type="button"
        variant="ghost"
        size="icon-touch"
        aria-pressed={maximized}
        aria-label={maximizeLabel}
        title={maximizeLabel}
        onClick={() => setMaximized(!maximized)}
      >
        {maximized ? <Minimize2 aria-hidden="true" /> : <Maximize2 aria-hidden="true" />}
      </Button>
    </div>
  );
}

function TabStatus({
  sessions,
  tab,
  nameOf,
}: {
  sessions: Sessions;
  tab: TerminalTab;
  nameOf: (tab: TerminalTab) => string;
}) {
  const ended = tabEnded(tab.status);
  return (
    <div className="flex min-w-0 flex-col gap-2 text-sm">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 text-muted-foreground" role="status">
          <TabStatusMessage tab={tab} />
        </p>
        <TabActions sessions={sessions} tab={tab} ended={ended} nameOf={nameOf} />
      </div>
      <TabNotices sessions={sessions} tab={tab} />
    </div>
  );
}

/**
 * The phone's stand-in for the status row, over the top of the terminal: only what must be said
 * (the connection to the server, how the terminal ended, a refusal, an approval to run, a failed
 * End session, dropped input). It sits over the output rather than taking layout space, so it
 * never resizes the PTY; Close puts it away until it has something else to say.
 */
function TerminalNotice({
  sessions,
  tab,
  placement,
}: {
  sessions: Sessions;
  tab: TerminalTab;
  placement: "top" | "bottom";
}) {
  const { t } = useTranslation(["terminals"]);
  const [closed, setClosed] = useState(false);
  const socket = sessions.status !== "open";
  if (closed) return null;
  return (
    <div
      className={cn(
        "absolute inset-x-0 z-10 flex max-h-[50%] min-w-0 items-start gap-2 overflow-x-hidden overflow-y-auto overscroll-contain border-(--term-border) bg-(--term-chrome) py-1 ps-3 pe-1 text-(--term-fg) text-sm",
        placement === "top" ? "top-0 border-b" : "bottom-0 border-t",
      )}
      data-terminal-notice={placement}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-2 py-2">
        {socket ? (
          <p className="min-w-0 break-words" role="status">
            {t(`terminals:socket.${sessions.status}`)}
          </p>
        ) : null}
        {terminalNoticeNeeded(tab) ? (
          <p className="min-w-0 break-words" role="status">
            <TabStatusMessage tab={tab} quiet />
          </p>
        ) : null}
        <TabNotices sessions={sessions} tab={tab} />
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon-touch"
        className="shrink-0 text-(--term-fg) hover:bg-(--term-border) hover:text-(--term-fg)"
        aria-label={t("terminals:header.closeNotice")}
        title={t("terminals:header.closeNotice")}
        onClick={() => setClosed(true)}
      >
        <X aria-hidden="true" />
      </Button>
    </div>
  );
}

/** An approval to run on the node, and a changed node identity to trust. */
function TabNotices({ sessions, tab }: { sessions: Sessions; tab: TerminalTab }) {
  const { t } = useTranslation(["terminals", "dashboard"]);
  const trust: CliTrust | undefined = sessions.cliTrust[tab.cliDeviceId];
  const changed = tabRejection(tab.status) === "identity_changed" && trust?.status === "changed";
  const approvalCode = tabApprovalCode(tab.status);
  const trustNewKey = async () => {
    if (trust?.status !== "changed") return;
    if (!(await sessions.trustNewKey(tab.cliDeviceId, trust))) {
      toast.error(t("terminals:trustFailed"));
    }
  };
  if (!approvalCode && !changed) return null;
  return (
    <>
      {approvalCode ? (
        <p className="min-w-0 break-words">
          {t(
            tab.status.phase === "rejected"
              ? "terminals:approvalNeededReopen"
              : "terminals:approvalNeeded",
            { command: `${APPROVAL_COMMAND_PREFIX} ${approvalCode}` },
          )}
        </p>
      ) : null}
      {changed ? (
        <IdentityChangedNotice
          fingerprint={trust.fingerprint}
          onTrustNewKey={() => void trustNewKey()}
        />
      ) : null}
    </>
  );
}

/**
 * The tab's one-line status: how it ended, why it was refused, or who is typing. `quiet` (the
 * phone, whose picker shows who types) leaves out who is typing and how many view.
 */
function TabStatusMessage({ tab, quiet = false }: { tab: TerminalTab; quiet?: boolean }) {
  const { t } = useTranslation(["terminals", "dashboard"]);
  const status = tab.status;
  if (status.phase === "exited") {
    if (status.cause === "gone") return t("terminals:exitedGone");
    return status.exitCode !== null
      ? t("terminals:exitedWithCode", { code: status.exitCode })
      : t("terminals:exitedPlain");
  }
  if (status.phase === "rejected") {
    const reason = status.reason;
    return KNOWN_REJECTIONS.has(reason)
      ? t(`terminals:rejection.${reason}`)
      : t("terminals:rejection.other", { reason });
  }
  if (tab.ending === "failed") return t("terminals:endFailed");
  const writerKey = status.phase === "live" && !quiet ? writerStatusKey(tab.writer) : null;
  return [
    status.phase === "live" && status.inputDropped ? t("terminals:inputDropped") : null,
    writerKey ? t(writerKey) : null,
    tab.viewerCount > 1 && !quiet
      ? t("dashboard:terminals.status.viewers", { count: tab.viewerCount })
      : null,
  ]
    .filter(Boolean)
    .join(" · ");
}

/**
 * End session (not for an operator terminal or an ended tab; it asks first) and detach / close.
 */
function TabActions({
  sessions,
  tab,
  ended,
  nameOf,
}: {
  sessions: Sessions;
  tab: TerminalTab;
  ended: boolean;
  nameOf: (tab: TerminalTab) => string;
}) {
  const { t } = useTranslation(["terminals", "dashboard"]);
  /** The tab End session was pressed on: a confirmation never moves to another tab. */
  const [confirmFor, setConfirmFor] = useState<string | null>(null);
  return (
    <div className="flex flex-wrap gap-2">
      {/* An operator terminal ends with its command, or by its step's Cancel. */}
      {ended || tab.stepId ? null : (
        <Button
          type="button"
          variant="outline"
          size="touch"
          disabled={tab.ending === "pending"}
          onClick={() => setConfirmFor(tab.localId)}
        >
          {tab.ending === "pending" ? t("terminals:ending") : t("terminals:header.endSession")}
        </Button>
      )}
      <EndSessionDialog
        open={confirmFor === tab.localId}
        onOpenChange={(open) => {
          if (!open) setConfirmFor(null);
        }}
        nodeName={nameOf(tab)}
        onConfirm={() => {
          if (confirmFor === tab.localId) sessions.endSession(tab.localId);
        }}
      />
      <Button
        type="button"
        variant="ghost"
        size="icon-touch"
        aria-label={ended ? t("terminals:closeTab") : t("terminals:detach")}
        title={ended ? t("terminals:closeTab") : t("terminals:detach")}
        onClick={() => sessions.detachTab(tab.localId)}
      >
        <X aria-hidden="true" />
      </Button>
    </div>
  );
}

function IdentityChangedNotice({
  fingerprint,
  onTrustNewKey,
}: {
  fingerprint: string;
  onTrustNewKey: () => void;
}) {
  const { t } = useTranslation(["terminals", "dashboard"]);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <p className="min-w-0 break-words">{t("terminals:identityChangedDetail", { fingerprint })}</p>
      <Button
        type="button"
        variant="outline"
        size="touch"
        className="self-start"
        onClick={onTrustNewKey}
      >
        {t("terminals:trustNewKey")}
      </Button>
    </div>
  );
}

function TerminalNodes({ ready, openTerminal }: { ready: boolean; openTerminal: OpenTerminal }) {
  const { t } = useTranslation(["terminals"]);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t("terminals:nodesTitle")}</CardTitle>
        <CardDescription>{t("terminals:nodesDescription")}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col divide-y">
        <TerminalNodeList ready={ready} openTerminal={openTerminal} reorderable />
      </CardContent>
    </Card>
  );
}

/** The nodes a browser terminal can open on (the page's card, and New terminal…). */
function TerminalNodeList({
  ready,
  openTerminal,
  reorderable,
}: {
  ready: boolean;
  openTerminal: OpenTerminal;
  reorderable: boolean;
}) {
  const { t } = useTranslation(["terminals"]);
  const liveStatus = useNodeLive((state) => state.status);
  const nodes = useQuery({
    ...orpc.nodes.list.queryOptions(),
    refetchInterval: nodeLiveInterval(liveStatus, NODES_REFRESH_MS),
  });
  const openTicket = useMutation(
    orpc.nodes.terminals.openTicket.mutationOptions({
      onSuccess: (data, input) => openTerminal({ cliDeviceId: input.nodeId, ticket: data.ticket }),
      onError: (error) => toast.error(refusalText(error)),
    }),
  );
  const layout = useTerminalLayout();
  const list = applySavedOrder(nodes.data?.nodes ?? [], (node) => node.id, layout.nodeOrder);
  const [announcement, setAnnouncement] = useState("");
  const moveNode = (from: number, to: number) => {
    const moved = list[from];
    if (!moved || to < 0 || to >= list.length || to === from) return;
    if (!layout.saveNodeOrder(moveItem(list, from, to).map((node) => node.id))) return;
    setAnnouncement(
      t("terminals:order.moved", {
        name: moved.name ?? moved.slug,
        position: to + 1,
        count: list.length,
      }),
    );
  };
  const reorder = usePointerReorder({ axis: "y", onMove: moveNode, touchDelayMs: 0 });
  const eligible = list.filter(
    (node) =>
      node.trust.effective === "FULL" && !node.trust.lowerPending && node.connection === "ONLINE",
  );
  return (
    <div className="flex min-w-0 flex-col divide-y">
      <LiveUpdatesNotice className="pb-2 text-sm text-muted-foreground" />
      {nodes.isPending ? (
        <Skeleton aria-hidden="true" className="h-11 w-full" />
      ) : nodes.isError ? (
        <InlineRetry message={t("terminals:nodesUnavailable")} onRetry={() => nodes.refetch()} />
      ) : list.length === 0 ? (
        <p className="text-sm text-muted-foreground">{t("terminals:noNodes")}</p>
      ) : (
        <>
          {eligible.length === 0 ? (
            <p className="pb-2 text-sm text-muted-foreground">{t("terminals:noFullNodes")}</p>
          ) : null}
          <p className="sr-only" role="status" aria-live="polite">
            {announcement}
          </p>
          {list.map((node, index) => (
            <TerminalNodeRow
              key={node.id}
              node={node}
              reorder={
                reorderable && list.length > 1 && layout.ready
                  ? {
                      rowRef: reorder.itemRef(index),
                      handleId: nodeHandleIdOf(node.id),
                      handleProps: reorder.handleProps(index),
                      onStep: (delta) => {
                        moveNode(index, index + delta);
                        refocus(nodeHandleIdOf(node.id));
                      },
                      dragging: reorder.drag?.from === index,
                      dropMark: dropMarkOf(reorder.drag, index),
                    }
                  : undefined
              }
              ready={ready}
              busy={openTicket.isPending}
              opening={openTicket.isPending && openTicket.variables?.nodeId === node.id}
              onOpen={(shell) =>
                openTicket.mutate({
                  nodeId: node.id,
                  ...INITIAL_SIZE,
                  ...(shell ? { shell } : {}),
                })
              }
            />
          ))}
        </>
      )}
    </div>
  );
}

type NeedsYouItem = Awaited<
  ReturnType<AppRouterClient["activity"]["needsYou"]["list"]>
>["items"][number];

/** `runtimes.steps.*` refusals with their own copy (the error's `data.code`). */
const STEP_REFUSALS: ReadonlySet<string> = new Set([
  "not_interactive",
  "not_waiting",
  "running",
  "superseded",
  "terminal_closed",
  "terminal_unavailable",
]);

function stepRefusalText(error: unknown, t: (key: string) => string): string {
  const data =
    typeof error === "object" && error !== null && "data" in error
      ? (error as { data: unknown }).data
      : null;
  const code =
    typeof data === "object" && data !== null && "code" in data
      ? (data as { code: unknown }).code
      : null;
  return typeof code === "string" && STEP_REFUSALS.has(code)
    ? t(`terminals:steps.refusal.${code}`)
    : refusalText(error);
}

/**
 * Interactive runtime steps waiting for their person (also on Relay-only nodes): Open terminal
 * attaches to the operator terminal the node opened for the step; Run again opens a fresh one
 * after it closed; Cancel step gives up on it.
 */
function WaitingSteps({
  sessions,
  ready,
  slugOf,
}: {
  sessions: Sessions;
  ready: boolean;
  slugOf: (nodeId: string) => string | undefined;
}) {
  const { t } = useTranslation(["terminals"]);
  const needs = useQuery({
    ...orpc.activity.needsYou.list.queryOptions(),
    refetchInterval: STEP_REFRESH_MS,
  });
  const items = (needs.data?.items ?? []).filter(
    (item): item is NeedsYouItem & { stepId: string } =>
      item.need === "STEP" && item.stepId !== null,
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t("terminals:steps.title")}</CardTitle>
        <CardDescription>{t("terminals:steps.description")}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col divide-y">
        {needs.isPending ? (
          <Skeleton aria-hidden="true" className="h-24 w-full" />
        ) : needs.isError ? (
          <InlineRetry message={t("terminals:steps.loadFailed")} onRetry={() => needs.refetch()} />
        ) : items.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("terminals:steps.empty")}</p>
        ) : (
          items.map((item) => (
            <WaitingStep
              key={item.stepId}
              item={item}
              sessions={sessions}
              ready={ready}
              slugOf={slugOf}
            />
          ))
        )}
      </CardContent>
    </Card>
  );
}

const STEP_REFRESH_MS = 5_000;

function WaitingStep({
  item,
  sessions,
  ready,
  slugOf,
}: {
  item: NeedsYouItem & { stepId: string };
  sessions: Sessions;
  ready: boolean;
  slugOf: (nodeId: string) => string | undefined;
}) {
  const { t } = useTranslation(["terminals"]);
  const queryClient = useQueryClient();
  const runtime = useQuery({
    ...orpc.runtimes.get.queryOptions({ input: { runtimeId: item.runtimeId } }),
    refetchInterval: STEP_REFRESH_MS,
  });
  const instance = runtime.data?.instanceList.find((row) => row.id === item.instanceId);
  const step = instance?.openSteps.find((row) => row.id === item.stepId);
  // The node of the step's rank: the node whose identity the attach handshake checks.
  const nodeId = step
    ? (instance?.ranks.find((rank) => rank.nodeNumber === step.nodeNumber)?.nodeId ?? null)
    : null;
  // This page already views the step's terminal: Open terminal shows that tab.
  const openTab = sessions.tabs.find((tab) => tab.stepId === item.stepId && !tabEnded(tab.status));
  const invalidate = async () => {
    await Promise.all([
      // The list and the nav badge.
      queryClient.invalidateQueries({ queryKey: orpc.activity.needsYou.key() }),
      queryClient.invalidateQueries({
        queryKey: orpc.runtimes.get.key({ input: { runtimeId: item.runtimeId } }),
      }),
    ]);
  };
  const attachAbortRef = useRef<AbortController | null>(null);
  const isMountedRef = useAbortOnUnmount(attachAbortRef);
  const attach = useMutation(
    orpc.runtimes.steps.attach.mutationOptions({
      onSuccess: (data) => {
        if (isMountedRef.current && nodeId)
          sessions.openTicket({ cliDeviceId: nodeId, ticket: data.ticket, stepId: item.stepId });
      },
      onError: (error) => toast.error(stepRefusalText(error, t)),
      onSettled: invalidate,
    }),
  );
  const reopen = useMutation(
    orpc.runtimes.steps.reopen.mutationOptions({
      onSuccess: () => toast.success(t("terminals:steps.reopened")),
      onError: (error) => toast.error(stepRefusalText(error, t)),
      onSettled: invalidate,
    }),
  );
  const cancel = useMutation(
    orpc.runtimes.steps.cancel.mutationOptions({
      onSuccess: () => toast.success(t("terminals:steps.cancelled")),
      onError: (error) => toast.error(stepRefusalText(error, t)),
      onSettled: invalidate,
    }),
  );
  if (runtime.isPending) return <Skeleton aria-hidden="true" className="my-3 h-24 w-full" />;
  if (runtime.isError)
    return (
      <InlineRetry message={t("terminals:steps.loadFailed")} onRetry={() => runtime.refetch()} />
    );
  // The step moved on since the list was read; the next refresh drops it.
  if (!step) return null;
  return (
    <OperatorStepItem
      step={step}
      runtimeName={item.runtimeName}
      nodeLabel={(nodeId ? slugOf(nodeId) : undefined) ?? t("terminals:unknownNode")}
      since={item.since}
      ready={ready && nodeId !== null}
      busy={attach.isPending || reopen.isPending || cancel.isPending}
      onAttach={() => {
        if (openTab) sessions.selectTab(openTab.localId);
        else attach.mutate({ stepId: step.id, ...INITIAL_SIZE });
      }}
      onReopen={() => reopen.mutate({ stepId: step.id })}
      onCancel={() => cancel.mutate({ stepId: step.id })}
    />
  );
}

function QueuedCommands({
  ready,
  openTerminal,
  slugOf,
  terminalsOff,
}: {
  ready: boolean;
  openTerminal: OpenTerminal;
  slugOf: (nodeId: string) => string | undefined;
  /** The node reported browser terminals off: Run could not open one, so it says why instead. */
  terminalsOff: (nodeId: string) => boolean;
}) {
  const { t } = useTranslation(["terminals", "dashboard"]);
  const queryClient = useQueryClient();
  const queued = useQuery(orpc.nodes.queued.list.queryOptions({ input: { state: "QUEUED" } }));
  // Recently closed ones with how they ended (decided rows are deleted after 7 days; the list
  // comes most recently decided first, after the waiting ones); a failed load only hides them.
  const recent = useQuery(orpc.nodes.queued.list.queryOptions({ input: {} }));
  const closedAt = (item: { decidedAt: string | null; expiresAt: string }) =>
    item.decidedAt ?? item.expiresAt;
  const closed = (recent.data?.items.filter((item) => item.state !== "QUEUED") ?? [])
    .sort((a, b) => closedAt(b).localeCompare(closedAt(a)))
    .slice(0, RECENTLY_CLOSED_SHOWN);
  const invalidate = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.nodes.queued.list.key() }),
      // The list and the nav badge.
      queryClient.invalidateQueries({ queryKey: orpc.activity.needsYou.key() }),
    ]);
  };
  const run = useMutation(
    orpc.nodes.queued.run.mutationOptions({
      onSuccess: (data) => {
        const typed = typableCommand(data.item.command);
        // Typed without a newline once the shell is up: the person reads it and presses Enter.
        openTerminal({
          cliDeviceId: data.item.nodeId,
          ticket: data.ticket,
          typedCommand: data.item.command,
        });
        if (typed) toast.info(t("terminals:typedCommandHint"));
        else toast.warning(t("terminals:typedCommandNotTyped"));
      },
      onError: (error) => toast.error(refusalMessage(t, error)),
      onSettled: invalidate,
    }),
  );
  const dismiss = useMutation(
    orpc.nodes.queued.dismiss.mutationOptions({
      onSuccess: () => toast.success(t("terminals:dismissed")),
      onError: (error) => toast.error(refusalText(error)),
      onSettled: invalidate,
    }),
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{t("terminals:queuedTitle")}</CardTitle>
        <CardDescription>{t("terminals:queuedDescription")}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col divide-y">
        {queued.isPending ? (
          <Skeleton aria-hidden="true" className="h-24 w-full" />
        ) : queued.isError ? (
          <InlineRetry message={t("terminals:queuedLoadFailed")} onRetry={() => queued.refetch()} />
        ) : queued.data.items.length === 0 ? (
          <p className="text-sm text-muted-foreground">{t("terminals:queuedEmpty")}</p>
        ) : (
          queued.data.items.map((item) => (
            <div key={item.id} className="flex min-w-0 flex-col gap-2 py-3 first:pt-0 last:pb-0">
              <CodeSnippet
                code={item.command}
                copyLabel={t("terminals:copyCommand")}
                reviewLabel={t("terminals:commandLabel")}
              />
              {item.note ? <p className="text-sm">{item.note}</p> : null}
              <p className="text-xs text-muted-foreground">
                {t("terminals:onNode", { node: slugOf(item.nodeId) ?? t("terminals:unknownNode") })}{" "}
                · {t("terminals:fromAgent")} · {t("terminals:expires")}{" "}
                <TimeAgo value={item.expiresAt} />
              </p>
              {terminalsOff(item.nodeId) ? (
                <p className="min-w-0 break-words text-sm" role="note">
                  {t("terminals:queuedTerminalsOff")}
                </p>
              ) : null}
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="touch"
                  disabled={
                    !ready || run.isPending || dismiss.isPending || terminalsOff(item.nodeId)
                  }
                  onClick={() => run.mutate({ queuedCommandId: item.id, ...INITIAL_SIZE })}
                >
                  {t("terminals:run")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="touch"
                  disabled={run.isPending || dismiss.isPending}
                  onClick={() => dismiss.mutate({ queuedCommandId: item.id })}
                >
                  {t("terminals:dismiss")}
                </Button>
              </div>
            </div>
          ))
        )}
        {closed.length > 0 ? (
          <div className="flex min-w-0 flex-col gap-2 pt-3">
            <h3 className="text-sm font-medium">{t("terminals:queuedClosedTitle")}</h3>
            <ul className="flex min-w-0 flex-col gap-2">
              {closed.map((item) => (
                <li key={item.id} className="flex min-w-0 flex-col gap-0.5">
                  <CodeSnippet
                    code={item.command}
                    copyLabel={t("terminals:copyCommand")}
                    reviewLabel={t("terminals:commandLabel")}
                  />
                  <p className="text-xs text-muted-foreground">
                    {t(`terminals:queuedState.${item.state}`)} ·{" "}
                    {t("terminals:onNode", {
                      node: slugOf(item.nodeId) ?? t("terminals:unknownNode"),
                    })}{" "}
                    · <TimeAgo value={closedAt(item)} />
                  </p>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
