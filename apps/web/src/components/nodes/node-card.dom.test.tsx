// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options && "count" in options ? `${key}:${String(options.count)}` : key,
    i18n: { language: "en-US" },
  }),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <a href="/node" className={className}>
      {children}
    </a>
  ),
}));

import { NodeCard } from "./node-card";
import type { NodeSummary } from "./node-types";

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
    labels: ["gpu"],
    hardwareKind: "discrete",
    liveFreeMemoryGb: 12.5,
    usableMemoryGb: 64,
    reservedNowMemoryGb: 0,
    runningInstances: 1,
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

describe("NodeCard", () => {
  it("shows status and trust as text, never colour alone", () => {
    render(<NodeCard node={node()} lang="en-US" />);
    expect(screen.getByText("dashboard:nodes.status.online")).toBeTruthy();
    expect(screen.getByText("dashboard:nodes.trust.full")).toBeTruthy();
    expect(screen.getByText("12.5 GB")).toBeTruthy();
    expect(screen.getByText("gpu")).toBeTruthy();
  });

  it("flags a pending lower, a hold, a temporary node and what needs you", () => {
    render(
      <NodeCard
        node={node({
          trust: {
            reported: "FULL",
            effective: "RELAY",
            lowerPending: true,
            frozen: true,
            changedAt: null,
            changedBy: null,
          },
          hold: { at: "2026-10-06T10:00:00.000Z", note: null, profileId: null },
          removeAfterOfflineMs: 3_600_000,
          needsYou: 2,
        })}
        lang="en-US"
      />,
    );
    expect(screen.getByText("dashboard:nodes.trust.lowering")).toBeTruthy();
    expect(screen.getByText("dashboard:nodes.hold.badge")).toBeTruthy();
    expect(screen.getByText("dashboard:nodes.temporary.badge")).toBeTruthy();
    expect(screen.getByText("dashboard:nodes.card.needsYou:2")).toBeTruthy();
  });
});

it("shows why an update-only node needs an update and where to update it", () => {
  render(
    <NodeCard
      node={node({ relayAccess: "update_only", rejectedProtocolVersion: null })}
      lang="en-US"
    />,
  );
  expect(screen.getByText("dashboard:nodes.status.needsUpdate")).toBeTruthy();
  expect(screen.getByRole("status").textContent).toBe("dashboard:nodes.status.updateOnly");
});

it.each([
  ["ONLINE", "full", null, "4.0"],
  ["ONLINE", "full", null, null],
  ["OFFLINE", "full", null, null],
  ["OFFLINE", "full", "upgrade", "4.0"],
  ["ONLINE", "update_only", "needsUpdate", "4.0"],
] as const)(
  "node flags for %s / %s show %s",
  (connection, relayAccess, pill, rejectedProtocolVersion) => {
    render(
      <NodeCard node={node({ connection, relayAccess, rejectedProtocolVersion })} lang="en-US" />,
    );
    expect(Boolean(screen.queryByText("dashboard:nodes.status.needsUpdate"))).toBe(
      pill === "needsUpdate",
    );
    expect(Boolean(screen.queryByText("dashboard:nodes.status.upgrade"))).toBe(pill === "upgrade");
    expect(Boolean(screen.queryByRole("status"))).toBe(pill === "needsUpdate");
  },
);
