import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  POSTGRES_NOTIFICATION_LISTENER_CLOSE_TIMEOUT_MS,
  PostgresNotificationListener,
} from "./postgres-notifications";

type FakeClientRecord = {
  emitter: EventEmitter;
  connect: ReturnType<typeof vi.fn>;
  query: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
  destroy: ReturnType<typeof vi.fn>;
};

const { clients } = vi.hoisted(() => ({
  clients: [] as FakeClientRecord[],
}));

// No socket opens: the listener's Client is an EventEmitter double whose end()
// the test controls and whose connection stream records destroy().
vi.mock("pg", () => ({
  Client: class extends EventEmitter {
    readonly connect = vi.fn(async () => undefined);
    readonly query = vi.fn(async () => ({ rows: [] }));
    readonly end = vi.fn<() => Promise<void>>(async () => undefined);
    readonly connection = { stream: { destroy: vi.fn() } };
    constructor() {
      super();
      clients.push({
        emitter: this,
        connect: this.connect,
        query: this.query,
        end: this.end,
        destroy: this.connection.stream.destroy,
      });
    }
  },
}));

afterEach(() => {
  vi.useRealTimers();
  clients.length = 0;
});

describe("PostgresNotificationListener", () => {
  it("ends gracefully without destroying the socket or leaving a timer", async () => {
    vi.useFakeTimers();
    const listener = new PostgresNotificationListener("postgresql://localhost/test");
    const client = clients[0]!;
    client.end.mockResolvedValue(undefined);
    await listener.close();
    expect(client.end).toHaveBeenCalledOnce();
    expect(client.destroy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("destroys the socket when end() stalls past the close bound", async () => {
    vi.useFakeTimers();
    const listener = new PostgresNotificationListener("postgresql://localhost/test");
    const client = clients[0]!;
    client.end.mockReturnValue(new Promise<void>(() => undefined));
    let settled = false;
    const closing = listener.close().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(POSTGRES_NOTIFICATION_LISTENER_CLOSE_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    expect(client.destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await closing;
    expect(client.destroy).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("treats a rejected end() as closed without destroying", async () => {
    vi.useFakeTimers();
    const listener = new PostgresNotificationListener("postgresql://localhost/test");
    const client = clients[0]!;
    client.end.mockRejectedValue(new Error("already ended"));
    await expect(listener.close()).resolves.toBeUndefined();
    expect(client.destroy).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps an error handler attached between wait calls and surfaces the error on next wait", async () => {
    const listener = new PostgresNotificationListener(
      "postgresql://unused",
      "wsmp_node_revocation",
    );
    await listener.connect();
    const client = clients[0]!;

    expect(client.emitter.listenerCount("error")).toBeGreaterThan(0);
    const boom = new Error("connection reset by peer");
    expect(() => client.emitter.emit("error", boom)).not.toThrow();

    await expect(listener.wait(500)).rejects.toThrow("connection reset by peer");
    await listener.close();
  });

  it("buffers burst notifications arriving between waits without dropping them", async () => {
    const listener = new PostgresNotificationListener(
      "postgresql://unused",
      "wsmp_node_revocation",
    );
    await listener.connect();
    const client = clients[0]!;

    client.emitter.emit("notification", { channel: "wsmp_node_revocation", payload: "cred-1" });
    client.emitter.emit("notification", { channel: "wsmp_node_revocation", payload: "cred-2" });
    client.emitter.emit("notification", { channel: "other_channel", payload: "ignored" });

    expect(await listener.wait(500)).toBe("cred-1");
    expect(await listener.wait(500)).toBe("cred-2");
    await listener.close();
  });

  it("resolves a pending wait cleanly and deduplicates concurrent close calls", async () => {
    const listener = new PostgresNotificationListener(
      "postgresql://unused",
      "wsmp_node_revocation",
    );
    await listener.connect();
    const client = clients[0]!;

    const waiting = listener.wait(60_000);
    await Promise.all([listener.close(), listener.close()]);
    expect(await waiting).toBeNull();
    expect(client.end).toHaveBeenCalledTimes(1);
  });
});
