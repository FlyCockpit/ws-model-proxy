import { Client } from "pg";

/** When `Client.end()` waits on a stalled peer, destroy the socket after this bound. */
export const POSTGRES_NOTIFICATION_LISTENER_CLOSE_TIMEOUT_MS = 2_000;

/** Postgres NOTIFY channel carrying revoked node credential IDs across server replicas. */
export const NODE_REVOCATION_NOTIFY_CHANNEL = "wsmp_node_revocation";

/** Bound queued burst notifications so a stalled consumer cannot grow memory without limit. */
const MAX_QUEUED_NOTIFICATIONS = 1_024;

function destroyPgClientSocket(client: Client): void {
  // `@types/pg` declares `connection.stream`; a client that never connected
  // may not have created its socket yet, so stay defensive at runtime.
  client.connection?.stream?.destroy();
}

type PendingWait = {
  resolve: (payload: string | null) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class PostgresNotificationListener {
  readonly #client: Client;
  readonly #channel: string;
  readonly #queue: string[] = [];
  #pending: PendingWait | null = null;
  #error: Error | null = null;
  #closed = false;
  #closing: Promise<void> | null = null;

  readonly #onNotification = (message: { channel: string; payload?: string }) => {
    if (this.#closed || message.channel !== this.#channel) return;
    const payload = message.payload ?? "";
    if (this.#pending) {
      const waiter = this.#pending;
      this.#pending = null;
      clearTimeout(waiter.timer);
      waiter.resolve(payload);
      return;
    }
    if (this.#queue.length >= MAX_QUEUED_NOTIFICATIONS) {
      this.#queue.shift();
    }
    this.#queue.push(payload);
  };

  readonly #onError = (error: Error) => {
    if (this.#closed) return;
    this.#error ??= error;
    if (this.#pending) {
      const waiter = this.#pending;
      this.#pending = null;
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  };

  constructor(connectionString: string, channel = "wsmp_capacity") {
    if (!/^[a-z_][a-z0-9_]*$/i.test(channel)) throw new Error("Invalid PostgreSQL channel.");
    this.#client = new Client({ connectionString });
    this.#channel = channel;
    // Keep error and notification listeners installed for the full lifetime of the
    // dedicated pg.Client so an asynchronous socket reset between `wait()` calls
    // never turns into an unhandled EventEmitter error, and burst notifications
    // arriving during async consumer work are buffered instead of dropped.
    this.#client.on("error", this.#onError);
    this.#client.on("notification", this.#onNotification);
  }

  async connect() {
    await this.#client.connect();
    await this.#client.query(`LISTEN ${this.#channel}`);
  }

  async wait(timeoutMs: number): Promise<string | null> {
    if (this.#closed) return null;
    if (this.#queue.length > 0) {
      return this.#queue.shift() ?? null;
    }
    if (this.#error) {
      throw this.#error;
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.#pending?.timer === timer) {
          this.#pending = null;
          resolve(null);
        }
      }, timeoutMs);
      timer.unref();
      this.#pending = { resolve, reject, timer };
    });
  }

  async close(
    closeTimeoutMs: number = POSTGRES_NOTIFICATION_LISTENER_CLOSE_TIMEOUT_MS,
  ): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true;
    this.#queue.length = 0;
    if (this.#pending) {
      const waiter = this.#pending;
      this.#pending = null;
      clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
    this.#client.off("notification", this.#onNotification);
    this.#closing = (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const endSettled = this.#client.end().catch(() => undefined);
      try {
        const result = await Promise.race([
          endSettled.then(() => "done" as const),
          new Promise<"timeout">((resolve) => {
            timer = setTimeout(() => resolve("timeout"), closeTimeoutMs);
            timer.unref();
          }),
        ]);
        if (result === "timeout") destroyPgClientSocket(this.#client);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    })();
    return this.#closing;
  }
}
