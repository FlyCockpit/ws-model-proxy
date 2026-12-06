import assert from "node:assert/strict";
import { chmod, copyFile, cp, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { currentProtocol, patchProtocol, patchProtocolBump, patchTestBuild } from "./patch.mjs";
import { sha256, TARGET } from "./releases.mjs";

/** Copy working sources, including uncommitted implementation work. No git worktree,
 * shared node_modules, target directory or source mutation is used by the scratch builds.
 */
export async function prepareBuilds({ root, directory, processes, env, bump, releaseProtocols }) {
  const gitEnv = { ...env, GIT_OPTIONAL_LOCKS: "0" };
  const status = () =>
    processes.run(
      "git",
      ["status", "--porcelain", "--untracked-files=all"],
      { cwd: root, env: gitEnv },
      "source status",
    );
  const before = await status();
  const checkout = join(directory, "checkout");
  await mkdir(checkout);
  const files = await processes.run(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: root, env: gitEnv },
    "source file list",
  );
  for (const file of new Set(files.split("\0").filter(Boolean))) {
    const destination = resolve(checkout, file);
    assert(destination.startsWith(`${checkout}/`), "source path escaped scratch checkout");
    await mkdir(dirname(destination), { recursive: true });
    try {
      await cp(join(root, file), destination, { dereference: false });
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    } // tracked deletion
  }
  const version = await patchTestBuild(checkout);
  const protocol = await currentProtocol(checkout);
  assert.equal(await status(), before, "scratch patch changed real checkout status");
  const buildEnv = {
    ...env,
    WSMP_DISABLE_DOTENV: "1",
    CI: "true",
    AWS_LC_SYS_USE_SYSTEM: "0",
    AWS_LC_SYS_USE_SYSTEM_x86_64_unknown_linux_musl: "0",
    CARGO_TARGET_DIR: join(directory, "cargo-target"),
    CARGO_TARGET_X86_64_UNKNOWN_LINUX_MUSL_LINKER: "musl-gcc",
    CC_x86_64_unknown_linux_musl: "musl-gcc",
  };
  const options = { cwd: checkout, env: buildEnv };
  await processes.run(
    "pnpm",
    ["install", "--frozen-lockfile", "--ignore-scripts"],
    options,
    "scratch dependencies",
  );
  await processes.run(
    "pnpm",
    ["--filter", "@ws-model-proxy/db", "db:generate"],
    options,
    "scratch Prisma client",
  );
  const builds = { checkout, version, protocol };
  const buildServer = async (mode) => {
    process.stdout.write(`Building scratch ${mode} server\n`);
    await processes.run("pnpm", ["--filter", "server", "build"], options, `${mode} server build`);
    const output = join(checkout, "apps/server", `compat-${mode}-dist`);
    await rename(join(checkout, "apps/server/dist"), output);
    return { entry: join(output, "index.mjs") };
  };
  const build = async (mode) => {
    const server = await buildServer(mode);
    await processes.run(
      "cargo",
      [
        "build",
        "-p",
        "wsmp",
        "--release",
        "--locked",
        "--target",
        TARGET,
        "--manifest-path",
        "apps/cli/Cargo.toml",
      ],
      options,
      `${mode} CLI build`,
    );
    const binary = join(directory, `wsmp-${mode}`);
    await copyFile(join(buildEnv.CARGO_TARGET_DIR, TARGET, "release/wsmp"), binary);
    await chmod(binary, 0o755);
    const printed = await processes.run(
      binary,
      ["--version"],
      { env },
      `${mode} CLI version check`,
    );
    assert.equal(
      printed.trim(),
      `wsmp ${version}`,
      `${mode} CLI binary did not print expected version`,
    );
    return { ...server, binary };
  };
  builds.current = await build("current");
  if (bump) {
    builds.bumpProtocol = await patchProtocolBump(checkout);
    builds.bump = await build("bump");
  }
  builds.bootstraps = await prepareBootstrapBuilds({
    protocol,
    releaseProtocols,
    current: builds.current,
    patch: (version) => patchProtocol(checkout, version),
    buildServer,
  });
  assert.equal(await status(), before, "scratch builds changed real checkout status");
  builds.assertUnchanged = async () =>
    assert.equal(await status(), before, "real checkout status changed during compatibility run");
  return builds;
}

/** Release layout understood by both cargo-dist's installer and the 1.0.x updater. */
export async function packageArtifact({ directory, binary, processes, env }) {
  const folder = `wsmp-${TARGET}`;
  const content = join(directory, folder);
  await mkdir(content, { recursive: true });
  await copyFile(binary, join(content, "wsmp"));
  await chmod(join(content, "wsmp"), 0o755);
  const file = `${folder}.tar.xz`;
  await processes.run(
    "tar",
    ["-cJf", join(directory, file), "-C", directory, folder],
    { env },
    "package artifact",
  );
  const digest = sha256(await readFile(join(directory, file)));
  await writeFile(join(directory, "sha256.sum"), `${digest}  ${file}\n`);
  return { file, digest };
}

/** One bootstrap server per released relay; current protocol reuses the existing build. */
export async function prepareBootstrapBuilds({
  protocol,
  releaseProtocols,
  current,
  patch,
  buildServer,
}) {
  const bootstraps = new Map();
  for (const version of new Set(releaseProtocols)) {
    assert.match(version, /^\d{1,4}\.\d{1,4}$/);
    if (version === protocol.version) bootstraps.set(version, current);
    else {
      await patch(version);
      bootstraps.set(version, await buildServer(`bootstrap-${version}`));
    }
  }
  return bootstraps;
}
