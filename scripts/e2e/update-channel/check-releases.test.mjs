import assert from "node:assert/strict";
import test from "node:test";
import { checkPublishedReleases, checkReleases } from "./check-releases.mjs";

test("accepts representative pins and requires the oldest and newest supported stable tags", () => {
  const tags = [
    "aaa\trefs/tags/v0.9.9",
    "abc\trefs/tags/v1.0.0",
    "def\trefs/tags/v1.0.1",
    "ghi\trefs/tags/v1.10.0",
    "jkl\trefs/tags/v1.10.0^{}",
    "mno\trefs/tags/v2.0.0-rc.1",
    "pqr\trefs/tags/other",
  ].join("\n");
  assert.throws(
    () => checkPublishedReleases(tags, [{ version: "1.0.1" }, { version: "1.10.0" }]),
    /v1\.0\.0 is missing/,
  );
  assert.throws(
    () => checkPublishedReleases(tags, [{ version: "1.0.0" }, { version: "1.0.1" }]),
    /v1\.10\.0 is missing/,
  );
  assert.throws(
    () =>
      checkPublishedReleases(tags, [
        { version: "1.0.0" },
        { version: "1.10.0" },
        { version: "2.0.0" },
      ]),
    /v2\.0\.0 has no published stable tag/,
  );
  assert.deepEqual(
    checkPublishedReleases(
      tags,
      ["1.0.0", "1.10.0"].map((version) => ({ version })),
    ),
    ["1.0.0", "1.0.1", "1.10.0"],
  );
});

test("local tags use numeric ordering; absence of supported stable tags fails closed", () => {
  const versions = ["2.0.0", "10.0.0", "9.100.0"];
  assert.deepEqual(
    checkPublishedReleases(
      versions.map((v) => `v${v}`).join("\n"),
      versions.map((version) => ({ version })),
    ),
    ["2.0.0", "9.100.0", "10.0.0"],
  );
  for (const tags of ["", "v2.0.0-rc.1", "refs/tags/v01.0.0", "v0.9.9"])
    assert.throws(() => checkPublishedReleases(tags, []), /No published/);
});

test("release check queries canonical tags without relying on origin or checkout history", async () => {
  const output = [];
  let calls = 0;
  await checkReleases({
    env: {},
    exec: (command, args, options) => {
      calls++;
      assert.equal(command, "git");
      assert.deepEqual(args, [
        "ls-remote",
        "--tags",
        "https://github.com/FlyCockpit/ws-model-proxy.git",
      ]);
      assert.equal(options.encoding, "utf8");
      assert.equal(options.timeout, 30_000);
      return "abc\trefs/tags/v1.0.0\n";
    },
    load: async () => [{ version: "1.0.0" }],
    stdout: (message) => output.push(message),
    stderr: () => assert.fail("unexpected skip"),
  });
  assert.equal(calls, 1);
  assert.match(output.join(""), /Verified 1 published CLI pins/);
});

test("only the explicit fork/offline escape hatch skips and prints a loud warning", async () => {
  const warnings = [];
  await checkReleases({
    env: { WSMP_COMPAT_SKIP_RELEASE_CHECK: "1" },
    exec: () => assert.fail("skip must not query tags"),
    load: () => assert.fail("skip must not load releases"),
    stdout: () => assert.fail("skip must not report success"),
    stderr: (message) => warnings.push(message),
  });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /WARNING.*WSMP_COMPAT_SKIP_RELEASE_CHECK=1.*SKIPPING/);
  assert.match(warnings[0], /forks or offline/);
  assert.match(warnings[0], /does not prove release coverage/);
  for (const value of [undefined, "", "true", "0", " 1"])
    await assert.rejects(
      checkReleases({
        env: { WSMP_COMPAT_SKIP_RELEASE_CHECK: value },
        exec: () => {
          throw new Error("tag query unavailable");
        },
        stderr: () => assert.fail("unexpected skip"),
      }),
      /tag query unavailable/,
    );
});

test("release check fails on missing pins and an empty canonical tag response", async () => {
  for (const tags of ["abc\trefs/tags/v1.0.1", ""])
    await assert.rejects(
      checkReleases({
        env: {},
        exec: () => tags,
        load: async () => [{ version: "1.0.0" }],
        stdout: () => assert.fail("failed coverage must not report success"),
      }),
      /no published stable tag|No published/,
    );
});
