import { describe, expect, it, vi } from "vitest";

vi.mock("@ws-model-proxy/db", () => ({ default: {} }));

import { recoveryProbe, TargetRecoveryScheduler } from "./target-recovery.js";

describe("target recovery probes", () => {
  it("builds a Responses probe for a Responses-only model instead of chat completions", () => {
    const probe = recoveryProbe({
      id: "t-resp",
      nodeId: "node-1",
      handle: "rt-resp",
      upstreamModelId: "gpt-resp",
      api: "OPENAI",
      type: "LLM",
      capabilities: {
        version: 4,
        protocol: "openai-compatible",
        surfaces: {
          openaiResponses: {
            source: "declared",
            confidence: "high",
            streaming: true,
            operations: ["create"],
          },
        },
      },
    });
    expect(probe).not.toBeNull();
    expect(probe?.family).toBe("responses");
    expect(probe?.path).toBe("/v1/responses");
  });

  it("uses the lowest supported reasoning level for mandatory-reasoning chat models", () => {
    const probe = recoveryProbe({
      id: "t-reason",
      nodeId: "node-1",
      handle: "rt-reason",
      upstreamModelId: "reasoner",
      api: "OPENAI",
      type: "LLM",
      capabilities: {
        version: 4,
        protocol: "openai-compatible",
        surfaces: {
          openaiChatCompletions: {
            source: "declared",
            confidence: "high",
            streaming: true,
            operations: ["create"],
            reasoning: true,
            reasoningConfig: {
              supportedLevels: ["low", "high"],
              encoding: { kind: "openai_reasoning_object" },
            },
          },
        },
      },
    });
    expect(probe).not.toBeNull();
    expect(probe?.family).toBe("chat.completions");
    const body = JSON.parse(new TextDecoder().decode(probe?.body)) as Record<string, unknown>;
    expect(body.reasoning).toEqual({ effort: "low" });
  });

  it("abandons unsupported probe trials without settling unhealthy or immediately re-probing", async () => {
    const nowMs = Date.parse("2026-12-06T00:00:00.000Z");
    const abandon = vi.fn(async () => true);
    const settle = vi.fn(async () => true);
    const probe = vi.fn(async () => "unsupported" as const);
    const triggers: Array<() => void> = [];

    const scheduler = new TargetRecoveryScheduler({
      getOwnedNodeIds: () => ["node-1"],
      listDueTargets: async () => [
        {
          id: "t-1",
          nodeId: "node-1",
          handle: "rt-1",
          upstreamModelId: "m-1",
          api: "OPENAI",
          type: "LLM",
        },
      ],
      probe,
      claim: async () => new Date(nowMs),
      abandon,
      settle,
      now: () => new Date(nowMs),
      setTimer: (cb) => {
        triggers.push(cb);
        return setTimeout(() => undefined, 0);
      },
      clearTimer: () => undefined,
    });

    scheduler.wake();
    triggers.shift()?.();
    await vi.waitFor(() => expect(abandon).toHaveBeenCalledTimes(1));
    expect(settle).not.toHaveBeenCalled();

    // A second immediate pass within the 60 s cooldown does not hammer the unsupported target.
    triggers.shift()?.();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(probe).toHaveBeenCalledTimes(1);
    scheduler.stop();
  });
});
