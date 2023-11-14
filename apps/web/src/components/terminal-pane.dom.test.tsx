// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "@ws-model-proxy/ui/lib/toast";
import { createInstance } from "i18next";
import type { ComponentProps } from "react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TerminalSize } from "@/lib/terminal-writer";
import errorsEn from "@/locales/en-US/errors.json";
import en from "@/locales/en-US/terminals.json";
import errorsEs from "@/locales/es-MX/errors.json";
import es from "@/locales/es-MX/terminals.json";
import { TerminalPane } from "./terminal-pane";

const pane = vi.hoisted(() => ({
  selectionText: null as string | null,
  focusTerminal: vi.fn(),
}));
vi.mock("@/hooks/use-terminal-pane", () => ({
  useTerminalPane: () => ({
    containerRef: () => {},
    selectionText: pane.selectionText,
    focusTerminal: pane.focusTerminal,
    fontBadge: null,
  }),
}));
vi.mock("@ws-model-proxy/ui/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
beforeEach(() => {
  pane.selectionText = null;
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});
const command = "printf a\n\tprintf b";
async function mount(
  reason: "unsupported" | "typedFirst" | "unsafe" | "tooLarge",
  lang = "en-US",
  follow: TerminalSize | null = null,
) {
  const i18n = createInstance();
  await i18n.init({
    lng: lang,
    resources: {
      "en-US": { terminals: en, errors: errorsEn },
      "es-MX": { terminals: es, errors: errorsEs },
    },
  });
  const props: ComponentProps<typeof TerminalPane> = {
    localId: "a",
    active: true,
    tabId: null,
    label: "tab a",
    panelId: "panel-a",
    follow,
    selecting: false,
    onDoneSelecting: vi.fn(() => {
      pane.selectionText = null;
      view.rerender(tree());
    }),
    sendInput: vi.fn(),
    uploadImage: vi.fn(),
    pasteImage: vi.fn(),
    sendResize: vi.fn(),
    sizeUnavailable: vi.fn(),
    focusRequest: 0,
    currentSession: () => null,
    subscribeOutput: () => () => {},
    typedCommandNote: { command, reason },
    // As the sessions hook does: the tab's note is gone for good.
    dismissTypedCommandNote: vi.fn(() => {
      props.typedCommandNote = null;
      view.rerender(tree());
    }),
  };
  const tree = () => (
    <I18nextProvider i18n={i18n}>
      <TerminalPane {...props} />
    </I18nextProvider>
  );
  const view = render(tree());
  return {
    ...view,
    dismissed: props.dismissTypedCommandNote,
    selectText: () => {
      pane.selectionText = "shell output";
      view.rerender(tree());
    },
    update: (note: typeof props.typedCommandNote) => {
      props.typedCommandNote = note;
      view.rerender(tree());
    },
  };
}
it.each(["en-US", "es-MX"])(
  "%s: shows and copies each refusal with a focusable multi-line review",
  async (lang) => {
    const copy = lang === "en-US" ? en : es;
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    const view = await mount("unsupported", lang);
    for (const reason of ["unsupported", "typedFirst", "unsafe", "tooLarge"] as const) {
      view.update({ command, reason });
      expect(screen.getByRole("status").textContent).toBe(copy.typedCommandReason[reason]);
      const region = screen.getByRole("region", { name: copy.commandLabel });
      expect(region.querySelector("code")?.textContent).toBe(command);
      expect(region.tabIndex).toBe(0);
      expect(region.className).toContain("overflow-x-auto");
      expect(region.className).toContain("overflow-y-auto");
      expect(screen.getByText(lang === "en-US" ? "2 lines" : "2 líneas")).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: copy.copyCommand }));
      await waitFor(() => expect(writeText).toHaveBeenCalledWith(command));
    }
    fireEvent.click(screen.getByRole("button", { name: copy.dismiss }));
    expect(screen.queryByRole("status")).toBeNull();
    expect(view.dismissed).toHaveBeenCalledWith("a");
  },
);
it.each(["missing", "rejected"])("shows manual-copy help when clipboard is %s", async (failure) => {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value:
      failure === "missing"
        ? undefined
        : { writeText: vi.fn().mockRejectedValue(new Error("blocked")) },
  });
  await mount("unsafe");
  fireEvent.click(screen.getByRole("button", { name: en.copyCommand }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith(errorsEn.couldNotCopy));
});

it("returns focus to xterm when dismissing the command note", async () => {
  const terminal = document.body.appendChild(document.createElement("textarea"));
  pane.focusTerminal.mockImplementation(() => terminal.focus());
  try {
    await mount("unsupported");
    const dismiss = screen.getByRole("button", { name: en.dismiss });
    dismiss.focus();
    expect(document.activeElement).toBe(dismiss);
    fireEvent.click(dismiss);
    expect(screen.queryByRole("status")).toBeNull();
    expect(document.activeElement).toBe(terminal);
    expect(pane.focusTerminal).toHaveBeenCalledTimes(1);
  } finally {
    terminal.remove();
    pane.focusTerminal.mockReset();
  }
});

it("hides the command note during Select text and restores it afterward", async () => {
  const note = { command, reason: "unsupported" as const };
  const view = await mount(note.reason);
  expect(screen.getByRole("status")).toBeTruthy();
  pane.selectionText = "shell output";
  view.update(note);
  expect(screen.getByRole("status").textContent).not.toContain(en.typedCommandReason.unsupported);
  expect(screen.queryByRole("button", { name: en.copyCommand })).toBeNull();
  expect(screen.getByRole("button", { name: en.selectText.done })).toBeTruthy();
  pane.selectionText = null;
  view.update(note);
  expect(screen.getByRole("status")).toBeTruthy();
  expect(screen.getByRole("button", { name: en.copyCommand })).toBeTruthy();
});

it.each(["copy", "review"])(
  "returns focus to xterm when automatic typing removes the focused %s control",
  async (control) => {
    const terminal = document.body.appendChild(document.createElement("textarea"));
    pane.focusTerminal.mockImplementation(() => terminal.focus());
    try {
      const view = await mount("unsupported");
      const focused =
        control === "copy"
          ? screen.getByRole("button", { name: en.copyCommand })
          : screen.getByRole("region", { name: en.commandLabel });
      focused.focus();
      expect(document.activeElement).toBe(focused);
      // Safe paste became available: the session clears the waiting note after typing.
      view.update(null);
      expect(screen.queryByRole("status")).toBeNull();
      expect(document.activeElement).toBe(terminal);
      expect(pane.focusTerminal).toHaveBeenCalledTimes(1);
    } finally {
      terminal.remove();
      pane.focusTerminal.mockReset();
    }
  },
);

it("keeps focus outside the note when automatic typing removes it", async () => {
  const outside = document.body.appendChild(document.createElement("button"));
  try {
    const view = await mount("unsupported");
    outside.focus();
    view.update(null);
    expect(document.activeElement).toBe(outside);
    expect(pane.focusTerminal).not.toHaveBeenCalled();
  } finally {
    outside.remove();
  }
});

it("keeps a dismissed command note dismissed after Select text and Done", async () => {
  const view = await mount("unsupported");
  fireEvent.click(screen.getByRole("button", { name: en.dismiss }));
  expect(screen.queryByRole("status")).toBeNull();
  view.selectText();
  fireEvent.click(screen.getByRole("button", { name: en.selectText.done }));
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.queryByRole("button", { name: en.copyCommand })).toBeNull();
});

// The pane sits inside the shell <main> scroller (restored, the terminals page scrolls below the
// terminal), so its boxes chain vertical scroll like any other nested box. None is a standalone
// viewport pane: the `data-overscroll-pane` marker would silence G12 without changing behaviour.
it("blocks no vertical scroll chaining in any of its boxes", async () => {
  const view = await mount("unsupported", "en-US", { cols: 80, rows: 24 });
  const barrier = (element: Element | null) =>
    element instanceof HTMLElement &&
    /(?:^|\s)overscroll-(?:y-)?(?:contain|none)(?:\s|$)/.test(element.className);
  const marked = document.querySelector("[data-overscroll-pane]");
  expect(marked).toBeNull();
  // Following: the two-axis box keeps horizontal containment only.
  const follow = view.container.querySelector("#panel-a > div");
  expect(follow?.className).toContain("overflow-x-auto");
  expect(follow?.className).toContain("overflow-y-auto");
  expect(follow?.className).toContain("overscroll-x-contain");
  expect(barrier(follow)).toBe(false);
  // The command note, then the Select text scroller.
  const note = screen.getByRole("status").parentElement;
  expect(note?.className).toContain("overflow-y-auto");
  expect(barrier(note)).toBe(false);
  view.selectText();
  const region = screen.getByRole("region", { name: en.selectText.label });
  expect(region.className).toContain("overflow-y-auto");
  expect(barrier(region)).toBe(false);
});
