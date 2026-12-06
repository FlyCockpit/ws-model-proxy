/**
 * Cross-replica listener for node credential revocations (`wsmp_node_revocation`).
 * Complements the heartbeat and periodic authority reconciliation in `RelaySessionManager`
 * so a revocation committed on another replica closes the live relay socket immediately.
 */
import { NODE_REVOCATION_NOTIFY_CHANNEL } from "@ws-model-proxy/api/lib/node-relay-services";
import { PostgresNotificationListener } from "@ws-model-proxy/db/postgres-notifications";

export interface RevocationNotificationConnection {
  connect(): Promise<void>;
  wait(timeoutMs: number): Promise<string | null>;
  close(): Promise<void>;
}

export type NodeRevocationListenerOptions = {
  connectionString: string;
  onRevokedCredential: (credentialId: string) => Promise<unknown>;
  createConnection?: () => RevocationNotificationConnection;
  waitSliceMs?: number;
  reconnectBackoffMs?: number;
};

function errorClass(error: unknown): string {
  return error instanceof Error ? (error.constructor?.name ?? "Error") : typeof error;
}

export function startNodeRevocationListener(
  options: NodeRevocationListenerOptions,
): () => Promise<void> {
  const createConnection =
    options.createConnection ??
    (() =>
      new PostgresNotificationListener(options.connectionString, NODE_REVOCATION_NOTIFY_CHANNEL));
  const waitSliceMs = options.waitSliceMs ?? 5_000;
  const reconnectBackoffMs = options.reconnectBackoffMs ?? 1_000;

  let stopped = false;
  let activeConnection: RevocationNotificationConnection | undefined;
  let activeClose: Promise<void> | undefined;
  let backoffTimer: ReturnType<typeof setTimeout> | undefined;
  let wakeBackoff: (() => void) | undefined;
  const stopWaiters = new Set<() => void>();

  const closeConnection = (connection: RevocationNotificationConnection | undefined) => {
    if (!connection) return Promise.resolve();
    if (activeConnection === connection) {
      activeClose ??= connection.close().catch(() => undefined);
      return activeClose;
    }
    return connection.close().catch(() => undefined);
  };

  /** Wait on `connection.wait` while letting shutdown abort without retaining reactions. */
  const waitOrStop = (connection: RevocationNotificationConnection): Promise<string | null> => {
    if (stopped) return Promise.resolve(null);
    return new Promise<string | null>((resolve, reject) => {
      let settled = false;
      const onStop = () => {
        if (settled) return;
        settled = true;
        stopWaiters.delete(onStop);
        resolve(null);
      };
      stopWaiters.add(onStop);
      connection.wait(waitSliceMs).then(
        (payload) => {
          if (settled) return;
          settled = true;
          stopWaiters.delete(onStop);
          resolve(payload);
        },
        (error) => {
          if (settled) return;
          settled = true;
          stopWaiters.delete(onStop);
          reject(error);
        },
      );
    });
  };

  const sleepBackoff = () =>
    new Promise<void>((resolve) => {
      if (stopped) {
        resolve();
        return;
      }
      const finish = () => {
        if (backoffTimer !== undefined) {
          clearTimeout(backoffTimer);
          backoffTimer = undefined;
        }
        wakeBackoff = undefined;
        resolve();
      };
      wakeBackoff = finish;
      backoffTimer = setTimeout(finish, reconnectBackoffMs);
      backoffTimer.unref();
    });

  const loop = (async () => {
    while (!stopped) {
      let connection: RevocationNotificationConnection | undefined;
      try {
        connection = createConnection();
        activeConnection = connection;
        activeClose = undefined;
        await connection.connect();
        while (!stopped) {
          const payload = await waitOrStop(connection);
          if (stopped || !payload) continue;
          try {
            await options.onRevokedCredential(payload);
          } catch (error) {
            console.error("[relay] revocation disconnect failed", errorClass(error));
          }
        }
      } catch (error) {
        if (!stopped) {
          console.error("[relay] revocation listener error", errorClass(error));
        }
      } finally {
        await closeConnection(connection);
        if (activeConnection === connection) {
          activeConnection = undefined;
          activeClose = undefined;
        }
      }
      if (!stopped) await sleepBackoff();
    }
  })();

  return async () => {
    stopped = true;
    for (const wake of [...stopWaiters]) wake();
    stopWaiters.clear();
    wakeBackoff?.();
    await closeConnection(activeConnection);
    await loop;
  };
}
