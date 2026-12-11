import { execFileSync, type SpawnSyncReturns, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Exercise the actual workflow step so repackaging cannot silently leave stale
// cargo-dist hashes (global installers and sha256.sum consume that manifest).
const workflow = readFileSync(join(import.meta.dirname, "release.yml"), "utf8");
const step = workflow.split(
  "      - name: Verify static musl binaries and include their licence notice\n",
)[1];
if (!step) throw new Error("missing musl packaging step");
const script = step
  // The step ends at the next step (or the comment above it), at six spaces.
  .split(/\n {6}(?=- |# )/)[0]
  .split("        run: |\n")[1]
  ?.replace(/^ {10}/gm, "");
if (!script) throw new Error("missing musl packaging script");

const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
const target = "x86_64-unknown-linux-musl";
const archiveName = `wsmp-${target}.tar.xz`;
const checksumName = `${archiveName}.sha256`;
const notice = "fixture musl copyright and permission notice\n";
const canRun =
  process.platform === "linux" &&
  ["bash", "tar", "xz", "python3"].every(
    (command) => spawnSync("sh", ["-c", `command -v ${command}`]).status === 0,
  );

function fixture(
  readelf: string,
  check: (root: string, archive: string, run: SpawnSyncReturns<string>) => void,
) {
  const root = mkdtempSync(join(tmpdir(), "wsmp-musl-release-"));
  try {
    const dist = join(root, "target/distrib");
    const source = join(root, "source");
    const stubs = join(root, "stubs");
    mkdirSync(dist, { recursive: true });
    mkdirSync(join(source, `wsmp-${target}`), { recursive: true });
    mkdirSync(stubs);
    writeFileSync(join(source, `wsmp-${target}/wsmp`), "fixture binary");
    const archive = join(dist, archiveName);
    execFileSync("tar", ["-cJf", archive, "-C", source, `wsmp-${target}`]);
    writeFileSync(join(dist, checksumName), "old checksum\n");
    writeFileSync(
      join(root, "dist-manifest.json"),
      JSON.stringify({
        artifacts: {
          [archiveName]: { checksum: checksumName, checksums: { sha256: "old" }, assets: [] },
          [checksumName]: { kind: "checksum" },
          "wsmp-x86_64-unknown-linux-gnu.tar.xz": { checksums: { sha256: "gnu-unchanged" } },
        },
      }),
    );
    const stub = (name: string, body: string) =>
      writeFileSync(join(stubs, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    stub("file", "exit 0");
    stub("readelf", readelf);
    // Only the system licence source is replaced; tar/python/hash work is real.
    stub("cp", `printf '%s\\n' 'fixture musl copyright and permission notice' > "$2"`);
    const run = spawnSync("bash", ["-c", script], {
      cwd: root,
      encoding: "utf8",
      env: { PATH: `${stubs}:/usr/bin:/bin`, RELEASE_TARGETS: target, TMPDIR: root },
    });
    check(root, archive, run);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe.skipIf(!canRun)("musl release packaging", () => {
  it("ships the musl notice and refreshes archive and manifest checksums", () => {
    fixture("echo 'no dynamic linkage'", (root, archive, run) => {
      expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
      expect(
        execFileSync("tar", ["-xOJf", archive, `wsmp-${target}/musl-COPYRIGHT.txt`], {
          encoding: "utf8",
        }),
      ).toBe(notice);
      const checksum = join(root, "target/distrib", checksumName);
      expect(readFileSync(checksum, "utf8")).toBe(`${hash(archive)} *${archiveName}\n`);
      const manifest = JSON.parse(readFileSync(join(root, "dist-manifest.json"), "utf8"));
      expect(manifest.artifacts[archiveName].checksums.sha256).toBe(hash(archive));
      expect(manifest.artifacts[checksumName].checksums.sha256).toBe(hash(checksum));
      expect(manifest.artifacts[archiveName].assets).toContainEqual({
        name: "musl-COPYRIGHT.txt",
        path: "musl-COPYRIGHT.txt",
        kind: "license",
      });
      expect(manifest.artifacts["wsmp-x86_64-unknown-linux-gnu.tar.xz"].checksums.sha256).toBe(
        "gnu-unchanged",
      );
    });
  });

  it.each([
    ["an ELF interpreter", '[ "$1" != -lW ] || echo INTERP'],
    ["a shared-library dependency", "[ \"$1\" != -dW ] || echo '(NEEDED)'"],
    ["unreadable ELF headers", "exit 1"],
    ["an unreadable dynamic section", '[ "$1" != -dW ]'],
  ])("rejects %s before repackaging or changing checksums", (_name, readelf) => {
    fixture(readelf, (root, archive, run) => {
      expect(run.status).not.toBe(0);
      expect(readFileSync(join(root, "target/distrib", checksumName), "utf8")).toBe(
        "old checksum\n",
      );
      expect(execFileSync("tar", ["-tJf", archive], { encoding: "utf8" })).not.toContain(
        "musl-COPYRIGHT.txt",
      );
      const manifest = JSON.parse(readFileSync(join(root, "dist-manifest.json"), "utf8"));
      expect(manifest.artifacts[archiveName].checksums.sha256).toBe("old");
    });
  });
});

describe.skipIf(process.platform !== "linux")("GNU glibc floor check", () => {
  const checker = join(import.meta.dirname, "../../apps/cli/scripts/check-glibc-floor.sh");
  function check(readelf: string, floor = "2.34") {
    const root = mkdtempSync(join(tmpdir(), "wsmp-glibc-floor-"));
    try {
      const stubs = join(root, "stubs");
      mkdirSync(stubs);
      writeFileSync(join(stubs, "readelf"), `#!/bin/sh\n${readelf}\n`, { mode: 0o755 });
      return spawnSync("bash", [checker, join(root, "wsmp"), floor], {
        encoding: "utf8",
        env: { PATH: `${stubs}:/usr/bin:/bin` },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
  const needs = (...versions: string[]) =>
    `printf '%s\\n' 'Version needs section' ${versions
      .map((v) => `'  0x0010:   Name: ${v}  Flags: none  Version: 2'`)
      .join(" ")}`;

  it("passes a binary whose newest GLIBC_ need is at or below the floor", () => {
    const run = check(needs("GLIBC_2.2.5", "GLIBC_2.17", "GLIBC_2.34", "GLIBC_PRIVATE"));
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("newest glibc symbol version 2.34 (floor 2.34)");
  });

  it("fails a binary that needs a newer glibc, comparing versions numerically", () => {
    for (const newest of ["GLIBC_2.35", "GLIBC_2.100", "GLIBC_3.0"]) {
      const run = check(needs("GLIBC_2.9", newest));
      expect(run.status).toBe(1);
      expect(run.stderr).toContain("above the 2.34 floor");
    }
  });

  it("fails without glibc needs, when readelf fails, or on a malformed floor", () => {
    expect(check(needs()).status).toBe(1);
    expect(check("exit 1").status).not.toBe(0);
    expect(check(needs("GLIBC_2.17"), "2").status).toBe(2);
  });
});

// A dry run (`dry_run: true`) must not be able to publish, push, tag, attest or write a release.
// Every job that can is skipped by its `if:` in a dry run, whatever its needs' results were, and
// nothing else gets a write scope, runs a publishing command or saves a cache.

/** Each job's text, keyed by its id (two-space keys under `jobs:`). */
function jobBlocks(text: string) {
  const body = text.split("\njobs:\n")[1] ?? "";
  // Every line indented exactly two spaces under `jobs:` (comments aside) must be a job id, so no
  // job can hide inside the block before it.
  for (const line of body.split("\n")) {
    if (/^ {2}[^ #]/.test(line)) expect(line).toMatch(/^ {2}[A-Za-z_][\w-]*:$/);
  }
  return new Map(
    body
      .split(/\n(?= {2}[A-Za-z_][\w-]*:\n)/)
      .map((block) => [block.match(/^\s*([A-Za-z_][\w-]*):\n/)?.[1] ?? "", block] as const)
      .filter(([name]) => name),
  );
}

/** A job's `if:` expression without `${{ }}`, folded onto one line; "" when it has none. */
function conditionOf(block: string) {
  const m = block.match(/\n {4}if: (>-\n(?: {6}.*(?:\n|$))+|.*)/);
  if (!m?.[1]) return "";
  return m[1]
    .replace(/^>-\n/, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\$\{\{(.*)\}\}$/, "$1")
    .trim();
}

/** The `needs:` of a job, as a list. */
function needsOf(block: string) {
  const list = block.match(/\n {4}needs:\n((?: {6}- .*\n)+)/);
  if (list?.[1]) return [...list[1].matchAll(/- ([\w-]+)/g)].map((m) => m[1] ?? "");
  const one = block.match(/\n {4}needs: ([\w-]+)\n/);
  return one?.[1] ? [one[1]] : [];
}

type Result = "success" | "failure" | "skipped" | "cancelled";
type Value = string | boolean | number;
/** Workflow state a job's direct needs do not show: a failed ancestor, a cancelled run. */
type RunState = { ancestorFailed: boolean; cancelled: boolean };

/** GitHub's `==`: strings compare case-insensitively; mixed types compare as numbers. */
function looseEquals(a: Value, b: Value) {
  if (typeof a === "string" && typeof b === "string") return a.toLowerCase() === b.toLowerCase();
  if (typeof a === typeof b) return a === b;
  return toNumber(a) === toNumber(b);
}

/**
 * Number conversion for mixed-type `==`: booleans, numbers, the empty string (0) and plain
 * decimals only. GitHub's other string forms (hex, octal, exponents) are not modelled: they throw,
 * so a condition relying on them fails this test instead of being judged by a guess.
 */
function toNumber(v: Value) {
  if (typeof v === "boolean") return Number(v);
  if (typeof v === "number") return v;
  const t = v.trim();
  if (t === "") return 0;
  if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(t)) return Number(t);
  throw new Error(`string-to-number conversion of '${v}' is not modelled`);
}

/**
 * Evaluates the subset of GitHub Actions expressions the release jobs use: `!`, `&&`, `||`,
 * `==`, `!=`, parentheses, status functions, `inputs.*`, `needs.<job>.result`, booleans and
 * string literals. Anything else throws, so a new construct must be taught here before it is trusted.
 */
function evaluate(
  expression: string,
  context: { inputs: Record<string, Value>; needs: Record<string, Result>; state?: RunState },
) {
  const tokens = expression.match(
    /'[^']*'|&&|\|\||==|!=|!|\(|\)|-?\d+(?:\.\d+)?|[A-Za-z_][\w.-]*\(\)|[A-Za-z_][\w.-]*/g,
  );
  if (!tokens || tokens.join("").replace(/\s/g, "") !== expression.replace(/\s/g, "")) {
    throw new Error(`cannot tokenize: ${expression}`);
  }
  let i = 0;
  const results = Object.values(context.needs);
  const state = context.state ?? { ancestorFailed: false, cancelled: false };
  const succeeded =
    !state.cancelled && !state.ancestorFailed && results.every((r) => r === "success");
  const truthy = (v: Value) => v !== false && v !== "" && v !== 0 && !Number.isNaN(v);
  function primary(): Value {
    const t = tokens?.[i++];
    if (t === "(") {
      const v = or();
      if (tokens?.[i++] !== ")") throw new Error(`missing ) in ${expression}`);
      return v;
    }
    if (t === "!") return !truthy(primary());
    if (t === "always()") return true;
    if (t === "cancelled()") return state.cancelled;
    if (t === "failure()") return state.ancestorFailed || results.includes("failure");
    if (t === "success()") return succeeded;
    if (t === "true" || t === "false") return t === "true";
    if (t && /^-?\d/.test(t)) return Number(t);
    if (t?.startsWith("'")) return t.slice(1, -1);
    if (t?.startsWith("inputs.")) {
      const v = context.inputs[t.slice("inputs.".length)];
      if (v === undefined) throw new Error(`unknown ${t}`);
      return v;
    }
    const need = t?.match(/^needs\.([a-z0-9-]+)\.result$/);
    if (need?.[1]) {
      const v = context.needs[need[1]];
      if (v === undefined) throw new Error(`${t} is not in needs`);
      return v;
    }
    throw new Error(`unsupported token ${t} in ${expression}`);
  }
  function comparison(): Value {
    const left = primary();
    const op = tokens?.[i];
    if (op === "==" || op === "!=") {
      i++;
      const right = primary();
      return op === "==" ? looseEquals(left, right) : !looseEquals(left, right);
    }
    return left;
  }
  function and(): Value {
    let v = comparison();
    while (tokens?.[i] === "&&") {
      i++;
      const r = comparison();
      v = truthy(v) ? r : v;
    }
    return v;
  }
  function or(): Value {
    let v = and();
    while (tokens?.[i] === "||") {
      i++;
      const r = and();
      v = truthy(v) ? v : r;
    }
    return v;
  }
  const v = or();
  if (i !== tokens.length) throw new Error(`trailing tokens in ${expression}`);
  // Without a status function, GitHub runs the job only on success().
  const hasStatus = /\b(always|success|failure|cancelled)\(\)/.test(expression);
  return truthy(v) && (hasStatus || succeeded);
}

/** Every combination of results for these needs. */
function* outcomes(needs: string[]): Generator<Record<string, Result>> {
  const all: Result[] = ["success", "failure", "skipped", "cancelled"];
  const total = all.length ** needs.length;
  for (let n = 0; n < total; n++) {
    const combo: Record<string, Result> = {};
    let k = n;
    for (const need of needs) {
      combo[need] = all[k % all.length] ?? "success";
      k = Math.floor(k / all.length);
    }
    yield combo;
  }
}

/** Whether a job could run in a dry run, for any results of its needs and any run state. */
function runsInDryRun(block: string) {
  const condition = conditionOf(block) || "success()";
  const needs = needsOf(block);
  for (const needResults of outcomes(needs)) {
    for (const ancestorFailed of [false, true]) {
      for (const cancelled of [false, true]) {
        for (const publishLatest of [true, false]) {
          const inputs = { dry_run: true, publish_latest: publishLatest, version: "v1.0.1" };
          const state = { ancestorFailed, cancelled };
          if (evaluate(condition, { inputs, needs: needResults, state })) return true;
        }
      }
    }
  }
  return false;
}

describe("release dry run", () => {
  const jobs = jobBlocks(workflow);
  const preflight = readFileSync(join(import.meta.dirname, "release-preflight.yml"), "utf8");
  const publishing = ["build-container", "stage-container", "draft-cli-release", "publish-release"];
  const dryRunOnly = ["build-container-dry-run"];
  const shared = [
    "validate",
    "release-preflight",
    "plan-cli-release",
    "build-cli-local-artifacts",
    "build-cli-global-artifacts",
    "check-cli-release",
    "release-summary",
  ];

  it("knows every job, so a new one is classified here before it ships", () => {
    expect([...jobs.keys()].sort()).toEqual([...publishing, ...dryRunOnly, ...shared].sort());
  });

  it("has a dry_run input that defaults to false", () => {
    expect(workflow).toMatch(
      /\n {6}dry_run:\n {8}description: .+\n {8}required: false\n {8}default: false\n {8}type: boolean\n/,
    );
  });

  it("is read-only at the workflow level", () => {
    expect(workflow).toMatch(/\npermissions:\n {2}contents: read\n\n/);
  });

  it("skips every publishing job in a dry run, whatever its needs' results", () => {
    for (const name of publishing) {
      const block = jobs.get(name) ?? "";
      expect(conditionOf(block), name).not.toBe("");
      expect(runsInDryRun(block), name).toBe(false);
    }
  });

  it("would catch a publishing job that a dry run can reach", () => {
    const block = jobs.get("publish-release") ?? "";
    for (const mutated of [
      block.replace("!inputs.dry_run", "(!inputs.dry_run || true)"),
      block.replace("!inputs.dry_run", "true"),
      block.replace(/\n {4}if: .*/, ""),
    ]) {
      expect(mutated).not.toBe(block);
      expect(runsInDryRun(mutated)).toBe(true);
    }
    const homebrew = jobs.get("publish-release") ?? "";
    expect(runsInDryRun(homebrew.replace(/\n {4}if: .*/, ""))).toBe(true);
    // GitHub coerces `==` operands and compares strings case-insensitively.
    for (const condition of [
      "always() && inputs.dry_run == '1'",
      "always() && inputs.dry_run == 1",
      "always() && needs.validate.result == 'SUCCESS'",
    ]) {
      const mutated = homebrew.replace(/\n {4}if: .*/, `\n    if: \${{ ${condition} }}`);
      expect(runsInDryRun(mutated), condition).toBe(true);
    }
    // Number forms the evaluator does not model fail the test rather than pass it.
    for (const condition of [
      "always() && inputs.dry_run != '0b1'",
      "always() && inputs.dry_run == '0x1'",
      "always() && inputs.dry_run == '0o1'",
      "always() && inputs.dry_run != '0X1'",
      "always() && inputs.dry_run == '1e0'",
    ]) {
      const mutated = homebrew.replace(/\n {4}if: .*/, `\n    if: \${{ ${condition} }}`);
      expect(() => runsInDryRun(mutated), condition).toThrow(/is not modelled/);
    }
    // A failed ancestor reaches failure() even when the direct needs only show it as skipped.
    const container = jobs.get("stage-container") ?? "";
    for (const condition of [
      "failure() && needs.build-container.result == 'skipped'",
      "cancelled()",
    ]) {
      const mutated = container.replace(/\n {4}if: .*/, `\n    if: \${{ ${condition} }}`);
      expect(runsInDryRun(mutated), condition).toBe(true);
    }
  });

  it("classifies a job id the inventory would otherwise miss", () => {
    const extra = `${workflow}\n  deploy_cli:\n    needs: validate\n    runs-on: ubuntu-latest\n`;
    expect([...jobBlocks(extra).keys()]).toContain("deploy_cli");
    expect(runsInDryRun(jobBlocks(extra).get("deploy_cli") ?? "")).toBe(true);
  });

  it("runs the dry-run jobs and the summary in a dry run once their needs succeed", () => {
    const succeeded = (name: string) =>
      Object.fromEntries(needsOf(jobs.get(name) ?? "").map((n) => [n, "success" as Result]));
    for (const name of dryRunOnly) {
      const block = jobs.get(name) ?? "";
      const inputs = { dry_run: true, publish_latest: true, version: "v1.0.1" };
      expect(evaluate(conditionOf(block), { inputs, needs: succeeded(name) }), name).toBe(true);
      const real = { ...inputs, dry_run: false };
      expect(evaluate(conditionOf(block), { inputs: real, needs: succeeded(name) }), name).toBe(
        false,
      );
    }
    const summary = jobs.get("release-summary") ?? "";
    const needs = Object.fromEntries(
      needsOf(summary).map((n) => [n, (publishing.includes(n) ? "skipped" : "success") as Result]),
    );
    const inputs = { dry_run: true, publish_latest: true, version: "v1.0.1" };
    expect(evaluate(conditionOf(summary), { inputs, needs })).toBe(true);
  });

  it("keeps write scopes, publishing commands and cache saves in the publishing jobs", () => {
    const forbidden = [
      /: write\b/,
      /docker login/,
      /push=true/,
      /push:\s*true/,
      /imagetools create/,
      /gh release (create|edit|upload|delete)/,
      /scripts\/(github-release|publish-image-tags)\.sh/,
      /dist host[^\n]*--steps=(upload|release|announce)/,
      /actions\/attest/,
      /git push/,
      // A command, not prose: every job tags only locally, for dist.
      /git tag (?!--force "\$\{\{ needs\.(validate|plan-cli-release)\.outputs\.tag \}\}" "\$\{\{ github\.sha \}\}")/,
      /HOMEBREW_TAP_TOKEN/,
      /cache-to:/,
    ];
    for (const [name, block] of jobs) {
      if (publishing.includes(name)) continue;
      for (const pattern of forbidden) {
        expect(block, `${name} matches ${pattern}`).not.toMatch(pattern);
      }
    }
    for (const pattern of forbidden) expect(preflight).not.toMatch(pattern);
    // `dist host --steps=create` only plans with GitHub hosting (`gh release create` makes the
    // release), and runs with the read-only token.
    expect(jobs.get("plan-cli-release")).toMatch(/dist host --steps=create /);
  });

  it("saves no cache in a dry run", () => {
    expect(jobs.get("release-preflight")).toMatch(/save-cache: \$\{\{ !inputs\.dry_run \}\}\n/);
    expect(preflight).toMatch(/\n {6}save-cache:\n(?: {8}.*\n)* {8}type: boolean\n/);
    const caches = [...preflight.matchAll(/uses: (Swatinem\/rust-cache|actions\/cache)@/g)];
    expect(caches).toHaveLength(1);
    expect(preflight).toMatch(/save-if: \$\{\{ inputs\.save-cache \}\}\n/);
    const container = jobs.get("build-container-dry-run") ?? "";
    expect(container).toContain("cache-binary: false");
    expect(container).toContain("cache: 'false'");
    expect(container).not.toContain("cache-to");
    const trivy = container.split("aquasecurity/trivy-action@").length - 1;
    expect(container.split("cache: 'false'").length - 1).toBe(trivy);
  });

  it("builds both container platforms without pushing", () => {
    const block = jobs.get("build-container-dry-run") ?? "";
    expect(block).toMatch(/push: false\n/);
    expect(block).toMatch(/platform: linux\/amd64/);
    expect(block).toMatch(/platform: linux\/arm64/);
    expect(block).toContain("aquasecurity/trivy-action@");
  });

  it("refuses a released version unless it is a dry run", () => {
    const block = jobs.get("validate") ?? "";
    expect(block).toMatch(/git ls-remote --tags origin "refs\/tags\/\$tag"/);
    expect(block).toMatch(/gh release view "\$tag"/);
    expect(block).toMatch(
      /if \[ "\$DRY_RUN" = "true" \]; then\n\s+echo "::notice::\$tag is already released[^\n]*\n\s+else\n\s+echo "::error::\$tag is already released[^\n]*\n\s+exit 1/,
    );
  });

  it("blocks publication on any unsuccessful build, scan, check or draft", () => {
    const gates = [
      "validate",
      "release-preflight",
      "build-container",
      "stage-container",
      "plan-cli-release",
      "build-cli-local-artifacts",
      "build-cli-global-artifacts",
      "check-cli-release",
      "draft-cli-release",
    ];
    const inputs = { dry_run: false, publish_latest: true, version: "v1.0.1" };
    function result(name: string, stopAt?: string, stopped: Result = "failure"): Result {
      const block = jobs.get(name);
      if (!block) throw new Error(`Unknown job ${name}`);
      const needs = Object.fromEntries(
        needsOf(block).map((need) => [need, result(need, stopAt, stopped)]),
      );
      // cargo-dist supplies the local matrix for this release.
      const condition = (conditionOf(block) || "success()").replace(
        "fromJson(needs.plan-cli-release.outputs.val).ci.github.artifacts_matrix.include != null",
        "true",
      );
      if (!evaluate(condition, { inputs, needs })) return "skipped";
      return name === stopAt ? stopped : "success";
    }

    expect(result("publish-release")).toBe("success");
    for (const gate of gates) {
      for (const outcome of ["failure", "skipped", "cancelled"] as const) {
        expect(result("publish-release", gate, outcome), `${gate} ${outcome}`).toBe("skipped");
      }
    }
  });

  it("stages by digest and checks promotion targets before publishing", () => {
    expect(jobs.get("build-container")).toContain("push-by-digest=true");
    const index = jobs.get("stage-container") ?? "";
    expect(index).toContain('imagetools create --tag "$IMAGE@$digest"');
    expect(index).not.toMatch(/--tag "\$IMAGE:/);
    const publish = jobs.get("publish-release") ?? "";
    expect(publish).toMatch(
      /publish-image-tags\.sh check[\s\S]+github-release\.sh publish[\s\S]+publish-image-tags\.sh publish[\s\S]+git push origin HEAD:main/,
    );
    const draft = jobs.get("draft-cli-release") ?? "";
    expect(draft).toMatch(
      /continue-on-error: true[\s\S]+attest\.outcome == 'failure'[\s\S]+Attest CLI build provenance \(retry\)[\s\S]+github-release\.sh draft/,
    );
    expect(draft.match(/uses: actions\/attest@/g)).toHaveLength(2);
    expect(jobs.get("check-cli-release")).toContain(
      'run: |\n          bash apps/cli/scripts/check-release-artifacts.sh bundle/assets "$RELEASE_TAG"',
    );
  });
});

describe.skipIf(process.platform !== "linux")("CLI release artifact check", () => {
  const checker = join(import.meta.dirname, "../../apps/cli/scripts/check-release-artifacts.sh");
  const archives = [
    "wsmp-x86_64-unknown-linux-gnu.tar.xz",
    "wsmp-aarch64-unknown-linux-gnu.tar.xz",
    "wsmp-x86_64-unknown-linux-musl.tar.xz",
    "wsmp-aarch64-unknown-linux-musl.tar.xz",
    "wsmp-aarch64-apple-darwin.tar.xz",
    "wsmp-x86_64-apple-darwin.tar.xz",
    "wsmp-x86_64-pc-windows-msvc.zip",
    "source.tar.gz",
  ];
  const tag = "v1.2.3";
  const repo = "FlyCockpit/ws-model-proxy";
  function check(change: (dir: string) => void = () => {}, dispatchRepo = repo) {
    const dir = mkdtempSync(join(tmpdir(), "wsmp-release-artifacts-"));
    try {
      for (const archive of archives) {
        const path = join(dir, archive);
        writeFileSync(path, `fixture ${archive}`);
        writeFileSync(`${path}.sha256`, `${hash(path)} *${archive}\n\n`);
      }
      for (const file of ["dist-manifest.json", "wsmp-installer.sh", "wsmp-installer.ps1"]) {
        writeFileSync(join(dir, file), "fixture");
      }
      const pins = archives
        .filter((archive) => /darwin|gnu/.test(archive))
        .map(
          (archive) =>
            `  url "https://github.com/${repo}/releases/download/${tag}/${archive}"\n  sha256 "${hash(join(dir, archive))}"`,
        );
      writeFileSync(
        join(dir, "wsmp.rb"),
        `class Wsmp < Formula\n  version "1.2.3"\n${pins.join("\n")}\nend\n`,
      );
      // cargo-dist's file ends with a blank line, which a strict check refuses.
      writeFileSync(
        join(dir, "sha256.sum"),
        `${archives.map((a) => `${hash(join(dir, a))} *${a}`).join("\n")}\n\n`,
      );
      change(dir);
      const run = spawnSync("bash", [checker, dir, tag], {
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin", GITHUB_REPOSITORY: dispatchRepo },
      });
      return { run, sums: readFileSync(join(dir, "sha256.sum"), "utf8") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("passes a complete release and leaves sha256.sum strict", () => {
    const { run, sums } = check();
    expect(run.status, `${run.stdout}${run.stderr}`).toBe(0);
    expect(sums.endsWith("\n\n")).toBe(false);
  });

  it("rejects a fork formula that still downloads from upstream", () => {
    const { run } = check(undefined, "fixture/ws-model-proxy");
    expect(run.status).toBe(1);
    expect(run.stdout).toContain("wsmp.rb does not pin the checked archive");
  });

  it("fails on a missing archive, a missing entry or a mismatch", () => {
    const missing = check((dir) => rmSync(join(dir, archives[4] ?? "")));
    expect(missing.run.status).toBe(1);
    expect(missing.run.stdout).toContain(`${archives[4]} is missing`);

    const unlisted = check((dir) => {
      const path = join(dir, "sha256.sum");
      const kept = readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => !line.endsWith(archives[6] ?? ""));
      writeFileSync(path, kept.join("\n"));
    });
    expect(unlisted.run.status).toBe(1);
    expect(unlisted.run.stdout).toContain(`sha256.sum needs one valid entry for ${archives[6]}`);

    const changed = check((dir) => writeFileSync(join(dir, archives[0] ?? ""), "tampered"));
    expect(changed.run.status).not.toBe(0);
  });
});

describe.skipIf(process.platform !== "linux" || spawnSync("jq", ["--version"]).status !== 0)(
  "GitHub release transitions",
  () => {
    it("replaces only this run's draft, then recovers a lost publish response without editing a public release", () => {
      const dir = mkdtempSync(join(tmpdir(), "wsmp-draft-"));
      try {
        const assets = join(dir, "assets");
        mkdirSync(assets);
        const manifest = join(assets, "dist-manifest.json");
        const output = join(dir, "outputs");
        const stateFile = join(dir, "state.json");
        const commit = "a".repeat(40);
        const marker = "<!-- wsmp-release-run:42 -->";
        writeFileSync(
          manifest,
          JSON.stringify({ announcement_title: "Test", announcement_is_prerelease: false }),
        );
        writeFileSync(join(dir, "notes.md"), marker);
        const draft = {
          id: 12,
          tag_name: "v1.2.3",
          target_commitish: commit,
          draft: true,
          prerelease: false,
          name: "Test",
          body: marker,
          assets: [
            {
              id: 13,
              name: "dist-manifest.json",
              state: "uploaded",
              digest: `sha256:${hash(manifest)}`,
            },
          ],
        };
        const initial = {
          release: { ...draft, body: "<!-- wsmp-release-run:41 -->" },
          draft,
          commit: "",
          calls: [] as string[],
        };
        writeFileSync(stateFile, JSON.stringify(initial));
        writeFileSync(
          join(dir, "gh"),
          `#!/usr/bin/env node
const fs = require("node:fs");
const state = JSON.parse(fs.readFileSync(process.env.STATE));
const args = process.argv.slice(2);
const endpoint = args.find((arg) => arg.startsWith("repos/")) ?? "";
let reply;
if (args[0] === "release" && args[1] === "create" && args.includes("--draft")) {
  state.calls.push("create");
  state.release = state.draft;
} else if (endpoint.includes("/matching-refs/")) {
  reply = state.commit ? [{ref: "refs/tags/v1.2.3", object: {type: "commit", sha: state.commit}}] : [];
} else if (endpoint.endsWith("/releases?per_page=100")) {
  reply = state.release ? [state.release] : [];
} else if (endpoint.endsWith("/releases/12") && args.includes("DELETE")) {
  state.calls.push("delete");
  state.release = null;
} else if (endpoint.endsWith("/releases/12") && args.includes("PATCH")) {
  if (!state.release.draft || !args.includes("draft=false")) process.exit(2);
  state.calls.push("publish");
  state.release.draft = false;
  state.commit = state.release.target_commitish;
  fs.writeFileSync(process.env.STATE, JSON.stringify(state));
  process.exit(1);
} else if (endpoint.endsWith("/releases/12") || endpoint.endsWith("/releases/tags/v1.2.3")) {
  reply = state.release;
} else {
  process.exit(2);
}
fs.writeFileSync(process.env.STATE, JSON.stringify(state));
if (reply !== undefined) console.log(JSON.stringify(reply));
`,
          { mode: 0o755 },
        );
        const script = join(import.meta.dirname, "../../apps/cli/scripts/github-release.sh");
        function invoke(...args: string[]) {
          return spawnSync("bash", [script, ...args], {
            encoding: "utf8",
            env: {
              PATH: `${dir}:${process.env.PATH}`,
              STATE: stateFile,
              GITHUB_REPOSITORY: "fixture/wsmp",
              GITHUB_SHA: commit,
              GITHUB_RUN_ID: "42",
              GITHUB_OUTPUT: output,
            },
          });
        }

        const foreign = invoke("draft", "v1.2.3", dir);
        expect(foreign.status).toBe(1);
        expect(foreign.stderr).toContain("draft from another release attempt");
        expect(JSON.parse(readFileSync(stateFile, "utf8")).calls).toEqual([]);
        writeFileSync(stateFile, JSON.stringify({ ...initial, release: draft }));
        const staged = invoke("draft", "v1.2.3", dir);
        expect(staged.status, staged.stderr).toBe(0);
        const fingerprint = /^assets=([a-f0-9]{64})$/m.exec(readFileSync(output, "utf8"))?.[1];
        expect(fingerprint).toBeDefined();
        expect(invoke("publish", "v1.2.3", "12", "0".repeat(64)).stderr).toContain(
          "checked draft changed",
        );
        expect(JSON.parse(readFileSync(stateFile, "utf8")).calls).toEqual(["delete", "create"]);
        expect(invoke("publish", "v1.2.3", "12", fingerprint ?? "").status).toBe(1);
        const retry = invoke("publish", "v1.2.3", "12", fingerprint ?? "");
        expect(retry.status, retry.stderr).toBe(0);
        expect(JSON.parse(readFileSync(stateFile, "utf8")).calls).toEqual([
          "delete",
          "create",
          "publish",
        ]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  },
);
