import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { createAuthEmailDispatcher } = await import("./auth-email-dispatcher");

/**
 * Drives the macrotask scheduler under fake timers and flushes the promise
 * jobs it scheduled (task bodies, their catches and finallys).
 */
async function runMacrotasks(): Promise<void> {
  // Advancing by 1ms, not 0: a pump scheduled from inside a fired pump's
  // microtask chain is not picked up by a later advance of exactly 0 in
  // @sinonjs/fake-timers. Timers and promise jobs are interleaved until both
  // are quiet.
  for (let i = 0; i < 100; i += 1) {
    if (vi.getTimerCount() > 0) await vi.advanceTimersByTimeAsync(1);
    await Promise.resolve();
  }
}

/** Returns a task whose promise the test resolves by hand. */
function deferred(): { promise: Promise<void>; release: () => void } {
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

describe("createAuthEmailDispatcher", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("does not start a task synchronously or on a microtask flush, only on a macrotask", async () => {
    const dispatcher = createAuthEmailDispatcher();
    let started = 0;
    expect(
      dispatcher.enqueue(async () => {
        started += 1;
      }),
    ).toBe(true);
    expect(started).toBe(0);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(started).toBe(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(started).toBe(1);
    await dispatcher.drain();
  });

  it("runs at most `concurrency` tasks at a time and keeps the queue moving as they settle", async () => {
    const dispatcher = createAuthEmailDispatcher({ concurrency: 2 });
    const first = deferred();
    const second = deferred();
    const third = deferred();
    let started = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    let finished = 0;
    const makeTask = (gate: { promise: Promise<void> }) => async () => {
      started += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        await gate.promise;
        finished += 1;
      } finally {
        inFlight -= 1;
      }
    };
    expect(dispatcher.enqueue(makeTask(first))).toBe(true);
    expect(dispatcher.enqueue(makeTask(second))).toBe(true);
    expect(dispatcher.enqueue(makeTask(third))).toBe(true);
    await runMacrotasks();
    // Only two tasks may start while both are still pending; task 3 stays queued.
    expect(started).toBe(2);
    expect(inFlight).toBe(2);
    expect(maxInFlight).toBe(2);
    expect(finished).toBe(0);
    first.release();
    await runMacrotasks();
    // Settling task 1 admits task 3 while task 2 is still in flight.
    expect(started).toBe(3);
    expect(inFlight).toBe(2);
    expect(maxInFlight).toBe(2);
    expect(finished).toBe(1);
    second.release();
    third.release();
    await runMacrotasks();
    expect(inFlight).toBe(0);
    expect(maxInFlight).toBe(2);
    expect(finished).toBe(3);
    await dispatcher.drain();
  });

  it("drops a task with false when active+queued would exceed concurrency+maxQueue", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const dispatcher = createAuthEmailDispatcher({ concurrency: 1, maxQueue: 2 });
    const gate = deferred();
    const makeTask = () => async () => {
      await gate.promise;
    };
    // One active + two queued = the full capacity of 3; the next is refused.
    expect(dispatcher.enqueue(makeTask())).toBe(true);
    expect(dispatcher.enqueue(makeTask())).toBe(true);
    expect(dispatcher.enqueue(makeTask())).toBe(true);
    expect(dispatcher.enqueue(makeTask())).toBe(false);
    expect(error).toHaveBeenCalledWith(
      "[auth] auth email dropped: the dispatcher is full or draining",
    );
    expect(error.mock.calls[0]?.join(" ")).not.toContain("secret");
    gate.release();
    await runMacrotasks();
    await dispatcher.drain();
  });

  it("a failing task reaches onError and does not stall the pump", async () => {
    const onError = vi.fn();
    const dispatcher = createAuthEmailDispatcher({ concurrency: 1, onError });
    const failure = new TypeError("smtp down");
    expect(dispatcher.enqueue(async () => Promise.reject(failure))).toBe(true);
    const started: string[] = [];
    expect(
      dispatcher.enqueue(async () => {
        started.push("second");
      }),
    ).toBe(true);
    await runMacrotasks();
    expect(onError).toHaveBeenCalledExactlyOnceWith(failure);
    expect(started).toEqual(["second"]);
    await dispatcher.drain();
  });

  it("a synchronously throwing task is caught like a rejection", async () => {
    const onError = vi.fn();
    const dispatcher = createAuthEmailDispatcher({ onError });
    dispatcher.enqueue(() => {
      throw new TypeError("sync throw");
    });
    await runMacrotasks();
    expect(onError).toHaveBeenCalledTimes(1);
    await dispatcher.drain();
  });

  it("drain waits for the queued and in-flight tasks and refuses late arrivals", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const dispatcher = createAuthEmailDispatcher({ concurrency: 1 });
    const gate = deferred();
    let finished = 0;
    expect(
      dispatcher.enqueue(async () => {
        await gate.promise;
        finished += 1;
      }),
    ).toBe(true);
    expect(
      dispatcher.enqueue(async () => {
        finished += 2;
      }),
    ).toBe(true);
    await runMacrotasks();
    expect(finished).toBe(0);

    const drained = dispatcher.drain();
    // Late arrivals are dropped once the drain began.
    expect(
      dispatcher.enqueue(async () => {
        finished += 100;
      }),
    ).toBe(false);
    expect(error).toHaveBeenCalledWith(
      "[auth] auth email dropped: the dispatcher is full or draining",
    );
    await runMacrotasks();
    // Still waiting on the in-flight task (its queue-mate too).
    let settled = false;
    void drained.then(() => {
      settled = true;
    });
    await runMacrotasks();
    expect(settled).toBe(false);
    gate.release();
    await runMacrotasks();
    expect(finished).toBe(3);
    await expect(drained).resolves.toBeUndefined();
    expect(settled).toBe(true);
  });

  it("drain is idempotent and resolves immediately when nothing is outstanding", async () => {
    const dispatcher = createAuthEmailDispatcher();
    const first = dispatcher.drain();
    const second = dispatcher.drain();
    expect(second).toBe(first);
    await expect(first).resolves.toBeUndefined();
    // Still closed after settling: no late task sneaks in.
    expect(dispatcher.enqueue(async () => undefined)).toBe(false);
  });

  it("drain tolerates a task rejection and still settles", async () => {
    const onError = vi.fn();
    const dispatcher = createAuthEmailDispatcher({ concurrency: 2, onError });
    dispatcher.enqueue(async () => Promise.reject(new Error("mail failed")));
    await runMacrotasks();
    await expect(dispatcher.drain()).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledTimes(1);
  });
});
