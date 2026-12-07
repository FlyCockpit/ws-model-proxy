import fs from "node:fs";
import path from "node:path";
import { config as loadEnv, parse as parseDotenv } from "dotenv";

// ---------------------------------------------------------------------------
// Pure helpers for resolving and loading the monorepo root `.env`.
//
// No import-time side effects — safe to unit-test and to call explicitly from
// configs that need a default export of their own (e.g. prisma.config.ts).
//
// Process entrypoints that only need the load can instead side-effect import:
//   import "@ws-model-proxy/env/load-dotenv";
// ---------------------------------------------------------------------------

/** Walk parents looking for the monorepo root (`pnpm-workspace.yaml`). */
export function findRepoRoot(startDir: string): string | null {
  let dir = startDir;
  for (let i = 0; i < 8; i++) {
    if (fs.existsSync(path.join(dir, "pnpm-workspace.yaml"))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

/**
 * Resolve the canonical root `.env` path.
 *
 * Prefers a workspace root found from `moduleDir`, then from `cwd`, then
 * falls back to `cwd/.env` for launches outside a recognizable monorepo layout.
 */
export function resolveRootEnvPath(options?: { moduleDir?: string; cwd?: string }): string {
  const moduleDir = options?.moduleDir ?? import.meta.dirname;
  const cwd = options?.cwd ?? process.cwd();

  const fromModule = findRepoRoot(moduleDir);
  if (fromModule) return path.join(fromModule, ".env");

  const fromCwd = findRepoRoot(cwd);
  if (fromCwd) return path.join(fromCwd, ".env");

  // Last resort: CWD (matches common `node` / `tsx` launches from the repo root).
  return path.resolve(cwd, ".env");
}

/** Load the root `.env` into `process.env` (existing keys win). */
export function loadRootDotenv(options?: { moduleDir?: string; cwd?: string }): string {
  const rootEnvPath = resolveRootEnvPath(options);
  // quiet: suppress dotenv's tip banners (tests / many entrypoints load this).
  loadEnv({ path: rootEnvPath, quiet: true });
  return rootEnvPath;
}

function findMatchingBrace(input: string, openBraceIndex: number): number {
  let depth = 1;
  for (let i = openBraceIndex + 1; i < input.length; i++) {
    const ch = input[i];
    if (ch === "\\" && input[i + 1] === "$") {
      i++;
      continue;
    }
    if (ch === "$" && input[i + 1] === "{") {
      depth++;
      i++;
      continue;
    }
    if (ch === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function expandEnvString(
  input: string,
  resolveVar: (name: string, seen: ReadonlySet<string>) => string | undefined,
  seen: ReadonlySet<string>,
): string {
  let out = "";
  for (let i = 0; i < input.length; ) {
    if (input[i] === "\\" && input[i + 1] === "$") {
      out += "$";
      i += 2;
      continue;
    }
    if (input[i] === "$" && input[i + 1] === "{") {
      const closeIndex = findMatchingBrace(input, i + 1);
      if (closeIndex < 0) {
        out += "${";
        i += 2;
        continue;
      }
      const inner = input.slice(i + 2, closeIndex);
      const match = /^([A-Za-z_][A-Za-z0-9_]*)(.*)$/s.exec(inner);
      if (!match) {
        out += input.slice(i, closeIndex + 1);
        i = closeIndex + 1;
        continue;
      }
      const varName = match[1]!;
      const rest = match[2] ?? "";
      if (rest === "") {
        out += resolveVar(varName, seen) ?? "";
      } else if (rest.startsWith(":-") || rest.startsWith("-")) {
        const value = resolveVar(varName, seen);
        const defaultStart = rest.startsWith(":-") ? 2 : 1;
        out += value ? value : expandEnvString(rest.slice(defaultStart), resolveVar, seen);
      } else if (rest.startsWith(":+") || rest.startsWith("+")) {
        const value = resolveVar(varName, seen);
        const altStart = rest.startsWith(":+") ? 2 : 1;
        out += value ? expandEnvString(rest.slice(altStart), resolveVar, seen) : "";
      } else {
        out += input.slice(i, closeIndex + 1);
      }
      i = closeIndex + 1;
      continue;
    }
    if (input[i] === "$") {
      const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(input.slice(i + 1));
      if (match) {
        out += resolveVar(match[0], seen) ?? "";
        i += 1 + match[0].length;
        continue;
      }
    }
    out += input[i]!;
    i++;
  }
  return out;
}

/**
 * Server-only fallback for local development when `VITE_APP_NAME` is configured
 * in `apps/web/.env*` rather than `process.env` or the repo-root `.env`.
 *
 * Reads `apps/web/.env*` in Vite's file precedence order (`.env` < `.env.local`
 * < `.env.<mode>` < `.env.<mode>.local`), expands `$VAR` / `${VAR:-default}`
 * references against the merged files (with `process.env` taking precedence),
 * and exports ONLY `VITE_APP_NAME` into `process.env`. Any existing
 * `process.env.VITE_APP_NAME` key (including an explicit blank override) wins.
 */
export function loadWebAppNameFallback(options?: {
  moduleDir?: string;
  cwd?: string;
  mode?: string;
}): string | undefined {
  if (Object.hasOwn(process.env, "VITE_APP_NAME") && process.env.VITE_APP_NAME !== undefined) {
    return process.env.VITE_APP_NAME;
  }

  const moduleDir = options?.moduleDir ?? import.meta.dirname;
  const cwd = options?.cwd ?? process.cwd();
  const repoRoot = findRepoRoot(moduleDir) ?? findRepoRoot(cwd);
  if (!repoRoot) return undefined;

  const webDir = path.join(repoRoot, "apps", "web");
  const mode = options?.mode ?? (process.env.NODE_ENV || "development");
  const candidates = [".env", ".env.local", `.env.${mode}`, `.env.${mode}.local`];

  const mergedFiles: Record<string, string> = {};
  for (const filename of candidates) {
    const filePath = path.join(webDir, filename);
    if (!fs.existsSync(filePath)) continue;
    let parsed: Record<string, string>;
    try {
      parsed = parseDotenv(fs.readFileSync(filePath, "utf8"));
    } catch {
      continue;
    }
    Object.assign(mergedFiles, parsed);
  }

  if (!Object.hasOwn(mergedFiles, "VITE_APP_NAME")) {
    return undefined;
  }

  const expandedFiles: Record<string, string> = { ...mergedFiles };
  const resolveVar = (name: string, seen: ReadonlySet<string>): string | undefined => {
    if (Object.hasOwn(process.env, name) && process.env[name] !== undefined) {
      return process.env[name];
    }
    if (!Object.hasOwn(expandedFiles, name)) return undefined;
    if (seen.has(name)) return "";
    const nextSeen = new Set(seen);
    nextSeen.add(name);
    return expandEnvString(expandedFiles[name]!, resolveVar, nextSeen);
  };

  // Expand merged entries in declaration order (matching Vite / dotenv-expand):
  // an earlier `LABEL=\$BRAND` unescapes to `$BRAND` before a later
  // `VITE_APP_NAME=$LABEL` reads it, whereas a forward reference to a later
  // `LABEL=\$BRAND` sees the still-escaped value and leaves `$BRAND` literal.
  for (const key of Object.keys(expandedFiles)) {
    if (Object.hasOwn(process.env, key) && process.env[key] !== undefined) continue;
    expandedFiles[key] = expandEnvString(expandedFiles[key]!, resolveVar, new Set([key]));
    if (key === "VITE_APP_NAME") break;
  }

  const expanded = expandedFiles.VITE_APP_NAME!;
  if (expanded.trim().length > 0) {
    process.env.VITE_APP_NAME = expanded;
    return expanded;
  }
  return undefined;
}
