// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const setCapabilitiesMock = vi.hoisted(() => vi.fn());

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: "en-US" },
  }),
}));

vi.mock("@ws-model-proxy/ui/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@ws-model-proxy/ui/components/sheet", () => ({
  Sheet: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SheetContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SheetHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SheetTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  SheetDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  SheetBody: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SheetFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));

vi.mock("@/utils/orpc", () => ({
  orpc: {
    runtimes: {
      key: () => ["runtimes"],
      models: {
        setCapabilities: {
          mutationOptions: () => ({
            mutationFn: (input: unknown) => setCapabilitiesMock(input),
          }),
        },
      },
    },
    models: {
      key: () => ["models"],
    },
  },
}));

import { ServedModelCapabilities } from "./served-model-capabilities";

type ServedModelProp = Parameters<typeof ServedModelCapabilities>[0]["model"];

function makeModel(overrides: Partial<ServedModelProp> = {}): ServedModelProp {
  return {
    id: "rm-1",
    upstreamModelId: "qwen-thinking",
    type: "LLM",
    capabilities: ["TEXT_GENERATION"],
    detectedCapabilities: ["TEXT_GENERATION"],
    capabilitiesOverridden: false,
    tools: null,
    reasoning: true,
    reasoningConfig: null,
    declaredReasoningConfig: null,
    reasoningConfigOverridden: false,
    ...overrides,
  } as ServedModelProp;
}

function renderCaps(model: ServedModelProp) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ServedModelCapabilities model={model} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  setCapabilitiesMock.mockReset();
});

describe("ServedModelCapabilities (SM-23)", () => {
  it("does not silently wipe an encoding-only per-surface override when toggling scope to all", async () => {
    setCapabilitiesMock.mockResolvedValue({ ok: true });
    renderCaps(
      makeModel({
        reasoningConfigOverridden: true,
        reasoningConfig: {
          anthropicMessages: {
            encoding: { kind: "anthropic_thinking" },
          },
        },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "dashboard:runtime.capabilities.change" }));
    fireEvent.click(
      screen.getByRole("button", {
        name: "dashboard:runtime.capabilities.reasoningConfig.scope.all",
      }),
    );
    const form = document.querySelector("form");
    if (!form) throw new Error("expected capability form");
    fireEvent.submit(form);
    await waitFor(() => expect(setCapabilitiesMock).toHaveBeenCalledTimes(1));
    expect(setCapabilitiesMock.mock.calls[0]?.[0]).not.toHaveProperty("reasoningConfig");
  });

  it("seeds all-surfaces levels from per-surface config when switching scope to all", async () => {
    setCapabilitiesMock.mockResolvedValue({ ok: true });
    renderCaps(
      makeModel({
        reasoningConfigOverridden: true,
        reasoningConfig: {
          openaiChatCompletions: {
            supportedLevels: ["low", "high"],
            defaultLevel: "low",
          },
        },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "dashboard:runtime.capabilities.change" }));
    fireEvent.click(
      screen.getByRole("button", {
        name: "dashboard:runtime.capabilities.reasoningConfig.scope.all",
      }),
    );
    const form = document.querySelector("form");
    if (!form) throw new Error("expected capability form");
    fireEvent.submit(form);
    await waitFor(() => expect(setCapabilitiesMock).toHaveBeenCalledTimes(1));
    expect(setCapabilitiesMock.mock.calls[0]?.[0]).toMatchObject({
      runtimeModelId: "rm-1",
      reasoningConfig: {
        supportedLevels: ["low", "high"],
        defaultLevel: "low",
      },
    });
  });

  it("prunes budgetByLevel keys when unchecking a reasoning level", async () => {
    setCapabilitiesMock.mockResolvedValue({ ok: true });
    renderCaps(
      makeModel({
        reasoningConfigOverridden: true,
        reasoningConfig: {
          anthropicMessages: {
            supportedLevels: ["low", "high"],
            defaultLevel: "low",
            encoding: {
              kind: "anthropic_thinking",
              budgetByLevel: { low: 2048, high: 16384 },
            },
          },
        },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "dashboard:runtime.capabilities.change" }));
    const highBox = document.getElementById("reasoning-anthropicMessages-rm-1-level-high");
    if (!highBox) throw new Error("expected high checkbox");
    fireEvent.click(highBox);
    const form = document.querySelector("form");
    if (!form) throw new Error("expected capability form");
    fireEvent.submit(form);
    await waitFor(() => expect(setCapabilitiesMock).toHaveBeenCalledTimes(1));
    expect(setCapabilitiesMock.mock.calls[0]?.[0]).toMatchObject({
      runtimeModelId: "rm-1",
      reasoningConfig: {
        anthropicMessages: {
          supportedLevels: ["low"],
          defaultLevel: "low",
          encoding: {
            kind: "anthropic_thinking",
            budgetByLevel: { low: 2048 },
          },
        },
      },
    });
  });

  it("carries edits made in all scope into untouched per-surface drafts when switching scope", async () => {
    setCapabilitiesMock.mockResolvedValue({ ok: true });
    renderCaps(
      makeModel({
        reasoningConfigOverridden: true,
        reasoningConfig: {
          supportedLevels: ["low", "high"],
          defaultLevel: "low",
        },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "dashboard:runtime.capabilities.change" }));
    const mediumBox = document.getElementById("reasoning-all-rm-1-level-medium");
    if (!mediumBox) throw new Error("expected medium checkbox");
    fireEvent.click(mediumBox);
    fireEvent.click(
      screen.getByRole("button", {
        name: "dashboard:runtime.capabilities.reasoningConfig.scope.per_surface",
      }),
    );
    const form = document.querySelector("form");
    if (!form) throw new Error("expected capability form");
    fireEvent.submit(form);
    await waitFor(() => expect(setCapabilitiesMock).toHaveBeenCalledTimes(1));
    expect(setCapabilitiesMock.mock.calls[0]?.[0]).toMatchObject({
      runtimeModelId: "rm-1",
      reasoningConfig: {
        openaiChatCompletions: { supportedLevels: ["low", "medium", "high"], defaultLevel: "low" },
        openaiResponses: { supportedLevels: ["low", "medium", "high"], defaultLevel: "low" },
        anthropicMessages: { supportedLevels: ["low", "medium", "high"], defaultLevel: "low" },
      },
    });
  });
});
