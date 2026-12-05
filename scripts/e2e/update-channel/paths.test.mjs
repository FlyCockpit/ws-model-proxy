import assert from "node:assert/strict";
import { access, mkdir, mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { assertNodeSocketPaths, createNodeHome } from "./paths.mjs";

test("control socket paths must be strictly below 100 UTF-8 bytes", () => {
  const suffix = "/relay-control.sock";
  const state = `/${"s".repeat(99 - suffix.length - 1)}`;
  assert.equal(Buffer.byteLength(join(state, "relay-control.sock")), 99);
  assert.doesNotThrow(() => assertNodeSocketPaths({ WSMP_STATE_DIR: state }));
  assert.throws(
    () => assertNodeSocketPaths({ WSMP_STATE_DIR: `${state}s` }),
    /100 bytes; it must be under 100 bytes:.*relay-control.sock.*Set TMPDIR/,
  );
  assert.throws(() => assertNodeSocketPaths({ WSMP_STATE_DIR: `${state}ss` }), /101 bytes/);
  // A character count would incorrectly accept this path.
  const unicode = `/${"é".repeat(41)}`;
  assert(unicode.length + suffix.length < 100);
  assert.throws(() => assertNodeSocketPaths({ WSMP_STATE_DIR: unicode }), /102 bytes/);
  assert.throws(() => assertNodeSocketPaths({}), /Set WSMP_STATE_DIR/);
});

test("node homes, state and runtime paths use an isolated short root, independent of checkout", async () => {
  const baseEnv = { HOME: `/long-checkout/${"x".repeat(150)}`, PATH: "/usr/bin" };
  const first = await createNodeHome(baseEnv);
  let second;
  try {
    second = await createNodeHome(baseEnv);
    assert.notEqual(first.directory, second.directory);
    assert(first.directory.startsWith(join(tmpdir(), "wuc-")));
    for (const { directory, env } of [first, second]) {
      for (const key of [
        "HOME",
        "XDG_CONFIG_HOME",
        "XDG_RUNTIME_DIR",
        "WSMP_CONFIG",
        "WSMP_STATE_DIR",
      ])
        assert(env[key].startsWith(`${directory}/`), key);
      assert.equal(env.PATH, baseEnv.PATH);
      assertNodeSocketPaths(env);
      assert.equal((await stat(env.WSMP_STATE_DIR)).mode & 0o777, 0o700);
      assert.equal((await stat(env.XDG_RUNTIME_DIR)).mode & 0o777, 0o700);
      assert.equal((await stat(directory)).mode & 0o777, 0o700);
    }
    assert.equal(baseEnv.HOME, `/long-checkout/${"x".repeat(150)}`);
  } finally {
    await rm(first.directory, { recursive: true, force: true });
    if (second) await rm(second.directory, { recursive: true, force: true });
  }
  await assert.rejects(access(first.directory), { code: "ENOENT" });
});

test("an overlong temporary base fails before node startup and removes the allocated home", async () => {
  const parent = await mkdtemp(join(tmpdir(), "wuc-"));
  const longBase = join(parent, "long-".repeat(24));
  try {
    await mkdir(longBase);
    await assert.rejects(createNodeHome({}, longBase), /must be under 100 bytes.*Set TMPDIR/);
    assert.deepEqual(await readdir(longBase), []);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
