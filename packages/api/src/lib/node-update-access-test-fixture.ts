import type { NodeUpdateAccessRow } from "./node-update-access";

export const UPDATE_ACCESS_NOW = new Date("2026-11-03T12:00:00Z");
const liveRow: NodeUpdateAccessRow = {
  connection: "ONLINE",
  lastHeartbeatAt: UPDATE_ACCESS_NOW,
  protocolVersion: "4.0",
  rejectedProtocolVersion: null,
  rejectedAt: null,
};

export const UPDATE_ACCESS_CASES: {
  label: string;
  row: NodeUpdateAccessRow;
  access: "full" | "update_only" | null;
  updateOnly: boolean;
  live: boolean;
}[] = [
  { label: "another process", row: liveRow, access: null, updateOnly: false, live: true },
  {
    label: "durable update-only",
    row: { ...liveRow, rejectedProtocolVersion: "4.0" },
    access: null,
    updateOnly: true,
    live: true,
  },
  {
    label: "local FULL overrides marker",
    row: { ...liveRow, rejectedProtocolVersion: "4.0" },
    access: "full",
    updateOnly: false,
    live: true,
  },
  {
    label: "refused duplicate",
    row: { ...liveRow, rejectedProtocolVersion: "4.0", rejectedAt: UPDATE_ACCESS_NOW },
    access: null,
    updateOnly: false,
    live: true,
  },
  {
    label: "different rejected protocol",
    row: { ...liveRow, rejectedProtocolVersion: "3.0" },
    access: null,
    updateOnly: false,
    live: true,
  },
  {
    label: "stale ONLINE",
    row: { ...liveRow, rejectedProtocolVersion: "4.0", lastHeartbeatAt: new Date(0) },
    access: null,
    updateOnly: false,
    live: false,
  },
  {
    label: "offline marker",
    row: { ...liveRow, rejectedProtocolVersion: "4.0", connection: "OFFLINE" },
    access: null,
    updateOnly: false,
    live: false,
  },
  { label: "local update-only", row: liveRow, access: "update_only", updateOnly: true, live: true },
];
