import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadReleases } from "./releases.mjs";

const canonicalRepository = "https://github.com/FlyCockpit/ws-model-proxy.git";

/** Ignore prereleases, non-release tags and annotated tags' peeled duplicates. */
export function checkPublishedReleases(tags, releases) {
  const versions = new Set();
  for (const line of tags.split(/\r?\n/)) {
    const match =
      /(?:^|\s)(?:refs\/tags\/)?v((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))(?:\^\{\})?$/.exec(
        line.trim(),
      );
    if (match) versions.add(match[1]);
  }
  assert(
    versions.size,
    "No published vX.Y.Z tags found. Check the canonical repository and retry.",
  );
  const stable = [...versions]
    .filter((version) => Number(version.split(".")[0]) >= 1)
    .sort((a, b) => {
      const left = a.split(".").map(BigInt);
      const right = b.split(".").map(BigInt);
      for (let i = 0; i < 3; i++) {
        if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
      }
      return 0;
    });
  assert(
    stable.length,
    "No published stable tags >= v1.0.0 found. Check the canonical repository and retry.",
  );
  const pinned = new Set(releases.map((release) => release.version));
  for (const version of pinned) {
    assert(stable.includes(version), `Pinned CLI v${version} has no published stable tag.`);
  }
  for (const version of new Set([stable[0], stable.at(-1)])) {
    assert(
      pinned.has(version),
      `Published release v${version} is missing from apps/cli/tests/compat/released-cli.json. Pin the first and latest release for each relay protocol with verified archive checksums.`,
    );
  }
  return stable;
}

export async function checkReleases({
  env = process.env,
  exec = execFileSync,
  load = loadReleases,
  stdout = (message) => process.stdout.write(message),
  stderr = (message) => process.stderr.write(message),
} = {}) {
  if (env.WSMP_COMPAT_SKIP_RELEASE_CHECK === "1") {
    stderr(
      "WARNING: WSMP_COMPAT_SKIP_RELEASE_CHECK=1: SKIPPING published CLI pin checks. Use only for forks or offline work. This run does not prove release coverage.\n",
    );
    return;
  }
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  // Query the canonical repository even in shallow checkouts and forks. Fail on network errors.
  const tags = exec("git", ["ls-remote", "--tags", canonicalRepository], {
    cwd: root,
    encoding: "utf8",
    timeout: 30_000,
  });
  const releases = await load();
  const stable = checkPublishedReleases(tags, releases);
  stdout(
    `Verified ${releases.length} published CLI pins, including v${stable[0]} and v${stable.at(-1)}.\n`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await checkReleases();
}
