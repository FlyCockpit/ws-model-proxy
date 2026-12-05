import assert from "node:assert/strict";
import test from "node:test";
import { prepareBootstrapBuilds } from "./build.mjs";

test("bootstrap reuses current for matching releases and builds each older protocol once", async () => {
  const current = { entry: "current-server", binary: "current-cli" };
  const calls = [];
  const bootstraps = await prepareBootstrapBuilds({
    protocol: { version: "5.0" },
    releaseProtocols: ["4.0", "4.0", "4.1", "5.0"],
    current,
    patch: async (version) => calls.push(["patch", version]),
    buildServer: async (name) => {
      calls.push(["build", name]);
      return { entry: name };
    },
  });
  assert.equal(bootstraps.get("5.0"), current);
  assert.deepEqual(bootstraps.get("4.0"), { entry: "bootstrap-4.0" });
  assert.deepEqual(calls, [
    ["patch", "4.0"],
    ["build", "bootstrap-4.0"],
    ["patch", "4.1"],
    ["build", "bootstrap-4.1"],
  ]);
});

test("a matching bootstrap needs no extra build or patch", async () => {
  const current = { entry: "current" };
  const bootstraps = await prepareBootstrapBuilds({
    protocol: { version: "4.0" },
    releaseProtocols: ["4.0", "4.0"],
    current,
    patch: () => assert.fail("unexpected patch"),
    buildServer: () => assert.fail("unexpected build"),
  });
  assert.equal(bootstraps.size, 1);
  assert.equal(bootstraps.get("4.0"), current);
});

test("a failed bootstrap patch or build cannot silently use the wrong protocol", async () => {
  const options = { protocol: { version: "5.0" }, releaseProtocols: ["4.0"], current: {} };
  await assert.rejects(
    prepareBootstrapBuilds({
      ...options,
      patch: async () => {
        throw new Error("drift");
      },
      buildServer: () => assert.fail("unexpected build"),
    }),
    /drift/,
  );
  await assert.rejects(
    prepareBootstrapBuilds({
      ...options,
      patch: async () => {},
      buildServer: async () => {
        throw new Error("build failure");
      },
    }),
    /build failure/,
  );
});
