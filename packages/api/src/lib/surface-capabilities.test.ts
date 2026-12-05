import { describe, expect, it } from "vitest";
import wireFixtures from "./fixtures/capabilities-v3-wire.json";
import {
  openAiCapabilitiesFromCoarse,
  parseOpenAiCompatibleCapabilities,
} from "./openai-compatible-capabilities";
import { resolveExecutionPath, surfaceAvailabilityMatrix } from "./surface-capabilities";

const anthropic = parseOpenAiCompatibleCapabilities({
  version: 3,
  protocol: "anthropic-compatible",
  surfaces: {
    anthropicMessages: {
      source: "declared",
      confidence: "exact",
      supported: true,
      streaming: true,
      tools: true,
      countTokens: true,
      maxContextTokens: 200_000,
      protocolVersion: "2023-06-01",
      betaFeatures: ["prompt-caching-2024-07-31"],
    },
  },
  source: "declared",
  confidence: "exact",
});

const anthropicV4 = parseOpenAiCompatibleCapabilities({
  version: 4,
  protocol: "anthropic-compatible",
  surfaces: {
    anthropicMessages: {
      source: "provider",
      confidence: "exact",
      operations: ["create", "countTokens"],
      streaming: true,
      protocolVersions: [
        {
          version: "2023-06-01",
          betaFeatures: ["prompt-caching-2024-07-31"],
        },
        { version: "2025-01-01", betaFeatures: [] },
      ],
    },
  },
});

describe("surface capability resolution", () => {
  it("passes unknown caller-executed features on every native surface", () => {
    const cases = [
      {
        capabilities: openAiCapabilitiesFromCoarse(["TEXT_GENERATION"]),
        requestedSurface: "OPENAI_CHAT_COMPLETIONS" as const,
      },
      {
        capabilities: openAiCapabilitiesFromCoarse(["TEXT_GENERATION", "RESPONSES_API"]),
        requestedSurface: "OPENAI_RESPONSES" as const,
      },
      {
        capabilities: parseOpenAiCompatibleCapabilities({
          version: 3,
          protocol: "anthropic-compatible",
          surfaces: {
            anthropicMessages: {
              source: "declared",
              confidence: "unknown",
              supported: true,
            },
          },
        }),
        requestedSurface: "ANTHROPIC_MESSAGES" as const,
      },
    ];
    const requests = [
      { tools: true },
      { parallelTools: true },
      { structuredOutput: true },
      { reasoning: true },
    ];
    for (const { capabilities, requestedSurface } of cases)
      for (const request of requests)
        expect(
          resolveExecutionPath({ capabilities, requestedSurface, request }).mode,
          `${requestedSurface} with ${Object.keys(request)[0]}`,
        ).toBe("native");
  });

  it("passes unknown function tools through adapted surfaces while keeping the strict subset", () => {
    const capabilities = openAiCapabilitiesFromCoarse(["TEXT_GENERATION"]);
    for (const requestedSurface of ["OPENAI_RESPONSES", "ANTHROPIC_MESSAGES"] as const) {
      expect(
        resolveExecutionPath({
          capabilities,
          requestedSurface,
          request: { tools: true, parallelTools: false },
          adaptationEnabled: true,
        }),
      ).toMatchObject({ mode: "adapted", nativeSurface: "OPENAI_CHAT_COMPLETIONS" });
      for (const [request, limitation] of [
        [{ reasoning: true }, "reasoning_not_adaptable"],
        [{ structuredOutput: true }, "structuredOutput_not_adaptable"],
      ] as const)
        expect(
          resolveExecutionPath({
            capabilities,
            requestedSurface,
            request,
            adaptationEnabled: true,
          }).limitations,
        ).toContain(limitation);
    }
  });

  it("keeps explicit false values and non-pass-through feature gates strict", () => {
    const coarseText = openAiCapabilitiesFromCoarse(["TEXT_GENERATION"]);
    expect(
      resolveExecutionPath({
        capabilities: coarseText,
        requestedSurface: "OPENAI_CHAT_COMPLETIONS",
        request: { tools: true, hostedTools: true },
      }).limitations,
    ).toContain("hostedTools_unavailable");
    expect(
      resolveExecutionPath({
        capabilities: coarseText,
        requestedSurface: "OPENAI_CHAT_COMPLETIONS",
        request: { inputImages: true },
      }).limitations,
    ).toContain("inputImages_unavailable");

    const explicitFalse = parseOpenAiCompatibleCapabilities({
      version: 3,
      protocol: "openai-compatible",
      surfaces: {
        openaiChatCompletions: {
          source: "declared",
          confidence: "exact",
          supported: true,
          tools: false,
          reasoning: false,
          structuredOutput: false,
          hostedTools: false,
          inputImages: false,
        },
      },
    });
    for (const request of [
      { tools: true },
      { reasoning: true },
      { structuredOutput: true },
      { hostedTools: true },
      { inputImages: true },
    ])
      expect(
        resolveExecutionPath({
          capabilities: explicitFalse,
          requestedSurface: "OPENAI_CHAT_COMPLETIONS",
          request,
        }).mode,
        `explicit/strict ${Object.keys(request)[0]}`,
      ).toBe("unavailable");
  });

  it("accepts and rejects the shared v3 wire fixtures", () => {
    for (const fixture of wireFixtures.valid)
      expect(parseOpenAiCompatibleCapabilities(fixture)).not.toBeNull();
    for (const fixture of wireFixtures.invalid)
      expect(parseOpenAiCompatibleCapabilities(fixture)).toBeNull();
  });
  it("retains v1/v2 readers and accepts the provider-independent v3 inventory", () => {
    expect(
      parseOpenAiCompatibleCapabilities({ version: 1, protocol: "openai-compatible" }),
    ).not.toBeNull();
    expect(
      parseOpenAiCompatibleCapabilities({ version: 2, protocol: "openai-compatible" }),
    ).not.toBeNull();
    expect(anthropic?.version).toBe(3);
  });

  it("gates v4 Anthropic operations, versions, and version-scoped betas exactly", () => {
    expect(
      resolveExecutionPath({
        capabilities: anthropicV4,
        requestedSurface: "ANTHROPIC_MESSAGES",
        request: {
          countTokens: true,
          protocolVersion: "2023-06-01",
          betaFeatures: ["prompt-caching-2024-07-31"],
        },
      }).mode,
    ).toBe("native");
    for (const request of [
      { protocolVersion: "2099-01-01" },
      { protocolVersion: "2025-01-01", betaFeatures: ["prompt-caching-2024-07-31"] },
    ]) {
      expect(
        resolveExecutionPath({
          capabilities: anthropicV4,
          requestedSurface: "ANTHROPIC_MESSAGES",
          request,
        }).mode,
      ).toBe("unavailable");
    }
  });

  it("does not advertise lifecycle-only Responses as native create", () => {
    const lifecycleOnly = parseOpenAiCompatibleCapabilities({
      version: 4,
      protocol: "openai-compatible",
      surfaces: {
        openaiResponses: {
          source: "provider",
          confidence: "exact",
          operations: ["retrieve"],
        },
      },
    });
    expect(
      surfaceAvailabilityMatrix({ capabilities: lifecycleOnly }).OPENAI_RESPONSES,
    ).toMatchObject({ mode: "unavailable", lifecycleOperations: ["retrieve"] });
    expect(
      resolveExecutionPath({
        capabilities: lifecycleOnly,
        requestedSurface: "OPENAI_RESPONSES",
        request: { responsesOperation: "retrieve", responseId: "response" },
      }).mode,
    ).toBe("native");
    expect(
      resolveExecutionPath({
        capabilities: lifecycleOnly,
        requestedSurface: "OPENAI_RESPONSES",
      }).mode,
    ).toBe("unavailable");
  });

  it("reports Responses create and lifecycle operations separately", () => {
    const inventory = parseOpenAiCompatibleCapabilities({
      version: 4,
      protocol: "openai-compatible",
      surfaces: {
        openaiResponses: {
          source: "provider",
          confidence: "exact",
          operations: ["create", "retrieve", "countTokens"],
        },
      },
    });
    expect(surfaceAvailabilityMatrix({ capabilities: inventory }).OPENAI_RESPONSES).toMatchObject({
      mode: "native",
      lifecycleOperations: ["retrieve", "countTokens"],
    });
  });

  it("reports native, adapted, and unavailable surfaces", () => {
    const matrix = surfaceAvailabilityMatrix({ capabilities: anthropic, adaptationEnabled: true });
    expect(matrix.ANTHROPIC_MESSAGES.mode).toBe("native");
    expect(matrix.OPENAI_CHAT_COMPLETIONS).toMatchObject({
      mode: "adapted",
      nativeSurface: "ANTHROPIC_MESSAGES",
    });
    expect(
      resolveExecutionPath({
        capabilities: anthropic,
        requestedSurface: "OPENAI_CHAT_COMPLETIONS",
        adaptationEnabled: true,
      }).mode,
    ).toBe("adapted");
  });

  it("prefers native, passes unknown reasoning, and rejects version, beta, and context mismatches", () => {
    expect(
      resolveExecutionPath({
        capabilities: anthropic,
        requestedSurface: "ANTHROPIC_MESSAGES",
        adaptationEnabled: true,
      }).mode,
    ).toBe("native");
    expect(
      resolveExecutionPath({
        capabilities: anthropic,
        requestedSurface: "ANTHROPIC_MESSAGES",
        request: { reasoning: true },
      }).mode,
    ).toBe("native");
    for (const request of [
      { contextTokens: 200_001 },
      { protocolVersion: "2024-01-01" },
      { betaFeatures: ["unknown-beta"] },
    ]) {
      expect(
        resolveExecutionPath({
          capabilities: anthropic,
          requestedSurface: "ANTHROPIC_MESSAGES",
          request,
        }).mode,
      ).toBe("unavailable");
    }
  });

  it("falls through an incompatible requested native surface to an exact adapted source", () => {
    const multiSurface = parseOpenAiCompatibleCapabilities({
      version: 4,
      protocol: "openai-compatible",
      surfaces: {
        openaiChatCompletions: {
          source: "provider",
          confidence: "exact",
          operations: ["create"],
          streaming: false,
          inputImages: false,
        },
        openaiResponses: {
          source: "provider",
          confidence: "exact",
          operations: ["create"],
          streaming: true,
          inputImages: true,
        },
      },
    });
    expect(
      resolveExecutionPath({
        capabilities: multiSurface,
        requestedSurface: "OPENAI_CHAT_COMPLETIONS",
        request: { stream: true, inputImages: true },
        adaptationEnabled: true,
      }),
    ).toMatchObject({
      mode: "adapted",
      nativeSurface: "OPENAI_RESPONSES",
    });
    expect(
      resolveExecutionPath({
        capabilities: multiSurface,
        requestedSurface: "OPENAI_CHAT_COMPLETIONS",
        request: { stream: false },
        adaptationEnabled: true,
      }),
    ).toMatchObject({
      mode: "native",
      nativeSurface: "OPENAI_CHAT_COMPLETIONS",
    });
  });

  it("chooses the first fully compatible adapted source in stable surface order", () => {
    const multiSurface = parseOpenAiCompatibleCapabilities({
      version: 4,
      protocol: "openai-compatible",
      surfaces: {
        openaiChatCompletions: {
          source: "provider",
          confidence: "exact",
          operations: ["create"],
          streaming: true,
          tools: true,
        },
        openaiResponses: {
          source: "provider",
          confidence: "exact",
          operations: ["create"],
          streaming: true,
          tools: true,
        },
      },
    });
    expect(
      resolveExecutionPath({
        capabilities: multiSurface,
        requestedSurface: "ANTHROPIC_MESSAGES",
        request: { tools: true },
        adaptationEnabled: true,
      }).nativeSurface,
    ).toBe("OPENAI_CHAT_COMPLETIONS");
  });

  it("keeps stateful Responses native-only", () => {
    expect(
      resolveExecutionPath({
        capabilities: anthropic,
        requestedSurface: "OPENAI_RESPONSES",
        request: { stateful: true },
        adaptationEnabled: true,
      }).limitations,
    ).toContain("native_only_operation");
  });

  it("resolves every Responses operation's selection, method, path, and retry safety", () => {
    const fixture = structuredClone(wireFixtures.valid[1]);
    if (fixture?.version !== 3 || fixture.protocol !== "openai-compatible") {
      throw new Error("expected the OpenAI Responses v3 routing fixture");
    }
    const capabilities = parseOpenAiCompatibleCapabilities(fixture);
    const cases = [
      ["create", "POST", "/v1/responses", "pre_commit_only"],
      ["statefulFollowUps", "POST", "/v1/responses", "never"],
      ["retrieve", "GET", "/v1/responses/resp%2Fa", "idempotent"],
      ["delete", "DELETE", "/v1/responses/resp%2Fa", "idempotent"],
      ["cancel", "POST", "/v1/responses/resp%2Fa/cancel", "pre_commit_only"],
      ["listInputItems", "GET", "/v1/responses/resp%2Fa/input_items", "idempotent"],
      ["compact", "POST", "/v1/responses/resp%2Fa/compact", "pre_commit_only"],
      ["countTokens", "POST", "/v1/responses/count_tokens", "idempotent"],
    ] as const;
    for (const [responsesOperation, method, path, retrySafety] of cases) {
      expect(
        resolveExecutionPath({
          capabilities,
          requestedSurface: "OPENAI_RESPONSES",
          request: { responsesOperation, responseId: "resp/a" },
        }),
      ).toMatchObject({
        mode: "native",
        nativeSurface: "OPENAI_RESPONSES",
        requestedSurface: "OPENAI_RESPONSES",
        method,
        path,
        retrySafety,
      });
    }
  });

  it("categorically rejects adapted Responses lifecycle operations other than create", () => {
    const lifecycleOperations = [
      ["statefulFollowUps", "never"],
      ["retrieve", "idempotent"],
      ["delete", "idempotent"],
      ["cancel", "pre_commit_only"],
      ["listInputItems", "idempotent"],
      ["countTokens", "idempotent"],
      ["compact", "pre_commit_only"],
    ] as const;
    for (const [responsesOperation, retrySafety] of lifecycleOperations) {
      expect(
        resolveExecutionPath({
          capabilities: anthropic,
          requestedSurface: "OPENAI_RESPONSES",
          request: { responsesOperation },
          adaptationEnabled: true,
        }),
      ).toMatchObject({
        mode: "unavailable",
        limitations: ["native_only_operation"],
        retrySafety,
      });
    }
    expect(
      resolveExecutionPath({
        capabilities: anthropic,
        requestedSurface: "OPENAI_RESPONSES",
        request: { responsesOperation: "create" },
        adaptationEnabled: true,
      }).mode,
    ).toBe("adapted");
  });

  it("checks input and output media modalities directionally", () => {
    const capabilities = parseOpenAiCompatibleCapabilities({
      version: 3,
      protocol: "openai-compatible",
      surfaces: {
        openaiResponses: {
          source: "declared",
          confidence: "exact",
          supported: true,
          inputImages: true,
          outputImages: false,
          inputAudio: true,
          outputAudio: false,
          inputVideo: false,
          outputVideo: true,
        },
      },
    });
    for (const request of [{ outputAudio: true }, { inputVideo: true }]) {
      expect(
        resolveExecutionPath({
          capabilities,
          requestedSurface: "OPENAI_RESPONSES",
          request,
        }).mode,
      ).toBe("unavailable");
    }
    expect(
      resolveExecutionPath({
        capabilities,
        requestedSurface: "OPENAI_RESPONSES",
        request: { inputImages: true, inputAudio: true, outputVideo: true },
      }).mode,
    ).toBe("native");
  });

  it("maps legacy chat vision to directional image input only", () => {
    const legacy = parseOpenAiCompatibleCapabilities({
      version: 2,
      protocol: "openai-compatible",
      chatCompletions: { supported: true, vision: true },
    });
    expect(
      resolveExecutionPath({
        capabilities: legacy,
        requestedSurface: "OPENAI_CHAT_COMPLETIONS",
        request: { inputImages: true },
      }).mode,
    ).toBe("native");
    expect(
      resolveExecutionPath({
        capabilities: legacy,
        requestedSurface: "OPENAI_CHAT_COMPLETIONS",
        request: { outputImages: true },
      }).mode,
    ).toBe("unavailable");
  });

  it("serves streaming Anthropic from a streaming Chat or Responses member", () => {
    const chatOnly = parseOpenAiCompatibleCapabilities({
      version: 3,
      protocol: "openai-compatible",
      surfaces: {
        openaiChatCompletions: {
          source: "declared",
          confidence: "exact",
          supported: true,
          streaming: true,
        },
      },
    });
    expect(
      resolveExecutionPath({
        capabilities: chatOnly,
        requestedSurface: "ANTHROPIC_MESSAGES",
        request: { stream: true },
        adaptationEnabled: true,
      }),
    ).toMatchObject({
      mode: "adapted",
      nativeSurface: "OPENAI_CHAT_COMPLETIONS",
      streaming: true,
      limitations: ["strict_common_subset", "native_extensions_unavailable"],
    });
    const responsesOnly = parseOpenAiCompatibleCapabilities({
      version: 3,
      protocol: "openai-compatible",
      surfaces: {
        openaiResponses: {
          source: "declared",
          confidence: "exact",
          supported: true,
          streaming: true,
        },
      },
    });
    expect(
      resolveExecutionPath({
        capabilities: responsesOnly,
        requestedSurface: "ANTHROPIC_MESSAGES",
        request: { stream: true },
        adaptationEnabled: true,
      }),
    ).toMatchObject({
      mode: "adapted",
      nativeSurface: "OPENAI_RESPONSES",
      streaming: true,
      limitations: ["strict_common_subset", "native_extensions_unavailable"],
    });
    const chatWithoutStreaming = parseOpenAiCompatibleCapabilities({
      version: 3,
      protocol: "openai-compatible",
      surfaces: {
        openaiChatCompletions: {
          source: "declared",
          confidence: "exact",
          supported: true,
          streaming: false,
        },
      },
    });
    expect(
      resolveExecutionPath({
        capabilities: chatWithoutStreaming,
        requestedSurface: "ANTHROPIC_MESSAGES",
        request: { stream: true },
        adaptationEnabled: true,
      }),
    ).toMatchObject({
      mode: "unavailable",
      limitations: ["streaming_unavailable"],
    });
    expect(
      resolveExecutionPath({
        capabilities: chatOnly,
        requestedSurface: "ANTHROPIC_MESSAGES",
        request: { stream: false },
        adaptationEnabled: true,
      }).mode,
    ).toBe("adapted");
  });

  it("reports adapted streaming support directionally", () => {
    const chatOnly = parseOpenAiCompatibleCapabilities({
      version: 3,
      protocol: "openai-compatible",
      surfaces: {
        openaiChatCompletions: {
          source: "declared",
          confidence: "exact",
          supported: true,
          streaming: true,
        },
      },
    });
    const chatMatrix = surfaceAvailabilityMatrix({
      capabilities: chatOnly,
      adaptationEnabled: true,
    });
    expect(chatMatrix.OPENAI_RESPONSES).toMatchObject({
      mode: "adapted",
      nativeSurface: "OPENAI_CHAT_COMPLETIONS",
      streaming: true,
    });
    expect(chatMatrix.ANTHROPIC_MESSAGES).toMatchObject({
      mode: "adapted",
      nativeSurface: "OPENAI_CHAT_COMPLETIONS",
      streaming: true,
      limitations: ["strict_common_subset", "native_extensions_unavailable"],
    });
    const responsesOnly = parseOpenAiCompatibleCapabilities({
      version: 3,
      protocol: "openai-compatible",
      surfaces: {
        openaiResponses: {
          source: "declared",
          confidence: "exact",
          supported: true,
          streaming: true,
        },
      },
    });
    expect(
      surfaceAvailabilityMatrix({ capabilities: responsesOnly, adaptationEnabled: true })
        .ANTHROPIC_MESSAGES,
    ).toMatchObject({
      mode: "adapted",
      nativeSurface: "OPENAI_RESPONSES",
      streaming: true,
      limitations: ["strict_common_subset", "native_extensions_unavailable"],
    });

    const anthropicMatrix = surfaceAvailabilityMatrix({
      capabilities: anthropic,
      adaptationEnabled: true,
    });
    expect(anthropicMatrix.OPENAI_CHAT_COMPLETIONS.streaming).toBe(true);
    expect(anthropicMatrix.OPENAI_RESPONSES.streaming).toBe(true);
  });

  it("filters surfaces by requested reasoning levels and Anthropic thinking budget", () => {
    const v1 = parseOpenAiCompatibleCapabilities({
      version: 1,
      protocol: "openai-compatible",
      chatCompletions: {
        supported: true,
        streaming: true,
        reasoning: true,
        reasoningConfig: { supportedLevels: ["low", "medium"], defaultLevel: "medium" },
      },
    });
    expect(
      resolveExecutionPath({
        capabilities: v1,
        requestedSurface: "OPENAI_CHAT_COMPLETIONS",
        request: { reasoning: true, reasoningLevels: ["medium"] },
      }).mode,
    ).toBe("native");
    expect(
      resolveExecutionPath({
        capabilities: v1,
        requestedSurface: "OPENAI_CHAT_COMPLETIONS",
        request: { reasoning: true, reasoningLevels: ["high"] },
      }),
    ).toMatchObject({
      mode: "unavailable",
      limitations: ["reasoning_level_unavailable"],
    });
    expect(
      resolveExecutionPath({
        capabilities: v1,
        requestedSurface: "OPENAI_CHAT_COMPLETIONS",
        request: { reasoningLevels: ["none"] },
      }),
    ).toMatchObject({
      mode: "unavailable",
      limitations: ["reasoning_level_unavailable"],
    });

    const v4Anthropic = parseOpenAiCompatibleCapabilities({
      version: 4,
      protocol: "anthropic-compatible",
      surfaces: {
        anthropicMessages: {
          source: "declared",
          confidence: "exact",
          operations: ["create"],
          protocolVersions: [{ version: "2023-06-01", betaFeatures: [] }],
          reasoning: true,
          reasoningConfig: {
            supportedLevels: ["low", "medium"],
            defaultLevel: "medium",
            encoding: { kind: "anthropic_thinking" },
          },
        },
      },
    });
    expect(
      resolveExecutionPath({
        capabilities: v4Anthropic,
        requestedSurface: "ANTHROPIC_MESSAGES",
        request: { reasoning: true, thinkingBudgetTokens: 8192 },
      }).mode,
    ).toBe("native");
    expect(
      resolveExecutionPath({
        capabilities: v4Anthropic,
        requestedSurface: "ANTHROPIC_MESSAGES",
        request: { reasoning: true, thinkingBudgetTokens: 16384 },
      }),
    ).toMatchObject({
      mode: "unavailable",
      limitations: ["reasoning_level_unavailable"],
    });

    // Colliding custom budget: 8192 is default medium, but explicitly mapped to high here.
    const collidingAnthropic = parseOpenAiCompatibleCapabilities({
      version: 4,
      protocol: "anthropic-compatible",
      surfaces: {
        anthropicMessages: {
          source: "declared",
          confidence: "exact",
          operations: ["create"],
          protocolVersions: [{ version: "2023-06-01", betaFeatures: [] }],
          reasoning: true,
          reasoningConfig: {
            supportedLevels: ["high"],
            encoding: { kind: "anthropic_thinking", budgetByLevel: { high: 8192 } },
          },
        },
      },
    });
    expect(
      resolveExecutionPath({
        capabilities: collidingAnthropic,
        requestedSurface: "ANTHROPIC_MESSAGES",
        request: { reasoning: true, thinkingBudgetTokens: 8192 },
      }).mode,
    ).toBe("native");

    // With adaptationEnabled: native Chat failing on reasoning_level_unavailable keeps its refusal
    // and never misroutes reasoning_effort: "none" into an adapted Responses request.
    const dualSurface = parseOpenAiCompatibleCapabilities({
      version: 1,
      protocol: "openai-compatible",
      chatCompletions: {
        supported: true,
        streaming: true,
        reasoning: true,
        reasoningConfig: { supportedLevels: ["low", "medium"] },
      },
      responses: {
        supported: true,
        streaming: true,
        reasoning: true,
        reasoningConfig: { supportedLevels: ["none", "low", "medium", "high"] },
      },
    });
    expect(
      resolveExecutionPath({
        capabilities: dualSurface,
        requestedSurface: "OPENAI_CHAT_COMPLETIONS",
        request: { reasoning: true, reasoningLevels: ["high"] },
        adaptationEnabled: true,
      }),
    ).toMatchObject({
      mode: "unavailable",
      limitations: ["reasoning_level_unavailable"],
    });
    expect(
      resolveExecutionPath({
        capabilities: dualSurface,
        requestedSurface: "OPENAI_CHAT_COMPLETIONS",
        request: { reasoningLevels: ["none"] },
        adaptationEnabled: true,
      }),
    ).toMatchObject({
      mode: "unavailable",
      limitations: ["reasoning_level_unavailable"],
    });
  });
});
