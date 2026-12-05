import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  childBaseEnv,
  eventually,
  freePort,
  pg,
  requiredEnv,
  root,
  rpcClient,
  signUp,
  startCompatServer,
} from "./lib/stack.mjs";
import { packageArtifact, prepareBuilds } from "./update-channel/build.mjs";
import { cleanupSteps, deleteTestUsers, runWithCleanup } from "./update-channel/cleanup.mjs";
import { createRunServerEnv } from "./update-channel/env.mjs";
import { observeRelay } from "./update-channel/observer.mjs";
import { createNodeHome } from "./update-channel/paths.mjs";
import { assertRelayAccess, assertUpdateOnlyWorkRefused } from "./update-channel/probes.mjs";
import { Processes } from "./update-channel/processes.mjs";
import { loadReleases, releasedArchive, sha256, TARGET } from "./update-channel/releases.mjs";
import { FakeSystemd } from "./update-channel/systemd.mjs";

// This command BUILDS ONLY IN A SCRATCH COPY. No release/protocol values or build outputs
// in the source checkout are changed. See docs/update-channel.md for prerequisites.
const { values } = parseArgs({
  options: {
    version: { type: "string" },
    mode: { type: "string" },
    "timeout-secs": { type: "string", default: "3600" },
    help: { type: "boolean" },
  },
});
if (values.help) {
  console.log(
    "pnpm test:e2e:update-channel [--version 1.0.1] [--mode current|bump] [--timeout-secs 3600]",
  );
  process.exit(0);
}
assert(
  process.platform === "linux" && process.arch === "x64",
  "compatibility matrix requires Linux x86_64 (released musl binaries)",
);
assert(!values.mode || ["current", "bump"].includes(values.mode), "--mode must be current or bump");
const timeoutSecs = Number(values["timeout-secs"]);
assert(
  Number.isFinite(timeoutSecs) && timeoutSecs >= 60 && timeoutSecs <= 7_200,
  "--timeout-secs must be between 60 and 7200",
);
const releases = (await loadReleases()).filter(
  (release) => !values.version || release.version === values.version,
);
assert(releases.length, `unknown released version: ${values.version}`);
const databaseUrl = requiredEnv("WSMP_E2E_DATABASE_URL"); // isolated, schema-ready database
const parent = join(root, ".cache");
await mkdir(parent, { recursive: true });
const directory = await mkdtemp(join(parent, "update-channel-compat-"));
const processes = new Processes(join(directory, "processes.log"));
const cache = resolve(process.env.WSMP_COMPAT_CACHE || join(directory, "downloads"));
const managers = new Set();
const resources = new Set();
const nodeHomes = new Set();
const users = [];
const serverEnv = createRunServerEnv(); // One keyring/pepper for this run's database.
let cleanupPromise;
let builds;

async function cleanup() {
  if (cleanupPromise) return cleanupPromise;
  cleanupPromise = cleanupSteps([
    ...[...managers].map((manager) => () => manager.close()),
    () => processes.close(),
    ...[...resources].map((resource) => () => resource.close()),
    async () => {
      const pool = new pg.Pool({
        connectionString: databaseUrl,
        max: 1,
        connectionTimeoutMillis: 3_000,
        query_timeout: 3_000,
      });
      try {
        await deleteTestUsers(pool, users);
      } finally {
        await pool.end();
      }
    },
    ...[...nodeHomes].map((home) => () => rm(home, { recursive: true, force: true })),
    () => rm(directory, { recursive: true, force: true }),
  ]);
  return cleanupPromise;
}

async function terminate(reason) {
  console.error(reason);
  await cleanupSteps([cleanup]);
  process.exit(1);
}
const timeout = setTimeout(
  () => void terminate(`Compatibility run exceeded ${timeoutSecs}s`),
  timeoutSecs * 1_000,
);
process.once("SIGINT", () => void terminate("Compatibility run interrupted"));
process.once("SIGTERM", () => void terminate("Compatibility run terminated"));

async function serveArtifacts(artifactDirectory) {
  const requests = [];
  const server = createServer(async (request, response) => {
    const file = request.url?.slice(1);
    if (!["sha256.sum", `wsmp-${TARGET}.tar.xz`].includes(file)) {
      response.writeHead(404).end();
      return;
    }
    try {
      const body = await readFile(join(artifactDirectory, file));
      requests.push(file);
      response.writeHead(200, {
        "content-length": body.length,
        "content-type": "application/octet-stream",
      });
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const resource = {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () =>
      new Promise((resolveClose) => {
        server.closeAllConnections();
        server.close(resolveClose);
      }),
  };
  resources.add(resource);
  return resource;
}

async function installReleased(release, destination) {
  const archive = await releasedArchive(release, cache); // verify BEFORE listing/unpacking
  const listing = await processes.run(
    "tar",
    ["-tJf", archive],
    { env: childBaseEnv },
    "list verified release",
  );
  const members = listing.trim().split("\n");
  assert(
    members.every((member) => !member.startsWith("/") && !member.split("/").includes("..")),
    "unsafe archive member",
  );
  const binaries = members.filter((member) => member.split("/").at(-1) === "wsmp");
  assert.equal(binaries.length, 1, "release must contain exactly one wsmp binary");
  const unpacked = join(destination, "unpacked");
  await mkdir(unpacked, { recursive: true });
  await processes.run(
    "tar",
    ["-xJf", archive, "-C", unpacked, "--", binaries[0]],
    { env: childBaseEnv },
    "unpack verified release",
  );
  const nodeHome = await createNodeHome(childBaseEnv);
  nodeHomes.add(nodeHome.directory);
  // Keep live binaries, backups and download staging off the short temporary root.
  const cargoHome = join(destination, "cargo");
  const bin = join(cargoHome, "bin");
  await mkdir(bin, { recursive: true });
  const binary = join(bin, "wsmp");
  await copyFile(join(unpacked, binaries[0]), binary);
  await chmod(binary, 0o755);
  // The install.sh/cargo-dist receipt, pointing at the canonical installed live binary.
  await writeFile(
    join(nodeHome.env.WSMP_STATE_DIR, "install.json"),
    JSON.stringify({
      method: "script",
      version: release.version,
      target: TARGET,
      binary,
      installedAt: new Date().toISOString(),
    }),
    { mode: 0o600 },
  );
  const env = {
    ...nodeHome.env,
    CARGO_HOME: cargoHome,
    WSMP_STOP_ON_REJECTED_CREDENTIAL: "1",
    WSMP_STOP_ON_PROTOCOL_MISMATCH: "1",
  };
  const printed = await processes.run(binary, ["--version"], { env }, "released version");
  assert.match(printed, new RegExp(`^wsmp ${release.version.replaceAll(".", "\\.")}\\s*$`));
  return { binary, env };
}

const terminalPhases = new Set(["confirmed", "rolled_back", "failed", "refused", "timed_out"]);

async function runCase(release, mode, scenario, artifacts) {
  const label = `${release.version}/bootstrap-${release.relayProtocol}/${mode}/${scenario}`;
  console.log(`RUN ${label}`);
  const destination = join(directory, label);
  await mkdir(destination, { recursive: true });
  const installed = await installReleased(release, destination);
  const originalDigest = sha256(await readFile(installed.binary));
  const manager = new FakeSystemd({
    directory: join(destination, "manager"),
    ...installed,
    processes,
  });
  managers.add(manager);
  await manager.install();
  // Same unit name, live path, restart policy and environment as the real Linux unit.
  // Writing this fake unit also works in root-run sandboxes where service install refuses.
  await writeFile(
    join(manager.units, "wsmp.service"),
    `[Unit]\nDescription=WS Model Proxy relay\n\n[Service]\nExecStart="${installed.binary}" run\nRestart=on-failure\nRestartSec=5\nRestartPreventExitStatus=4 5\nEnvironment=WSMP_STOP_ON_REJECTED_CREDENTIAL=1\nEnvironment=WSMP_STOP_ON_PROTOCOL_MISMATCH=1\n`,
  );
  const artifactServer = await serveArtifacts(artifacts);
  const backendPort = await freePort();
  const observer = await observeRelay({
    root,
    backendPort,
    serverProtocol: (mode === "bump" ? builds.bumpProtocol : builds.protocol).version,
  });
  resources.add(observer);
  const start = (build) =>
    startCompatServer({
      databaseUrl,
      checkout: builds.checkout,
      entry: build.entry,
      port: backendPort,
      onSpawn: (child) => processes.track(child, `${label} server`),
      extraEnv: serverEnv({
        origin: observer.url,
        artifactUrl: artifactServer.url,
        rollbackSecs: scenario === "bad-build" ? 30 : 180,
      }),
    });
  const bootstrap = builds.bootstraps.get(release.relayProtocol);
  assert(bootstrap, `no bootstrap server for relay ${release.relayProtocol}`);
  let server = await start(bootstrap);
  let client;
  try {
    const discoveryResponse = await fetch(`${observer.url}/.well-known/wsmp`);
    assert(discoveryResponse.ok, "bootstrap discovery failed");
    assert.equal(
      (await discoveryResponse.json()).protocolVersion,
      release.relayProtocol,
      "bootstrap discovery must match the released CLI before login",
    );
    const owner = await signUp(observer.url, "update-channel-compat");
    users.push(owner.userId);
    client = await rpcClient(observer.url, owner.cookie);
    const slug = `compat-${randomUUID().slice(0, 8)}`;
    const { secret: code } = await client.nodes.enrollmentCodes.create({ suggestedSlug: slug });
    await processes.run(
      installed.binary,
      [
        "login",
        observer.url,
        "--code",
        code,
        "--slug",
        slug,
        "--trust",
        "full",
        "--human-terminal",
        "off",
        "--no-service",
        "--yes",
      ],
      { env: installed.env },
      "enroll released CLI",
    );
    await processes.run(
      installed.binary,
      ["config", "set-remote-updates", "allowed"],
      { env: installed.env },
      "allow remote updates locally",
    );
    if (bootstrap !== builds[mode]) {
      await processes.stop(server.child);
      server = await start(builds[mode]);
    }
    manager.startRelay();
    const check = () => {
      if (manager.error) throw manager.error;
      if (observer.error) throw observer.error;
      assert.equal(server.child.exitCode, null, `server exited:\n${server.log.text}`);
    };
    const node = await eventually(
      `${label}: node did not connect`,
      async () => {
        check();
        const { nodes } = await client.nodes.list();
        return nodes.find((row) => row.slug === slug && row.connection === "ONLINE");
      },
      { timeoutMs: 45_000 },
    );
    assert.equal(node.version, release.version);
    const serverProtocol = mode === "bump" ? builds.bumpProtocol : builds.protocol;
    const nodeProtocol = observer.nodeProtocols.at(-1);
    assert.match(nodeProtocol, /^\d{1,4}\.\d{1,4}$/);
    assert.equal(
      nodeProtocol,
      release.relayProtocol,
      "released CLI disagrees with its relayProtocol pin",
    );
    const updateOnly = assertRelayAccess({
      mode,
      nodeProtocol,
      serverProtocol: serverProtocol.version,
      relayAccess: node.relayAccess,
    });
    if (updateOnly) {
      assert.equal(node.rejectedProtocolVersion, nodeProtocol);
      assert.equal(observer.hellos.at(-1)?.access, "update_only");
      assert.equal(observer.hellos.at(-1)?.serverProtocolVersion, serverProtocol.version);
      assert.equal(observer.hellos.at(-1)?.protocolVersion, nodeProtocol);
      assert.equal(observer.hellos.at(-1)?.definitionSync, "none");
    } else {
      assert.equal(observer.hellos.at(-1)?.access, undefined);
      assert.equal(observer.hellos.at(-1)?.serverProtocolVersion, undefined);
    }
    if (updateOnly) {
      await eventually(
        "update-only connection did not answer a heartbeat",
        () => {
          check();
          return observer.connections.at(-1)?.serverTypes.includes("heartbeat.pong");
        },
        { timeoutMs: 45_000 },
      );
      await assertUpdateOnlyWorkRefused({ client, nodeId: node.id, observer, url: observer.url });
    }
    const overview = await client.nodes.agentUpdate.overview();
    const offer = overview.nodes.find((row) => row.nodeId === node.id);
    assert(offer?.canUpdate, `${label}: update unavailable: ${offer?.blockedReason}`);
    const originalRelay = manager.relay;
    const originalConnection = observer.connections.at(-1);
    const update = await client.nodes.agentUpdate.start({ nodeId: node.id, force: false });
    assert.equal(update.toVersion, builds.version);
    // Released 1.0.x reports a checksum mismatch as refused (flow/installer.rs), before
    // arming or changing the live binary. Pin that released behavior, not a new spelling.
    const expected =
      scenario === "good" ? "confirmed" : scenario === "bad-build" ? "rolled_back" : "refused";
    const seen = new Set();
    const completed = await eventually(
      `${label}: no ${expected}`,
      async () => {
        check();
        const view = (await client.nodes.agentUpdate.overview()).nodes.find(
          (row) => row.nodeId === node.id,
        );
        const latest = view?.latest;
        if (latest?.id !== update.id) return null;
        for (const report of observer.progress.filter((frame) => frame.updateId === update.id)) {
          if (!seen.has(report.phase)) {
            console.log(`  ${label}: ${report.phase}`);
            seen.add(report.phase);
          }
        }
        if (terminalPhases.has(latest.phase)) {
          assert.equal(latest.phase, expected, `${label}: ${latest.reason}: ${latest.detail}`);
          return view;
        }
        return null;
      },
      { timeoutMs: scenario === "good" ? 150_000 : 120_000, intervalMs: 100 },
    );
    assert(
      artifactServer.requests.includes(`wsmp-${TARGET}.tar.xz`),
      "node never downloaded release archive",
    );
    assert(
      seen.has("downloading") && seen.has("verifying"),
      "download/verification progress missing",
    );
    if (scenario === "good") {
      for (const phase of ["armed", "swapped", "restarting", "confirmed"])
        assert(seen.has(phase), `missing phase ${phase}`);
      await eventually("updated node did not reconnect in full mode", async () => {
        const row = (await client.nodes.list()).nodes.find((candidate) => candidate.id === node.id);
        return (
          row?.connection === "ONLINE" &&
          row.version === builds.version &&
          row.relayAccess === "full"
        );
      });
      assert.equal(
        sha256(await readFile(installed.binary)),
        sha256(await readFile(builds[mode].binary)),
        "installed binary differs from the tested release artifact",
      );
      assert.notEqual(observer.hellos.at(-1)?.access, "update_only");
    } else {
      assert.equal(completed.version, release.version, "failed update changed the node version");
      assert.equal(
        sha256(await readFile(installed.binary)),
        originalDigest,
        "old binary was not preserved/restored",
      );
      if (scenario === "bad-build") {
        assert(
          manager.timerFires > 0,
          "rollback must be performed by the independent timer service",
        );
        for (const phase of ["armed", "swapped", "restarting", "rolled_back"])
          assert(seen.has(phase), `missing phase ${phase}`);
        if (mode === "bump") {
          const restored = await eventually("rolled-back node did not reconnect", async () => {
            check();
            const row = (await client.nodes.list()).nodes.find(
              (candidate) => candidate.id === node.id,
            );
            const connection = observer.connections.at(-1);
            if (
              row?.connection !== "ONLINE" ||
              row.version !== release.version ||
              !connection?.helloOk ||
              connection === originalConnection ||
              connection.closed
            )
              return null;
            return { row, connection };
          });
          assert.equal(restored.row.relayAccess, "update_only");
          assert.equal(restored.connection.nodeProtocol, release.relayProtocol);
          assert.equal(restored.connection.updateOnly, true);
          assert.equal(restored.connection.helloOk.access, "update_only");
          assert.equal(restored.connection.helloOk.serverProtocolVersion, serverProtocol.version);
          assert.equal(restored.connection.helloOk.protocolVersion, release.relayProtocol);
          assert.equal(restored.connection.helloOk.definitionSync, "none");
        }
      } else {
        assert.equal(completed.latest.reason, "checksum_mismatch");
        assert(
          !seen.has("armed") && !seen.has("swapped"),
          "checksum mismatch reached installation",
        );
        assert.equal(manager.timerFires ?? 0, 0);
        assert.equal(manager.relay, originalRelay, "checksum failure restarted the old relay");
        assert(
          manager.relay.exitCode === null && manager.relay.signalCode === null,
          "checksum failure stopped old relay",
        );
      }
    }
    await eventually("server did not acknowledge the terminal update report", () =>
      observer.acknowledgements.some((frame) => frame.updateId === update.id),
    );
    check();
    console.log(`PASS ${label}`);
  } catch (error) {
    console.error(error);
    console.error(
      `FAIL ${label}\nserver:\n${server.log.text}\nrelay:\n${manager.relay?.log ?? ""}\nsystemctl:\n${await readFile(join(manager.directory, "systemctl.log"), "utf8").catch(() => "")}`,
    );
    throw error;
  } finally {
    await cleanupSteps([
      async () => {
        await manager.close();
        managers.delete(manager);
      },
      () => processes.stop(server.child),
      async () => {
        await observer.close();
        resources.delete(observer);
      },
      async () => {
        await artifactServer.close();
        resources.delete(artifactServer);
      },
    ]);
  }
}

await runWithCleanup(
  async () => {
    console.log(
      `Update channel compatibility: ${releases.map((release) => release.version).join(", ")}; ${values.mode ?? "current + bump"}`,
    );
    builds = await prepareBuilds({
      root,
      directory,
      processes,
      env: childBaseEnv,
      bump: values.mode !== "current",
      releaseProtocols: releases.map((release) => release.relayProtocol),
    });
    for (const mode of values.mode ? [values.mode] : ["current", "bump"]) {
      for (const scenario of ["good", "bad-build", "checksum"]) {
        const artifacts = join(directory, "artifacts", mode, scenario);
        await mkdir(artifacts, { recursive: true });
        let binary = builds[mode].binary;
        if (scenario === "bad-build") {
          binary = join(artifacts, "bad-wsmp");
          await writeFile(
            binary,
            `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 'wsmp ${builds.version}'; exit 0; fi\nexit 42\n`,
            { mode: 0o755 },
          );
        }
        const { file } = await packageArtifact({
          directory: artifacts,
          binary,
          processes,
          env: childBaseEnv,
        });
        if (scenario === "checksum")
          await writeFile(join(artifacts, file), "These bytes do not match sha256.sum.\n");
        for (const release of releases) await runCase(release, mode, scenario, artifacts);
      }
    }
    await builds.assertUnchanged();
    console.log("Update channel compatibility matrix passed.");
  },
  async () => {
    clearTimeout(timeout);
    await cleanup();
  },
);
