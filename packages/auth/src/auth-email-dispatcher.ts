/**
 * A bounded, tracked queue for the fire-and-forget auth mails (verification
 * and password reset; the awaited 2FA code is not routed through it).
 *
 * Better Auth hands the mail callbacks an answer that must not depend on SMTP
 * latency, so the delivery is started without being awaited. A bare
 * `void Promise.resolve().then(...)` keeps that work in a microtask nobody
 * owns: unbounded concurrency, and nothing for a shutdown to wait on, so a
 * rolling deploy or SIGTERM can drop a queued mail. This dispatcher keeps the
 * not-awaited response semantics but makes the work visible:
 *
 * - `enqueue` schedules the pump on a macrotask (`setTimeout(..., 0)`,
 *   coalesced: tasks enqueued in one turn share one pump), so a task never
 *   starts synchronously nor on a microtask flush, and callers that want to
 *   observe the queue can act in between;
 * - at most `concurrency` tasks run at a time; the rest wait in line;
 * - the queue is bounded: when `active + queued` would exceed
 *   `concurrency + maxQueue`, or after `drain()` began (the dispatcher is
 *   closed), the task is dropped, `enqueue` returns `false` and the failure is
 *   logged by class only. The caller's answer is unaffected either way; for a
 *   full queue the person simply asks for the mail again;
 * - a task that throws or rejects is reported to `onError` and the pump moves
 *   on — no unhandled rejection, no stall;
 * - `drain()` marks the dispatcher closed (late arrivals are refused), then
 *   resolves once the queue is empty and every active task settled. It never
 *   rejects, and calling it again returns the same promise.
 *
 * The shutdown waits on `drainAuthEmails` (apps/server shutdown wiring) while
 * the database is still up, so queued mails keep their locale read and reset
 * links stay recorded as mailed.
 */

/** The unit of mail work: starts the delivery and resolves when it settled. */
export type AuthEmailTask = () => Promise<void>;

export type AuthEmailDispatcherOptions = {
  /** How many mails may be in flight at once. */
  concurrency?: number;
  /** How many mails may wait beyond the ones in flight. */
  maxQueue?: number;
  /** Called with a task's rejection, sanitized by the task itself. Never awaited. */
  onError?: (error: unknown) => void;
};

export interface AuthEmailDispatcher {
  /** Schedules `task`; `false` means it was dropped (queue full or draining). */
  enqueue(task: AuthEmailTask): boolean;
  /** Stops admitting mail and resolves once queued and active work settled. */
  drain(): Promise<void>;
}

/** Static module-level failure (queue full, closed): no task, so nothing else to say. */
function logDropped(): void {
  console.error("[auth] auth email dropped: the dispatcher is full or draining");
}

export function createAuthEmailDispatcher(
  options: AuthEmailDispatcherOptions = {},
): AuthEmailDispatcher {
  const concurrency = Math.max(1, options.concurrency ?? 4);
  const maxQueue = Math.max(0, options.maxQueue ?? 64);
  const onError = options.onError;

  let queued: AuthEmailTask[] = [];
  let active = 0;
  let pumpScheduled = false;
  let closed = false;
  let drained: Promise<void> | null = null;
  let settleDrain: (() => void) | null = null;

  const capacity = concurrency + maxQueue;

  function settleIfIdle(): void {
    if (closed && active === 0 && queued.length === 0) {
      const settle = settleDrain;
      settleDrain = null;
      settle?.();
    }
  }

  function pump(): void {
    pumpScheduled = false;
    while (active < concurrency) {
      const task = queued.shift();
      if (!task) break;
      active += 1;
      void Promise.resolve()
        .then(task)
        .catch((error: unknown) => {
          // A misbehaving handler must not turn the task's failure into an
          // unhandled rejection of this (voided) chain.
          try {
            onError?.(error);
          } catch {
            // Nothing sensible left to do; the pump continues.
          }
        })
        .finally(() => {
          active -= 1;
          if (!pumpScheduled && queued.length > 0) {
            pumpScheduled = true;
            setTimeout(pump, 0);
          }
          settleIfIdle();
        });
    }
  }

  function schedulePump(): void {
    if (pumpScheduled) return;
    pumpScheduled = true;
    setTimeout(pump, 0);
  }

  return {
    enqueue(task: AuthEmailTask): boolean {
      if (closed || active + queued.length >= capacity) {
        logDropped();
        return false;
      }
      queued.push(task);
      schedulePump();
      return true;
    },
    drain(): Promise<void> {
      // Idempotent: every call returns the same promise, settled or pending.
      if (!drained) {
        closed = true;
        drained = new Promise<void>((resolve) => {
          settleDrain = resolve;
        });
        settleIfIdle();
      }
      return drained;
    },
  };
}

/**
 * The process-wide dispatcher for the auth mails (verification and password
 * reset). Bounded, so a burst of sign-ups or reset requests cannot open
 * unbounded SMTP work, and drainable, so shutdown waits for it.
 */
export const authEmailDispatcher = createAuthEmailDispatcher();

/** The shutdown's handle: waits for every queued and in-flight auth mail. */
export function drainAuthEmails(): Promise<void> {
  return authEmailDispatcher.drain();
}
