import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export const TARGET = "x86_64-unknown-linux-musl";
export const releaseListUrl = new URL(
  "../../../apps/cli/tests/compat/released-cli.json",
  import.meta.url,
);

export function validateReleases(value) {
  assert.deepEqual(Object.keys(value), ["releases"]);
  assert(Array.isArray(value.releases) && value.releases.length > 0);
  const versions = new Set();
  const counts = new Map();
  for (const release of value.releases) {
    assert.deepEqual(Object.keys(release).sort(), ["assets", "relayProtocol", "version"]);
    assert.match(release.version, /^\d+\.\d+\.\d+$/);
    assert.match(release.relayProtocol, /^(?:0|[1-9]\d{0,3})\.(?:0|[1-9]\d{0,3})$/);
    assert(Number(release.relayProtocol.split(".")[0]) >= 4, "release predates update channel v1");
    assert(!versions.has(release.version), `duplicate release ${release.version}`);
    versions.add(release.version);
    const count = (counts.get(release.relayProtocol) ?? 0) + 1;
    assert(count <= 2, `Relay protocol ${release.relayProtocol} has more than two release pins.`);
    counts.set(release.relayProtocol, count);
    assert(release.assets[TARGET], `${release.version}: missing ${TARGET}`);
    for (const [target, asset] of Object.entries(release.assets)) {
      assert.match(target, /^[a-zA-Z0-9_]+(?:-[a-zA-Z0-9_]+){2,3}$/);
      assert.deepEqual(Object.keys(asset).sort(), ["file", "sha256"]);
      assert.equal(asset.file, `wsmp-${target}.tar.xz`);
      assert.match(asset.sha256, /^[0-9a-f]{64}$/);
    }
  }
  return value.releases;
}

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export async function verifyArchive(path, expected) {
  const actual = sha256(await readFile(path));
  assert.equal(actual, expected, `SHA-256 MISMATCH: ${path}; do not unpack or run this archive`);
}

export async function loadReleases() {
  return validateReleases(JSON.parse(await readFile(releaseListUrl, "utf8")));
}

/** Cached archives are just as untrusted as downloads. Never replace a bad cached file silently. */
export async function releasedArchive(release, cache) {
  const asset = release.assets[TARGET];
  const directory = join(cache, release.version);
  const path = join(directory, asset.file);
  await mkdir(directory, { recursive: true });
  try {
    await verifyArchive(path, asset.sha256);
    return path;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const response = await fetch(
    `https://github.com/FlyCockpit/ws-model-proxy/releases/download/v${release.version}/${asset.file}`,
    { signal: AbortSignal.timeout(120_000) },
  );
  assert(response.ok, `download ${release.version}: HTTP ${response.status}`);
  const pending = `${path}.partial`;
  await writeFile(pending, Buffer.from(await response.arrayBuffer()));
  await verifyArchive(pending, asset.sha256);
  await rename(pending, path);
  return path;
}
