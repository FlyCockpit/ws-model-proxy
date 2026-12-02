// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key}:${Object.values(options).map(String).join(",")}` : key,
    i18n: { language: "en-US" },
  }),
}));

import type { NodeSummary } from "./nodes/node-types";
import { TerminalNodeRow } from "./terminal-node-row";

afterEach(cleanup);

function node(overrides: Partial<NodeSummary> = {}): NodeSummary {
  return {
    id: "node-1",
    slug: "box",
    name: null,
    connection: "ONLINE",
    lastHeartbeatAt: null,
    version: "0.4.0",
    rejectedProtocolVersion: null,
    trust: {
      reported: "FULL",
      effective: "FULL",
      lowerPending: false,
      frozen: false,
      changedAt: null,
      changedBy: null,
    },
    labels: [],
    hardwareKind: "discrete",
    liveFreeMemoryGb: null,
    usableMemoryGb: 16,
    reservedNowMemoryGb: 0,
    runningInstances: 0,
    alwaysOnRuntimes: 0,
    needsYou: 0,
    hold: null,
    removeAfterOfflineMs: null,
    hostname: null,
    fabrics: [],
    gpus: [],
    secretNames: [],
    terminalShells: [],
    ...overrides,
  };
}

function row(summary: NodeSummary) {
  const onOpen = vi.fn();
  render(<TerminalNodeRow node={summary} ready busy={false} opening={false} onOpen={onOpen} />);
  return onOpen;
}

describe("TerminalNodeRow", () => {
  it("offers no picker on a node that names no shells and opens its default", () => {
    const onOpen = row(node());
    expect(screen.queryByRole("combobox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "terminals:open" }));
    expect(onOpen).toHaveBeenCalledWith(undefined);
  });

  it("says browser terminals are off and opens nothing there", () => {
    const onOpen = row(node({ browserTerminalsOff: true, terminalShells: ["pwsh", "cmd"] }));
    expect(screen.getByText("terminals:terminalsOff")).toBeDefined();
    expect((screen.getByRole("combobox") as HTMLSelectElement).disabled).toBe(true);
    const open = screen.getByRole("button", { name: "terminals:open" }) as HTMLButtonElement;
    expect(open.disabled).toBe(true);
    fireEvent.click(open);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("starts on the node's default shell and sends only a different choice", () => {
    const onOpen = row(node({ terminalShells: ["pwsh", "cmd", "wsl:Ubuntu"] }));
    const picker = screen.getByRole("combobox", { name: "terminals:shell.label:box" });
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      "terminals:shell.default:terminals:shell.pwsh",
      "terminals:shell.cmd",
      "terminals:shell.wsl:Ubuntu",
    ]);
    const open = screen.getByRole("button", { name: "terminals:open" });
    fireEvent.click(open);
    expect(onOpen).toHaveBeenLastCalledWith(undefined);
    fireEvent.change(picker, { target: { value: "wsl:Ubuntu" } });
    fireEvent.click(open);
    expect(onOpen).toHaveBeenLastCalledWith("wsl:Ubuntu");
    fireEvent.change(picker, { target: { value: "pwsh" } });
    fireEvent.click(open);
    expect(onOpen).toHaveBeenLastCalledWith(undefined);
  });

  it("disables the picker and the button on a Relay-only node", () => {
    row(
      node({
        terminalShells: ["pwsh", "cmd"],
        trust: {
          reported: "RELAY",
          effective: "RELAY",
          lowerPending: false,
          frozen: true,
          changedAt: null,
          changedBy: null,
        },
      }),
    );
    expect(screen.getByRole("combobox")).toHaveProperty("disabled", true);
    expect(screen.getByRole("button")).toHaveProperty("disabled", true);
    expect(screen.getByText("terminals:relayOnly")).toBeTruthy();
  });
});

describe("TerminalNodeRow reorder handle", () => {
  const reorder = (onStep: (delta: -1 | 1) => void) => ({
    rowRef: () => undefined,
    handleId: "handle-node-1",
    handleProps: {
      onPointerDown: vi.fn(),
      onPointerMove: vi.fn(),
      onPointerUp: vi.fn(),
      onPointerCancel: vi.fn(),
      onLostPointerCapture: vi.fn(),
    },
    onStep,
    dragging: false,
    dropMark: null,
  });

  it("shows no handle without reorder", () => {
    render(<TerminalNodeRow node={node()} ready busy={false} opening={false} onOpen={vi.fn()} />);
    expect(screen.queryByRole("button", { name: /terminals:order.moveNode/ })).toBeNull();
  });

  it("moves the row with the up and down arrows on its handle", () => {
    const onStep = vi.fn();
    render(
      <TerminalNodeRow
        node={node()}
        ready
        busy={false}
        opening={false}
        onOpen={vi.fn()}
        reorder={reorder(onStep)}
      />,
    );
    const handle = screen.getByRole("button", { name: "terminals:order.moveNode:box" });
    expect(handle.id).toBe("handle-node-1");
    fireEvent.keyDown(handle, { key: "ArrowDown" });
    fireEvent.keyDown(handle, { key: "ArrowUp" });
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(onStep.mock.calls).toEqual([[1], [-1]]);
  });
});
