import { expect, it, vi } from "vitest";

// Placement is a pure planner. Reading its messages must not load transport refusals.
vi.mock("./refuse", () => {
  throw new Error("The placement planner must not import oRPC refusals.");
});

it("loads placement without the server refusal graph", async () => {
  const { PlacementPlanner } = await import("./placement");
  expect(PlacementPlanner).toBeTypeOf("function");
});
