import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import test from "node:test";
import { deleteTestUsers } from "./cleanup.mjs";

function child(script) {
  const result = spawnSync(
    process.execPath,
    [
      "--unhandled-rejections=strict",
      "--input-type=module",
      "--eval",
      `import {cleanupSteps, runWithCleanup} from ${JSON.stringify(new URL("./cleanup.mjs", import.meta.url).href)};\n${script}`,
    ],
    { encoding: "utf8", timeout: 5_000 },
  );
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  return result;
}

test("a fence-trigger rejection during user cleanup is ignored and later users are attempted", async () => {
  const calls = [];
  const pool = {
    async query(sql, params) {
      calls.push({ sql, params });
      throw new Error("WMPF4 write to user requires fence");
    },
  };
  await deleteTestUsers(pool, ["generated-user-1", "generated-user-2"]);
  assert.deepEqual(calls, [
    { sql: 'DELETE FROM "user" WHERE id = $1', params: ["generated-user-1"] },
    { sql: 'DELETE FROM "user" WHERE id = $1', params: ["generated-user-2"] },
  ]);
});

test("the original failure prints before cleanup failures and exits nonzero", () => {
  const result = child(`
    await runWithCleanup(
      async () => { throw new Error("ORIGINAL socket failure"); },
      async () => { throw new Error("SECONDARY cleanup failure"); },
    );
  `);
  assert.equal(result.status, 1);
  const original = result.stderr.indexOf("ORIGINAL socket failure");
  const cleanup = result.stderr.indexOf("SECONDARY cleanup failure");
  assert(original >= 0 && cleanup > original, result.stderr);
  assert.doesNotMatch(result.stderr, /UnhandledPromiseRejection/);
});

test("every cleanup step runs after synchronous and asynchronous failures", () => {
  const result = child(`
    await cleanupSteps([
      () => { throw new Error("synchronous close failure"); },
      async () => { throw new Error("asynchronous close failure"); },
      () => console.log("short homes removed"),
      () => console.log("scratch removed"),
    ]);
  `);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /synchronous close failure/);
  assert.match(result.stderr, /asynchronous close failure/);
  assert.equal(result.stdout, "short homes removed\nscratch removed\n");
});

test("cleanup preserves an existing failure exit code", () => {
  const result = child(`
    process.exitCode = 7;
    await runWithCleanup(
      () => { throw new Error("original failure"); },
      () => { throw new Error("cleanup failure"); },
    );
  `);
  assert.equal(result.status, 7);
});

test("short node homes are removed even when an earlier cleanup step fails", () => {
  const result = child(`
    import {rm} from "node:fs/promises";
    import {createNodeHome} from ${JSON.stringify(new URL("./paths.mjs", import.meta.url).href)};
    const {directory} = await createNodeHome({});
    await cleanupSteps([
      () => { throw new Error("pool close failed"); },
      () => rm(directory, {recursive: true, force: true}),
    ]);
    console.log(directory);
  `);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /pool close failed/);
  assert(result.stdout.trim());
  assert.equal(existsSync(result.stdout.trim()), false);
});

test("cleanup failure fails a successful run; clean success exits zero", () => {
  const failed = child(`
    await runWithCleanup(
      () => console.log("run passed"),
      () => { throw new Error("cleanup failure"); },
    );
  `);
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /run passed/);
  assert.match(failed.stderr, /cleanup failure/);
  const passed = child("await runWithCleanup(async () => {}, async () => {});");
  assert.equal(passed.status, 0);
  assert.equal(passed.stderr, "");
});
