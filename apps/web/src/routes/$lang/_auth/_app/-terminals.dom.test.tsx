// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "@ws-model-proxy/ui/lib/toast";
import { createInstance } from "i18next";
import type { ComponentType } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** The session hook's state for each test: tabs, the socket, and the actions the page calls. */
const queue = vi.hoisted(() => ({
  command: "printf a\n\tprintf b",
  terminalsOff: false,
  run: vi.fn(),
}));
vi.mock("@ws-model-proxy/ui/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn(), warning: vi.fn() },
}));
const session = vi.hoisted(() => ({
  current: {} as Record<string, unknown>,
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  createFileRoute: () => (options: { component: ComponentType }) => ({ options }),
}));
vi.mock("@/hooks/use-terminal-sessions", () => ({ useTerminalSessions: () => session.current }));
vi.mock("@/hooks/use-hide-app-chrome", () => ({ useHideAppChrome: () => undefined }));
vi.mock("@/hooks/use-terminal-layout", () => ({
  useTerminalLayout: () => ({ ready: false, tabOrder: [], nodeOrder: [] }),
}));
vi.mock("@/hooks/use-pointer-reorder", () => ({
  usePointerReorder: () => ({ itemRef: () => undefined, drag: null }),
}));
vi.mock("@/components/terminal-pane", () => ({ TerminalPane: () => null }));
vi.mock("@/components/terminal-node-row", () => ({ TerminalNodeRow: () => null }));
vi.mock("@/stores/node-live", () => ({ useNodeLive: () => "open" }));
vi.mock("@/utils/orpc", () => ({
  orpc: {
    activity: {
      needsYou: {
        key: () => ["needs"],
        list: {
          queryOptions: () => ({ queryKey: ["needs"], queryFn: async () => ({ items: [] }) }),
        },
      },
    },
    nodes: {
      terminals: {
        openTicket: {
          mutationOptions: (options: Record<string, unknown>) => ({
            ...options,
            mutationFn: vi.fn(),
          }),
        },
      },
      queued: {
        list: {
          key: () => ["queued"],
          queryOptions: ({ input }: { input: { state?: string } }) => ({
            queryKey: ["queued", input.state ?? "all"],
            queryFn: async () => ({
              items: [
                {
                  id: input.state ? "waiting" : "closed",
                  nodeId: "node-1",
                  command: queue.command,
                  state: input.state ? "QUEUED" : "RUN",
                  note: null,
                  expiresAt: "2026-12-04T00:00:00Z",
                  decidedAt: input.state ? null : "2026-12-02T00:00:00Z",
                },
              ],
            }),
          }),
        },
        run: {
          mutationOptions: (options: Record<string, unknown>) => ({
            ...options,
            mutationFn: queue.run,
          }),
        },
        dismiss: {
          mutationOptions: (options: Record<string, unknown>) => ({
            ...options,
            mutationFn: vi.fn(),
          }),
        },
      },
      list: {
        queryOptions: () => ({
          queryKey: ["nodes"],
          queryFn: async () => ({
            nodes: [
              {
                id: "node-1",
                slug: "hermes",
                trust: { effective: "RELAY" },
                browserTerminalsOff: queue.terminalsOff,
              },
              { id: "node-2", slug: "mini", trust: { effective: "RELAY" } },
            ],
          }),
        }),
      },
    },
  },
}));

import enDashboard from "@/locales/en-US/dashboard.json";
import errorsEn from "@/locales/en-US/errors.json";
import enTerminals from "@/locales/en-US/terminals.json";
import { Route } from "@/routes/$lang/_auth/_app/terminals";
import { useUiPreferences } from "@/stores/ui-preferences";

const Component = Route.options.component as ComponentType & { preload?: () => Promise<unknown> };

function tab(localId: string, cliDeviceId: string, status: Record<string, unknown>) {
  return {
    localId,
    terminalId: `terminal-${localId}`,
    cliDeviceId,
    status,
    stepId: null,
    ending: null,
    writer: "you",
    viewerCount: 1,
    ptyCols: null,
    ptyRows: null,
  };
}

const LIVE = { phase: "live", inputDropped: false };

function setSession(overrides: Record<string, unknown>) {
  session.current = {
    status: "open",
    identityStatus: "ready",
    activeLocalId: "a",
    selectingLocalId: null,
    cliTrust: {},
    tabs: [tab("a", "node-1", LIVE), tab("b", "node-2", LIVE)],
    endSession: vi.fn(),
    detachTab: vi.fn(),
    selectTab: vi.fn(),
    setSelecting: vi.fn(),
    openTicket: vi.fn(),
    ...overrides,
  };
}

function stubPhone(phone: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: phone && query.includes("max-width: 640px"),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
}

let rerenderPage: () => void = () => undefined;

async function renderPage(waitForNode = true) {
  const i18n = createInstance();
  await i18n.init({
    lng: "en-US",
    resources: { "en-US": { terminals: enTerminals, dashboard: enDashboard, errors: errorsEn } },
  });
  const queryClient = new QueryClient();
  await Component.preload?.();
  const tree = () => (
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <Component />
      </I18nextProvider>
    </QueryClientProvider>
  );
  await act(async () => {
    const view = render(tree());
    rerenderPage = () => view.rerender(tree());
  });
  if (waitForNode) await screen.findAllByText("hermes");
  else await screen.findByText(enTerminals.queuedTitle);
}

beforeEach(() => {
  useUiPreferences.getState().setTerminalMaximized(true);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  useUiPreferences.getState().setTerminalMaximized(false);
});

describe("Terminals page header", () => {
  it("shows a lost connection inside the terminal area on a phone, not as a row", async () => {
    stubPhone(true);
    setSession({ status: "closed" });
    await renderPage();
    const message = screen.getByText(enTerminals.socket.closed);
    expect(message.closest("[data-terminal-notice]")).not.toBeNull();
    // Nothing between the card and the header row.
    const header = document.querySelector('[data-terminal-header="phone"]') as HTMLElement;
    expect(header.previousElementSibling).toBeNull();
  });

  it("keeps the connection message above the tabs on a wide screen", async () => {
    stubPhone(false);
    setSession({ status: "closed" });
    await renderPage();
    const message = screen.getByText(enTerminals.socket.closed);
    expect(message.closest("[data-terminal-notice]")).toBeNull();
    expect(screen.getByRole("tablist")).toBeTruthy();
  });

  it("lets the phone notice be closed, and shows the next message again", async () => {
    stubPhone(true);
    setSession({ tabs: [tab("a", "node-1", { phase: "rejected", reason: "offline" })] });
    await renderPage();
    expect(screen.getByText(enTerminals.rejection.offline)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: enTerminals.header.closeNotice }));
    expect(screen.queryByText(enTerminals.rejection.offline)).toBeNull();
    // Still closed on the next render with the same message...
    act(() => rerenderPage());
    expect(screen.queryByText(enTerminals.rejection.offline)).toBeNull();
    // ...and back for a different one.
    setSession({ tabs: [tab("a", "node-1", { phase: "rejected", reason: "not_granted" })] });
    act(() => rerenderPage());
    expect(screen.getByText(enTerminals.rejection.not_granted)).toBeTruthy();
  });

  it("names the approval command on a tab refused until this browser is approved", async () => {
    const command = enTerminals.approvalNeededReopen.replace(
      "{{command}}",
      "wsmp terminal approve ABCD",
    );
    for (const phone of [false, true]) {
      stubPhone(phone);
      setSession({
        tabs: [
          tab("a", "node-1", {
            phase: "rejected",
            reason: "approval_required",
            approvalCode: "ABCD",
          }),
        ],
      });
      await renderPage();
      expect(screen.getByText(enTerminals.rejection.approval_required)).toBeTruthy();
      expect(screen.getByText(command)).toBeTruthy();
      cleanup();
    }
  });

  it("asks before End session on a wide screen, for the tab it was pressed on only", async () => {
    stubPhone(false);
    setSession({});
    await renderPage();
    fireEvent.click(screen.getByRole("button", { name: enTerminals.header.endSession }));
    expect(await screen.findByRole("alertdialog")).toBeTruthy();
    const endSession = session.current.endSession as ReturnType<typeof vi.fn>;
    expect(endSession).not.toHaveBeenCalled();
    // Another tab becomes the visible one (a terminal finished opening): the question goes away.
    setSession({ activeLocalId: "b", endSession });
    act(() => rerenderPage());
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(endSession).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: enTerminals.header.endSession }));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog.textContent).toContain("mini");
    fireEvent.click(screen.getByRole("button", { name: enTerminals.endSession }));
    expect(endSession).toHaveBeenCalledTimes(1);
    expect(endSession).toHaveBeenCalledWith("b");
  });

  it("keeps the phone notice during Select text, at the bottom, clear of its bar", async () => {
    stubPhone(true);
    setSession({
      selectingLocalId: "a",
      tabs: [{ ...tab("a", "node-1", LIVE), ending: "failed" }],
    });
    await renderPage();
    const message = screen.getByText(enTerminals.endFailed);
    const notice = message.closest("[data-terminal-notice]") as HTMLElement;
    expect(notice.dataset.terminalNotice).toBe("bottom");
    expect(notice.className).toContain("bottom-0");
    // The notice sits over the terminal, inside the page scroller: restored, the sections below
    // scroll the page, so the notice must not hold the wheel at its end.
    expect(notice.className).toContain("overflow-y-auto");
    expect(notice.className).not.toContain("overscroll-contain");
    expect(notice.hasAttribute("data-overscroll-pane")).toBe(false);
    setSession({ tabs: [{ ...tab("a", "node-1", LIVE), ending: "failed" }] });
    act(() => rerenderPage());
    const top = screen.getByText(enTerminals.endFailed).closest("[data-terminal-notice]");
    expect((top as HTMLElement).dataset.terminalNotice).toBe("top");
  });

  it("has no status row on a phone: who types is the picker's icon", async () => {
    stubPhone(true);
    setSession({
      tabs: [{ ...tab("a", "node-1", LIVE), writer: "other", viewerCount: 2 }],
    });
    await renderPage();
    expect(screen.queryByText(enDashboard.terminals.status.otherTyping)).toBeNull();
    expect(document.querySelector("[data-terminal-notice]")).toBeNull();
    const icon = document.querySelector("[data-terminal-picker] svg[data-icon]") as SVGElement;
    expect(icon.dataset.icon).toBe("eye");
  });
});

describe("Queued command review", () => {
  it.each(["printf a\n\tprintf b", "echo unsafe\n"])(
    "copies waiting and recently closed commands and keeps %j with its tab after Run",
    async (command) => {
      stubPhone(false);
      setSession({ tabs: [], activeLocalId: null });
      useUiPreferences.getState().setTerminalMaximized(false);
      queue.command = command;
      queue.run.mockResolvedValue({ item: { command, nodeId: "node-1" }, ticket: "ticket" });
      const writeText = vi.fn().mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
      await renderPage(false);
      await screen.findByText(enTerminals.queuedClosedTitle);
      const copies = screen.getAllByRole("button", { name: enTerminals.copyCommand });
      expect(copies).toHaveLength(2);
      for (const copy of copies) fireEvent.click(copy);
      await waitFor(() => expect(writeText).toHaveBeenCalledTimes(2));
      expect(writeText).toHaveBeenCalledWith(command);
      expect(screen.getAllByRole("region", { name: enTerminals.commandLabel })).toHaveLength(2);
      fireEvent.click(screen.getByRole("button", { name: enTerminals.run }));
      await waitFor(() =>
        expect(session.current.openTicket).toHaveBeenCalledWith({
          cliDeviceId: "node-1",
          ticket: "ticket",
          typedCommand: command,
        }),
      );
      Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
      fireEvent.click(copies[1] as HTMLElement);
      await waitFor(() => expect(toast.error).toHaveBeenCalledWith(errorsEn.couldNotCopy));
    },
  );

  it("says why Run is off on a node with browser terminals off, and opens nothing", async () => {
    stubPhone(false);
    setSession({ tabs: [], activeLocalId: null });
    useUiPreferences.getState().setTerminalMaximized(false);
    queue.command = "echo a";
    queue.terminalsOff = true;
    queue.run.mockReset();
    await renderPage(false);
    await screen.findByText(enTerminals.queuedTerminalsOff);
    const run = screen.getByRole("button", { name: enTerminals.run }) as HTMLButtonElement;
    expect(run.disabled).toBe(true);
    fireEvent.click(run);
    expect(queue.run).not.toHaveBeenCalled();
    expect(session.current.openTicket).not.toHaveBeenCalled();
    queue.terminalsOff = false;
  });

  it("opens no tab and shows why when the server refuses the run", async () => {
    stubPhone(false);
    setSession({ tabs: [], activeLocalId: null });
    useUiPreferences.getState().setTerminalMaximized(false);
    queue.command = "echo a";
    queue.run.mockRejectedValue({ data: { reason: "browser_terminals_off" } });
    await renderPage(false);
    fireEvent.click(await screen.findByRole("button", { name: enTerminals.run }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(enDashboard.refusals.browser_terminals_off),
    );
    expect(session.current.openTicket).not.toHaveBeenCalled();
    // Still waiting: the list keeps it.
    expect(screen.getByRole("button", { name: enTerminals.run })).toBeDefined();
  });
});
