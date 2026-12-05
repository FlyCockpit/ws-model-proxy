import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  currentProtocol,
  nextProtocol,
  patchProtocol,
  patchProtocolBump,
  patchTestBuild,
  replaceExactly,
  scratchVersion,
} from "./patch.mjs";

test("exact patching fails if a pattern is missing or duplicated", () => {
  assert.equal(replaceExactly("abc", "b", "B", "test"), "aBc");
  assert.throws(() => replaceExactly("abc", "missing", "x", "test"), /expected 1/);
  assert.throws(() => replaceExactly("abc abc", "abc", "x", "test"), /expected 1/);
});

test("patches actual current sources only in a scratch copy", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wsmp-compat-patch-"));
  const root = new URL("../../../", import.meta.url);
  const files = [
    "apps/cli/Cargo.toml",
    "apps/cli/tests/compat/released-cli.json",
    "apps/cli/Cargo.lock",
    "apps/server/src/version.ts",
    "packages/api/src/contracts/http.ts",
    "apps/server/src/relay/frames.ts",
    "apps/cli/src/wire/protocol/frames.rs",
    "packages/api/src/lib/agent-update-wire.ts",
    "packages/env/src/server.ts",
  ];
  const originals = new Map();
  try {
    for (const file of files) {
      originals.set(file, await readFile(new URL(file, root), "utf8"));
      await mkdir(dirname(join(directory, file)), { recursive: true });
      await copyFile(new URL(file, root), join(directory, file));
    }
    const protocol = await currentProtocol(directory);
    const expected = nextProtocol(protocol.version, protocol.subprotocol);
    const version = await patchTestBuild(directory);
    assert.deepEqual(await patchProtocolBump(directory), expected);
    assert(
      (await readFile(join(directory, "apps/cli/Cargo.toml"), "utf8")).includes(
        `version = "${version}"`,
      ),
    );
    assert(
      (await readFile(join(directory, "packages/api/src/contracts/http.ts"), "utf8")).includes(
        `RELAY_PROTOCOL_VERSION = "${expected.version}"`,
      ),
    );
    assert.deepEqual(await currentProtocol(directory), expected);
    assert.deepEqual(
      await patchProtocolBump(directory),
      nextProtocol(expected.version, expected.subprotocol),
      "patching follows the declarations after a future relay bump too",
    );
    assert.deepEqual(await patchProtocol(directory, "4.0"), {
      version: "4.0",
      subprotocol: "ws-model-proxy.relay.v4",
    });
    assert.deepEqual(await currentProtocol(directory), {
      version: "4.0",
      subprotocol: "ws-model-proxy.relay.v4",
    });
    assert(
      (await readFile(join(directory, "packages/api/src/contracts/http.ts"), "utf8")).includes(
        'RELAY_PROTOCOL_VERSION = "4.0"',
      ),
    );
    assert(
      (await readFile(join(directory, "apps/cli/src/wire/protocol/frames.rs"), "utf8")).includes(
        'RELAY_SUBPROTOCOL: &str = "ws-model-proxy.relay.v4"',
      ),
    );
    await assert.rejects(patchTestBuild(directory));
    for (const [file, source] of originals)
      assert.equal(await readFile(new URL(file, root), "utf8"), source);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("scratch version exceeds every release and Cargo version", () => {
  assert.equal(scratchVersion(["1.0.1", "1.0.200"]), "1.0.300");
  assert.equal(scratchVersion(["1.99.999", "2.1.3", "2.10.4-rc.1+test"]), "2.10.104");
  assert.equal(scratchVersion(["9.0.0", "10.0.0"]), "10.0.100");
  for (const value of [[], ["01.0.0"], ["v1.0.0"], ["1.0"]])
    assert.throws(() => scratchVersion(value));
});

test("simulated relay follows current declarations, including minor releases", () => {
  assert.deepEqual(nextProtocol("4.10", "ws-model-proxy.relay.v4"), {
    version: "5.0",
    subprotocol: "ws-model-proxy.relay.v5",
  });
  assert.deepEqual(nextProtocol("9.2", "ws-model-proxy.relay.v9"), {
    version: "10.0",
    subprotocol: "ws-model-proxy.relay.v10",
  });
  assert.throws(() => nextProtocol("4.0", "ws-model-proxy.relay.v5"), /disagree/);
  assert.throws(() => nextProtocol("bad", "ws-model-proxy.relay.v4"));
  assert.throws(() => nextProtocol("9999.0", "ws-model-proxy.relay.v9999"), /wire limit/);
});
