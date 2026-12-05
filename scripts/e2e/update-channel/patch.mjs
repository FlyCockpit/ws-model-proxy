import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** A plain release version, strictly newer than every known release and this checkout. */
export function scratchVersion(versions) {
  assert(versions.length, "missing release versions");
  const cores = versions.map((version) => {
    const match =
      /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:[-+][0-9A-Za-z.+-]+)?$/.exec(version);
    assert(match && version.length <= 64, "invalid release version");
    return match.slice(1, 4).map(BigInt);
  });
  cores.sort((a, b) => {
    for (let i = 0; i < 3; i++) {
      if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
    }
    return 0;
  });
  const [major, minor, patch] = cores.at(-1);
  const version = `${major}.${minor}.${patch + 100n}`;
  assert(version.length <= 64, "scratch release version exceeds the wire limit");
  return version;
}

export function nextProtocol(version, subprotocol) {
  const match = /^(\d{1,4})\.(\d{1,4})$/.exec(version);
  assert(match, "invalid current relay version");
  const major = Number(match[1]);
  assert.equal(subprotocol, `ws-model-proxy.relay.v${major}`, "relay declarations disagree");
  assert(major < 9999, "simulated protocol exceeds the wire limit");
  return { version: `${major + 1}.0`, subprotocol: `ws-model-proxy.relay.v${major + 1}` };
}

export async function currentProtocol(checkout) {
  const source = await readFile(join(checkout, "apps/server/src/relay/frames.ts"), "utf8");
  const version = /export const RELAY_PROTOCOL_VERSION = "([^"]+)";/.exec(source)?.[1];
  const subprotocol = /export const RELAY_SUBPROTOCOL = "([^"]+)";/.exec(source)?.[1];
  nextProtocol(version, subprotocol); // Validate before constructing scratch edits.
  return { version, subprotocol };
}

/** Source edits are deliberately exact and fail on drift. Call only with the scratch checkout. */
export function replaceExactly(text, before, after, label, count = 1) {
  assert.equal(text.split(before).length - 1, count, `${label}: expected ${count} exact match(es)`);
  return text.split(before).join(after);
}

export async function patchFile(checkout, file, before, after, count = 1) {
  const path = join(checkout, file);
  const source = await readFile(path, "utf8");
  await writeFile(path, replaceExactly(source, before, after, file, count));
}

export async function patchTestBuild(checkout) {
  const manifest = await readFile(join(checkout, "apps/cli/Cargo.toml"), "utf8");
  const version = /^version = "([^"]+)"$/m.exec(manifest)?.[1];
  assert(version, "missing CLI version");
  const { releases } = JSON.parse(
    await readFile(join(checkout, "apps/cli/tests/compat/released-cli.json"), "utf8"),
  );
  const testVersion = scratchVersion([version, ...releases.map((release) => release.version)]);
  await patchFile(
    checkout,
    "apps/cli/Cargo.toml",
    `version = "${version}"`,
    `version = "${testVersion}"`,
  );
  await patchFile(
    checkout,
    "apps/cli/Cargo.lock",
    `name = "wsmp"\nversion = "${version}"`,
    `name = "wsmp"\nversion = "${testVersion}"`,
  );
  await patchFile(
    checkout,
    "apps/server/src/version.ts",
    `export const SERVER_VERSION = "${version}";`,
    `export const SERVER_VERSION = "${testVersion}";`,
  );
  await patchFile(
    checkout,
    "packages/api/src/lib/agent-update-wire.ts",
    "export const AGENT_UPDATE_ROLLBACK_SECS_DEFAULT = 180;",
    'export const AGENT_UPDATE_ROLLBACK_SECS_DEFAULT = process.env.WSMP_COMPAT_ROLLBACK_SECS === "30" ? 30 : 180;',
  );
  // Only this scratch server permits a loopback HTTP release base. The production validator
  // remains HTTPS-only. Artifact URL validation already permits loopback HTTP on both peers.
  await patchFile(
    checkout,
    "packages/env/src/server.ts",
    ".regex(/^https:\\/\\/[A-Za-z0-9.-]+",
    ".regex(/^https?:\\/\\/[A-Za-z0-9.-]+",
  );
  return testVersion;
}

export async function patchProtocolBump(checkout) {
  const current = await currentProtocol(checkout);
  return patchProtocol(checkout, nextProtocol(current.version, current.subprotocol).version);
}

/** Patch scratch current declarations for bootstrap or a simulated bump, never frozen v1. */
export async function patchProtocol(checkout, version) {
  assert.match(version, /^\d{1,4}\.\d{1,4}$/);
  const current = await currentProtocol(checkout);
  const bumped = { version, subprotocol: `ws-model-proxy.relay.v${Number(version.split(".")[0])}` };
  for (const file of ["packages/api/src/contracts/http.ts", "apps/server/src/relay/frames.ts"]) {
    await patchFile(
      checkout,
      file,
      `export const RELAY_PROTOCOL_VERSION = "${current.version}";`,
      `export const RELAY_PROTOCOL_VERSION = "${bumped.version}";`,
    );
  }
  await patchFile(
    checkout,
    "apps/server/src/relay/frames.ts",
    `export const RELAY_SUBPROTOCOL = "${current.subprotocol}";`,
    `export const RELAY_SUBPROTOCOL = "${bumped.subprotocol}";`,
  );
  await patchFile(
    checkout,
    "apps/cli/src/wire/protocol/frames.rs",
    `pub const RELAY_PROTOCOL_VERSION: &str = "${current.version}";`,
    `pub const RELAY_PROTOCOL_VERSION: &str = "${bumped.version}";`,
  );
  await patchFile(
    checkout,
    "apps/cli/src/wire/protocol/frames.rs",
    `pub const RELAY_SUBPROTOCOL: &str = "${current.subprotocol}";`,
    `pub const RELAY_SUBPROTOCOL: &str = "${bumped.subprotocol}";`,
  );
  return bumped;
}
