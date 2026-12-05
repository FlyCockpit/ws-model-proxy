import { createRouterClient } from "@orpc/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockDeep, mockReset } from "vitest-mock-extended";
import type { PrismaClient } from "../../../db/prisma/generated/client";
import { TEST_NODE_FEATURES } from "../lib/node-features-test-fixture";

vi.mock("@ws-model-proxy/db", () => ({
  default: mockDeep<PrismaClient>(),
  Prisma: { DbNull: "DbNull" },
}));
vi.mock("@ws-model-proxy/db/node-security", () => ({ credentialDigest: vi.fn() }));
// The queued-command notice pulls in the mailer; without SMTP it sends nothing.
vi.mock("@ws-model-proxy/env/shared", () => ({ env: {} }));
vi.mock("@ws-model-proxy/env/server", () => ({ env: {} }));
vi.mock("@ws-model-proxy/auth", () => ({ auth: { api: {} } }));
vi.mock("@ws-model-proxy/auth/force-two-factor-policy", () => ({
  isForceTwoFactorRequired: vi.fn(async () => false),
}));

import prisma from "@ws-model-proxy/db";
import type { CallerAuth } from "../contracts/auth-context";
import type { NodeRelayServices } from "../lib/node-relay-services";
import { UPDATE_ACCESS_CASES, UPDATE_ACCESS_NOW } from "../lib/node-update-access-test-fixture";
import { nodesRouter } from "../routers/nodes";
import { contextFor, FULL_AGENT, OWNER, PERSON, READ_AGENT } from "./lane-b-test-helpers";

const db = vi.mocked(prisma, true);
const SECRET = "hf_very_secret_value";

function node(overrides: Record<string, unknown> = {}) {
  return {
    id: "node-1",
    connection: "ONLINE",
    trust: "FULL",
    trustChangedAt: null,
    trustLowerRequestedAt: null,
    ...overrides,
  };
}

const client = (auth: CallerAuth, services?: NodeRelayServices) =>
  createRouterClient(nodesRouter, { context: contextFor(auth, services) });

beforeEach(() => mockReset(db));

describe("nodes.secrets", () => {
  it("refuses update-only secret writes before passing the value to the relay", async () => {
    const writeSecrets = vi.fn();
    db.node.findFirst.mockResolvedValueOnce(node({ rejectedProtocolVersion: "4.0" }) as never);
    await expect(
      client(FULL_AGENT, { writeSecrets, relayAccess: () => "update_only" }).secrets.set({
        nodeId: "node-1",
        name: "WSMP_SECRET_TOKEN",
        value: SECRET,
      }),
    ).rejects.toMatchObject({
      data: { reason: "upgrade_wsmp" },
      message: expect.stringContaining("Nodes page"),
    });
    expect(writeSecrets).not.toHaveBeenCalled();
  });

  it("sends the value to the node and audits the name only", async () => {
    const writeSecrets = vi.fn<NonNullable<NodeRelayServices["writeSecrets"]>>(async () => [
      { name: "WSMP_SECRET_HF", status: "set", updatedAt: "2026-10-06T10:00:00.000Z" },
    ]);
    db.node.findFirst.mockResolvedValueOnce(node({ rejectedProtocolVersion: "4.0" }) as never);
    const out = await client(FULL_AGENT, { writeSecrets, relayAccess: () => "full" }).secrets.set({
      nodeId: "node-1",
      name: "WSMP_SECRET_HF",
      value: SECRET,
    });
    expect(out).toEqual({ name: "WSMP_SECRET_HF", updatedAt: "2026-10-06T10:00:00.000Z" });
    expect(writeSecrets).toHaveBeenCalledWith({
      nodeId: "node-1",
      // The relay checks the node is this user's before the value leaves.
      userId: OWNER,
      set: [{ name: "WSMP_SECRET_HF", value: SECRET }],
      delete: [],
    });
    const audit = db.nodeAuditEvent.create.mock.calls[0]?.[0]?.data;
    expect(audit).toMatchObject({ subject: "secret:set:WSMP_SECRET_HF", actor: "AGENT" });
    expect(JSON.stringify(audit)).not.toContain(SECRET);
    expect(JSON.stringify(out)).not.toContain(SECRET);
  });

  it.each([undefined, "standard", "isolated"])(
    "lists and removes secret names with stored legacy policy %s",
    async (agentCommands) => {
      const features = {
        ...TEST_NODE_FEATURES,
        operatorTerminals: true,
        files: { roots: null, asRoot: false, source: "disabled" },
        mediaExpand: true,
        liveStt: true,
        secrets: [{ name: "WSMP_SECRET_OLD", updatedAt: "2026-10-01T00:00:00.000Z" }],
        ...(agentCommands === undefined ? {} : { agentCommands }),
      };
      const writeSecrets = vi.fn<NonNullable<NodeRelayServices["writeSecrets"]>>(async () => [
        { name: "WSMP_SECRET_HF", status: "set", updatedAt: "2026-10-06T10:00:00.000Z" },
      ]);
      db.node.findFirst
        .mockResolvedValueOnce(node() as never)
        .mockResolvedValueOnce({ features } as never);
      await client(FULL_AGENT, { writeSecrets }).secrets.set({
        nodeId: "node-1",
        name: "WSMP_SECRET_HF",
        value: SECRET,
      });
      const written = db.node.updateMany.mock.calls[0]?.[0];
      expect(written?.where).toEqual({
        id: "node-1",
        userId: OWNER,
        features: { equals: features },
      });
      expect(written?.data.featuresAt).toBeInstanceOf(Date);
      expect(written?.data.features).not.toHaveProperty("agentCommands");
      expect((written?.data.features as typeof features | undefined)?.secrets).toEqual([
        { name: "WSMP_SECRET_HF", updatedAt: "2026-10-06T10:00:00.000Z" },
        { name: "WSMP_SECRET_OLD", updatedAt: "2026-10-01T00:00:00.000Z" },
      ]);
      expect(JSON.stringify(written)).not.toContain(SECRET);

      const deleteSecrets = vi.fn<NonNullable<NodeRelayServices["writeSecrets"]>>(async () => [
        { name: "WSMP_SECRET_OLD", status: "deleted" },
      ]);
      db.node.findFirst
        .mockResolvedValueOnce(node() as never)
        .mockResolvedValueOnce({ features } as never);
      await client(FULL_AGENT, { writeSecrets: deleteSecrets }).secrets.delete({
        nodeId: "node-1",
        name: "WSMP_SECRET_OLD",
      });
      const removed = db.node.updateMany.mock.calls[1]?.[0];
      expect((removed?.data.features as typeof features | undefined)?.secrets).toEqual([]);
      expect(removed?.data.features).not.toHaveProperty("agentCommands");
    },
  );

  it("logs (node id and reason, no values) when the stored features cannot be read", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const writeSecrets = vi.fn<NonNullable<NodeRelayServices["writeSecrets"]>>(async () => [
      { name: "WSMP_SECRET_HF", status: "set", updatedAt: "2026-10-06T10:00:00.000Z" },
    ]);
    db.node.findFirst
      .mockResolvedValueOnce(node() as never)
      .mockResolvedValueOnce({ features: { secrets: "WSMP_SECRET_LEAK" } } as never);
    const out = await client(FULL_AGENT, { writeSecrets }).secrets.set({
      nodeId: "node-1",
      name: "WSMP_SECRET_HF",
      value: SECRET,
    });
    expect(out.name).toBe("WSMP_SECRET_HF");
    expect(db.node.updateMany).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    const line = String(warn.mock.calls[0]?.[0]);
    expect(line).toMatch(/^\[nodes\.secrets\] secret name list not updated for node node-1: /);
    expect(line).toContain("stored features unreadable");
    expect(line).not.toContain(SECRET);
    expect(line).not.toContain("WSMP_SECRET_LEAK");
    expect(line).not.toContain("WSMP_SECRET_HF");

    warn.mockClear();
    db.node.findFirst
      .mockResolvedValueOnce(node() as never)
      .mockResolvedValueOnce({ features: null } as never);
    await client(FULL_AGENT, { writeSecrets }).secrets.set({
      nodeId: "node-1",
      name: "WSMP_SECRET_HF",
      value: SECRET,
    });
    expect(warn.mock.calls[0]?.[0]).toBe(
      "[nodes.secrets] secret name list not updated for node node-1: no features reported yet",
    );
    warn.mockRestore();
  });

  it("refuses a Relay-only node (secret_needs_node) without sending anything", async () => {
    const writeSecrets = vi.fn();
    db.node.findFirst.mockResolvedValueOnce(node({ trust: "RELAY" }) as never);
    await expect(
      client(PERSON, { writeSecrets }).secrets.set({
        nodeId: "node-1",
        name: "WSMP_SECRET_HF",
        value: SECRET,
      }),
    ).rejects.toMatchObject({ data: { reason: "secret_needs_node" } });
    expect(writeSecrets).not.toHaveBeenCalled();
  });

  it("refuses an offline node (node_offline)", async () => {
    db.node.findFirst.mockResolvedValueOnce(node({ connection: "OFFLINE" }) as never);
    await expect(
      client(PERSON, { writeSecrets: vi.fn() }).secrets.delete({
        nodeId: "node-1",
        name: "WSMP_SECRET_HF",
      }),
    ).rejects.toMatchObject({ data: { reason: "node_offline" } });
  });

  it("refuses when the server has no relay hook yet, and never stores the value", async () => {
    db.node.findFirst.mockResolvedValueOnce(node() as never);
    await expect(
      client(PERSON).secrets.set({ nodeId: "node-1", name: "WSMP_SECRET_HF", value: SECRET }),
    ).rejects.toMatchObject({ data: { reason: "secret_needs_node" } });
    expect(db.nodeAuditEvent.create).not.toHaveBeenCalled();
    expect(db.node.update).not.toHaveBeenCalled();
    expect(db.node.updateMany).not.toHaveBeenCalled();
  });

  it("refuses a read-only agent before reading the node", async () => {
    await expect(
      client(READ_AGENT).secrets.set({ nodeId: "node-1", name: "WSMP_SECRET_HF", value: SECRET }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(db.node.findFirst).not.toHaveBeenCalled();
  });

  it("reports a node refusal without the value", async () => {
    db.node.findFirst.mockResolvedValueOnce(node() as never);
    const writeSecrets = vi.fn<NonNullable<NodeRelayServices["writeSecrets"]>>(async () => [
      { name: "WSMP_SECRET_HF", status: "refused", reason: "store_failed" },
    ]);
    const error = await client(PERSON, { writeSecrets })
      .secrets.set({ nodeId: "node-1", name: "WSMP_SECRET_HF", value: SECRET })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "CONFLICT" });
    expect(JSON.stringify(error)).not.toContain(SECRET);
  });

  it("never lets a relay error (which could carry the frame) reach the caller", async () => {
    db.node.findFirst.mockResolvedValueOnce(node() as never);
    const writeSecrets = vi.fn(async () => {
      throw new Error(`frame failed: ${SECRET}`);
    });
    const error = await client(PERSON, { writeSecrets })
      .secrets.set({ nodeId: "node-1", name: "WSMP_SECRET_HF", value: SECRET })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "BAD_GATEWAY" });
    expect(String(error)).not.toContain(SECRET);
    expect(JSON.stringify(error)).not.toContain(SECRET);
    expect((error as { cause?: unknown }).cause).toBeUndefined();
  });

  it("refuses an answer that names another secret", async () => {
    db.node.findFirst.mockResolvedValueOnce(node() as never);
    const writeSecrets = vi.fn<NonNullable<NodeRelayServices["writeSecrets"]>>(async () => [
      { name: "WSMP_SECRET_OTHER", status: "set" },
    ]);
    await expect(
      client(PERSON, { writeSecrets }).secrets.set({
        nodeId: "node-1",
        name: "WSMP_SECRET_HF",
        value: SECRET,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(db.nodeAuditEvent.create).not.toHaveBeenCalled();
  });
});

afterEach(() => vi.useRealTimers());

it.each(UPDATE_ACCESS_CASES)("secret access: $label", async ({ row, access, updateOnly, live }) => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(UPDATE_ACCESS_NOW);
  db.node.findFirst.mockResolvedValueOnce(node(row) as never);
  db.node.findFirst.mockResolvedValueOnce({ features: TEST_NODE_FEATURES } as never);
  const writeSecrets = vi.fn<NonNullable<NodeRelayServices["writeSecrets"]>>(async () => [
    { name: "WSMP_SECRET_TOKEN", status: "deleted" },
  ]);
  const result = client(FULL_AGENT, { writeSecrets, relayAccess: () => access }).secrets.delete({
    nodeId: "node-1",
    name: "WSMP_SECRET_TOKEN",
  });
  if (updateOnly || !live) {
    await expect(result).rejects.toMatchObject({
      data: { reason: updateOnly ? "upgrade_wsmp" : "node_offline" },
    });
    expect(writeSecrets).not.toHaveBeenCalled();
  } else {
    await expect(result).resolves.toEqual({ ok: true });
    expect(writeSecrets).toHaveBeenCalledOnce();
  }
});
