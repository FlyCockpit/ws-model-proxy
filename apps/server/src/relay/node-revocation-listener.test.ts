import { describe, expect, it, vi } from "vitest";
import {
  type RevocationNotificationConnection,
  startNodeRevocationListener,
} from "./node-revocation-listener.js";

describe("startNodeRevocationListener (agy SM-08)", () => {
  it("dispatches credential revocations, reconnects after errors, and stops cleanly", async () => {
    const received: string[] = [];
    let attempt = 0;
    let closeCount = 0;

    const createConnection = (): RevocationNotificationConnection => {
      attempt += 1;
      const myAttempt = attempt;
      let served = false;
      return {
        connect: async () => undefined,
        wait: async () => {
          if (myAttempt === 1) {
            if (!served) {
              served = true;
              return "cred-1";
            }
            throw new Error("connection lost");
          }
          if (!served) {
            served = true;
            return "cred-2";
          }
          return new Promise<null>(() => undefined);
        },
        close: async () => {
          closeCount += 1;
        },
      };
    };

    let resolveSecond!: () => void;
    const secondSeen = new Promise<void>((resolve) => {
      resolveSecond = resolve;
    });

    const stop = startNodeRevocationListener({
      connectionString: "postgresql://unused",
      createConnection,
      reconnectBackoffMs: 5,
      onRevokedCredential: async (id) => {
        received.push(id);
        if (id === "cred-2") resolveSecond();
      },
    });

    await secondSeen;
    await stop();

    expect(received).toEqual(["cred-1", "cred-2"]);
    expect(attempt).toBe(2);
    expect(closeCount).toBeGreaterThanOrEqual(2);
  });

  it("logs only error class and never crashes on handler rejection", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    let resolveHandled!: () => void;
    const handled = new Promise<void>((resolve) => {
      resolveHandled = resolve;
    });
    let sent = false;
    const stop = startNodeRevocationListener({
      connectionString: "postgresql://secret-user:secret-pass@db/prod",
      createConnection: () => ({
        connect: async () => undefined,
        wait: async () => {
          if (!sent) {
            sent = true;
            return "cred-fail";
          }
          return new Promise<null>(() => undefined);
        },
        close: async () => undefined,
      }),
      onRevokedCredential: async () => {
        resolveHandled();
        throw new TypeError("sensitive secret-pass detail");
      },
    });
    await handled;
    await stop();
    expect(errSpy).toHaveBeenCalledWith("[relay] revocation disconnect failed", "TypeError");
    errSpy.mockRestore();
  });
});
