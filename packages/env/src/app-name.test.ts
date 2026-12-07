import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  APP_NAME_MAX_LENGTH,
  DEFAULT_APP_NAME,
  normalizeAppNameInput,
  resolveAppName,
} from "./app-name.js";
import { loadWebAppNameFallback } from "./root-dotenv.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function loadServerEnv(appName?: string) {
  vi.stubEnv("DATABASE_URL", "postgresql://env_test@127.0.0.1:5432/env_test");
  vi.stubEnv("BETTER_AUTH_SECRET", "w7Qp9Lm2Nx4Rv6Tk8Yc3Hu5Jd1Fs0ZaB");
  vi.stubEnv("BETTER_AUTH_URL", "http://localhost:3000");
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("VITE_APP_NAME", appName);
  vi.resetModules();
  return (await import("./server.js")).env;
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("app-name helpers", () => {
  it("normalizes blank and padded strings consistently", () => {
    expect(normalizeAppNameInput(undefined)).toBeUndefined();
    expect(normalizeAppNameInput("")).toBeUndefined();
    expect(normalizeAppNameInput("   \t  ")).toBeUndefined();
    expect(normalizeAppNameInput("  Acme Proxy  ")).toBe("Acme Proxy");
    expect(normalizeAppNameInput(42)).toBe(42);
  });

  it("resolves unset or blank display names to the default product name", () => {
    expect(resolveAppName(undefined)).toBe(DEFAULT_APP_NAME);
    expect(resolveAppName(null)).toBe(DEFAULT_APP_NAME);
    expect(resolveAppName("")).toBe(DEFAULT_APP_NAME);
    expect(resolveAppName("   ")).toBe(DEFAULT_APP_NAME);
    expect(resolveAppName("  Acme Proxy  ")).toBe("Acme Proxy");
  });
});

describe("server env VITE_APP_NAME", () => {
  it("leaves unset or blank VITE_APP_NAME undefined so callers fall back to default", async () => {
    expect((await loadServerEnv(undefined)).VITE_APP_NAME).toBeUndefined();
    expect((await loadServerEnv("   ")).VITE_APP_NAME).toBeUndefined();
  });

  it("trims surrounding whitespace and enforces max length on the trimmed value", async () => {
    const paddedMax = `  ${"A".repeat(APP_NAME_MAX_LENGTH)}  `;
    expect((await loadServerEnv(paddedMax)).VITE_APP_NAME).toBe("A".repeat(APP_NAME_MAX_LENGTH));

    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(loadServerEnv("A".repeat(APP_NAME_MAX_LENGTH + 1))).rejects.toThrow();
  });
});

describe("loadWebAppNameFallback", () => {
  it("reads only VITE_APP_NAME from apps/web/.env* in Vite precedence order", () => {
    const root = makeTempDir("wmp-web-app-name-");
    const webDir = path.join(root, "apps", "web");
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
    fs.writeFileSync(path.join(webDir, ".env"), "VITE_APP_NAME=Base Proxy\nOTHER_KEY=secret\n");
    fs.writeFileSync(path.join(webDir, ".env.local"), "VITE_APP_NAME=Local Proxy\n");
    fs.writeFileSync(path.join(webDir, ".env.development"), "VITE_APP_NAME=Dev Proxy\n");
    fs.writeFileSync(
      path.join(webDir, ".env.development.local"),
      "VITE_APP_NAME=Dev Local Proxy\n",
    );

    vi.stubEnv("VITE_APP_NAME", undefined);
    vi.stubEnv("OTHER_KEY", undefined);

    expect(loadWebAppNameFallback({ moduleDir: root, cwd: root, mode: "development" })).toBe(
      "Dev Local Proxy",
    );
    expect(process.env.VITE_APP_NAME).toBe("Dev Local Proxy");
    expect(process.env.OTHER_KEY).toBeUndefined();
  });

  it("lets a higher-precedence blank entry clear an earlier apps/web/.env value", () => {
    const root = makeTempDir("wmp-web-app-name-clear-");
    const webDir = path.join(root, "apps", "web");
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
    fs.writeFileSync(path.join(webDir, ".env"), "VITE_APP_NAME=Base Proxy\n");
    fs.writeFileSync(path.join(webDir, ".env.local"), "VITE_APP_NAME=\n");

    vi.stubEnv("VITE_APP_NAME", undefined);
    expect(
      loadWebAppNameFallback({ moduleDir: root, cwd: root, mode: "development" }),
    ).toBeUndefined();
    expect(process.env.VITE_APP_NAME).toBeUndefined();
  });

  it("never overwrites an existing process.env.VITE_APP_NAME, including blank overrides", () => {
    const root = makeTempDir("wmp-web-app-name-existing-");
    const webDir = path.join(root, "apps", "web");
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
    fs.writeFileSync(path.join(webDir, ".env"), "VITE_APP_NAME=Web Env Proxy\n");

    vi.stubEnv("VITE_APP_NAME", "Runtime Env Proxy");
    expect(loadWebAppNameFallback({ moduleDir: root, cwd: root, mode: "development" })).toBe(
      "Runtime Env Proxy",
    );
    expect(process.env.VITE_APP_NAME).toBe("Runtime Env Proxy");

    // An explicit empty or whitespace-only process override matches Vite precedence
    // and must NOT fall through to apps/web/.env.
    vi.stubEnv("VITE_APP_NAME", "");
    expect(loadWebAppNameFallback({ moduleDir: root, cwd: root, mode: "development" })).toBe("");
    expect(process.env.VITE_APP_NAME).toBe("");

    vi.stubEnv("VITE_APP_NAME", "   ");
    expect(loadWebAppNameFallback({ moduleDir: root, cwd: root, mode: "development" })).toBe("   ");
    expect(process.env.VITE_APP_NAME).toBe("   ");
  });

  it("expands Vite-style refs across merged files while exporting only VITE_APP_NAME", () => {
    const root = makeTempDir("wmp-web-app-name-expand-");
    const webDir = path.join(root, "apps", "web");
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
    fs.writeFileSync(
      path.join(webDir, ".env"),
      [
        "BRAND=BaseBrand",
        "FALLBACK=FallbackBrand",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: dotenv expansion fixture
        "VITE_APP_NAME=${MISSING:-${BRAND:-${FALLBACK}}} Proxy \\$1",
      ].join("\n"),
    );
    fs.writeFileSync(path.join(webDir, ".env.local"), "BRAND=Acme\n");

    vi.stubEnv("VITE_APP_NAME", undefined);
    vi.stubEnv("BRAND", undefined);
    vi.stubEnv("FALLBACK", undefined);
    vi.stubEnv("MISSING", undefined);

    expect(loadWebAppNameFallback({ moduleDir: root, cwd: root, mode: "development" })).toBe(
      "Acme Proxy $1",
    );
    expect(process.env.VITE_APP_NAME).toBe("Acme Proxy $1");
    expect(process.env.BRAND).toBeUndefined();
    expect(process.env.FALLBACK).toBeUndefined();
  });

  it("matches Vite truthiness for -/+ operators and indirect escaped references", () => {
    const root = makeTempDir("wmp-web-app-name-vite-ops-");
    const webDir = path.join(root, "apps", "web");
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");

    // Empty-string `-` and `+` operators follow Vite truthiness semantics.
    fs.writeFileSync(
      path.join(webDir, ".env"),
      [
        "EMPTY=",
        "SET=Yes",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: dotenv expansion fixture
        "VITE_APP_NAME=${EMPTY-Acme}${EMPTY+Ignored}${SET+ Proxy}",
      ].join("\n"),
    );
    vi.stubEnv("VITE_APP_NAME", undefined);
    vi.stubEnv("EMPTY", undefined);
    vi.stubEnv("SET", undefined);
    expect(loadWebAppNameFallback({ moduleDir: root, cwd: root, mode: "development" })).toBe(
      "Acme Proxy",
    );

    // Indirect escaped reference (`LABEL=\$BRAND`) declared BEFORE VITE_APP_NAME
    // expands to `$BRAND` first and then resolves `$BRAND`, while a direct `\$BRAND`
    // in VITE_APP_NAME remains literal.
    fs.writeFileSync(
      path.join(webDir, ".env"),
      ["BRAND=Acme", "LABEL=\\$BRAND", "VITE_APP_NAME=$LABEL Proxy \\$BRAND"].join("\n"),
    );
    vi.stubEnv("VITE_APP_NAME", undefined);
    vi.stubEnv("BRAND", undefined);
    vi.stubEnv("LABEL", undefined);
    expect(loadWebAppNameFallback({ moduleDir: root, cwd: root, mode: "development" })).toBe(
      "Acme Proxy $BRAND",
    );

    // Reverse declaration order (`VITE_APP_NAME` before `LABEL=\$BRAND`) matches
    // Vite 8.4.0: `LABEL` has not been unescaped yet, so `$BRAND` stays literal.
    fs.writeFileSync(
      path.join(webDir, ".env"),
      ["VITE_APP_NAME=$LABEL Proxy", "LABEL=\\$BRAND", "BRAND=Acme"].join("\n"),
    );
    vi.stubEnv("VITE_APP_NAME", undefined);
    vi.stubEnv("BRAND", undefined);
    vi.stubEnv("LABEL", undefined);
    expect(loadWebAppNameFallback({ moduleDir: root, cwd: root, mode: "development" })).toBe(
      "$BRAND Proxy",
    );
  });

  it("prefers process.env values during expansion and guards against reference cycles", () => {
    const root = makeTempDir("wmp-web-app-name-cycle-");
    const webDir = path.join(root, "apps", "web");
    fs.mkdirSync(webDir, { recursive: true });
    fs.writeFileSync(path.join(root, "pnpm-workspace.yaml"), "packages:\n  - apps/*\n");
    fs.writeFileSync(
      path.join(webDir, ".env"),
      [
        "A=$B",
        "B=$A",
        "SELF=\\$SELF",
        "BRAND=FileBrand",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: dotenv expansion fixture
        "VITE_APP_NAME=${BRAND}${A}${SELF} Proxy",
      ].join("\n"),
    );

    vi.stubEnv("VITE_APP_NAME", undefined);
    vi.stubEnv("BRAND", "ProcessBrand");

    expect(loadWebAppNameFallback({ moduleDir: root, cwd: root, mode: "development" })).toBe(
      "ProcessBrand Proxy",
    );
    expect(process.env.VITE_APP_NAME).toBe("ProcessBrand Proxy");
  });
});
