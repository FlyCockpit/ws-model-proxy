import { expect, it } from "vitest";
import { nodeUpdateOnly } from "./node-update-access";
import { UPDATE_ACCESS_CASES, UPDATE_ACCESS_NOW } from "./node-update-access-test-fixture";

it.each(UPDATE_ACCESS_CASES)("update-only access: $label", ({ row, access, updateOnly }) => {
  expect(nodeUpdateOnly(row, access, UPDATE_ACCESS_NOW)).toBe(updateOnly);
  if (access === null) expect(nodeUpdateOnly(row, undefined, UPDATE_ACCESS_NOW)).toBe(updateOnly);
});
