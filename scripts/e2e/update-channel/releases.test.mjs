import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  loadReleases,
  releasedArchive,
  sha256,
  TARGET,
  validateReleases,
  verifyArchive,
} from "./releases.mjs";

test("every pinned release has a valid musl asset and unique version", async () => {
  const releases = await loadReleases();
  for (const version of ["1.0.0", "1.0.1", "1.1.0", "1.1.1", "1.1.2"])
    assert(
      releases.some((release) => release.version === version),
      `keep released ${version}`,
    );
  for (const release of releases) {
    assert(release.assets[TARGET]);
    if (["1.0.0", "1.0.1", "1.1.0", "1.1.1", "1.1.2"].includes(release.version))
      assert.equal(release.relayProtocol, "4.0");
  }
  for (const relayProtocol of [undefined, 4, "4", "bad", "3.0", "12345.0"]) {
    assert.throws(() => validateReleases({ releases: [{ ...releases[0], relayProtocol }] }));
  }
  assert.throws(() => validateReleases({ releases: [releases[0], releases[0]] }), /duplicate/);
  assert.throws(
    () => validateReleases({ releases: [{ version: "1.0.0", relayProtocol: "4.0", assets: {} }] }),
    /missing/,
  );
  const unsafe = structuredClone(releases[0]);
  unsafe.assets[TARGET].file = "../wsmp.tar.xz";
  assert.throws(() => validateReleases({ releases: [unsafe] }));
});

test("verification rejects a wrong hash, including a pre-downloaded cached archive", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wsmp-compat-hash-"));
  try {
    const path = join(directory, "archive");
    await writeFile(path, "untrusted bytes");
    await verifyArchive(path, sha256("untrusted bytes"));
    await assert.rejects(verifyArchive(path, "0".repeat(64)), /SHA-256 MISMATCH/);
    const [release] = await loadReleases();
    // Use the same directory layout as a cache populated by an operator.
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(directory, release.version));
    await writeFile(join(directory, release.version, release.assets[TARGET].file), "wrong");
    await assert.rejects(releasedArchive(release, directory), /SHA-256 MISMATCH/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
