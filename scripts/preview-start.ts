/**
 * `pnpm preview:start`: run the app with a real PostgreSQL and a test mailbox
 * of its own, filled with sample data. Ctrl-C stops the app; its services and
 * data stay for the next start.
 */
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import {
  givenAccount,
  loadPreviewCredentials,
  PREVIEW_PORTS,
  type PreviewCredentials,
  previewEnv,
  previewOrigin,
} from "./lib/preview.ts";
import { runPreviewSeed } from "./lib/preview-seed.ts";

const ROOT = resolve(import.meta.dirname, "..");
const CREDENTIALS_FILE = ".preview-credentials.json";
const READY_TIMEOUT_MS = 180_000;
const log = (line: string) => console.log(`[preview] ${line}`);

// ---------------------------------------------------------------------------
// Services and data
// ---------------------------------------------------------------------------

function run(command: string, ...args: string[]) {
  const { status } = spawnSync(command, args, { cwd: ROOT, stdio: "inherit" });
  if (status !== 0) throw new Error(`"${command} ${args.join(" ")}" failed (see above).`);
}

// Loaded through variables, like the db wrappers: these modules stay out of the
// scripts typecheck, and the seed reads the environment when it loads.
type Client = { end(): Promise<void> };
type DatabaseModules = {
  localDatabaseNames(options: { cwd: string; env: object }): { main: string };
  loadPg(): unknown;
  adminClient(pg: unknown, url: string): Promise<Client>;
  createDatabase(client: Client, name: string): Promise<boolean>;
};
const DATABASE_MODULES = ["local-db-name", "prisma", "scratch-db"].map(
  (name) => `./db/lib/${name}.mjs`,
);

async function loadDatabaseModules() {
  const modules = await Promise.all(DATABASE_MODULES.map((path) => import(path)));
  return Object.assign({}, ...modules) as DatabaseModules;
}

// ---------------------------------------------------------------------------
// The two dev servers
// ---------------------------------------------------------------------------

type Server = { name: string; child: ChildProcess; output: string };
const servers: Server[] = [];
let stopping = false;

/** Stop both servers and exit: 0 when asked to, 1 with the last output of the one that failed. */
async function stop(failure?: { server: Server; reason: string }) {
  if (stopping) return;
  stopping = true;
  const output = failure?.server.output;
  const running = servers.filter(({ child }) => child.exitCode === null && !child.signalCode);
  for (const { child } of running) child.kill("SIGTERM");
  setTimeout(() => {
    for (const { child } of running) child.kill("SIGKILL");
  }, 10_000).unref();
  await Promise.all(running.map(({ child }) => once(child, "exit")));
  if (failure) {
    console.error(`\n[preview] Last output of the ${failure.server.name}:\n${output}`);
    console.error(`[preview] FAILED: the ${failure.server.name} ${failure.reason}.`);
  }
  process.exit(failure ? 1 : 0);
}

/** Start a dev server directly (no `tsx watch`, which outlives a crash) and wait for its answer. */
async function startServer(
  name: string,
  app: string,
  args: string[],
  url: string,
  env: Record<string, string>,
) {
  const child = spawn(process.execPath, args, {
    cwd: join(ROOT, app),
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const server: Server = { name, child, output: "" };
  servers.push(server);
  for (const stream of [child.stdout, child.stderr]) {
    stream.on("data", (chunk: Buffer) => {
      process.stdout.write(chunk);
      server.output = (server.output + chunk).slice(-3000);
    });
  }
  child.once("exit", () => void stop({ server, reason: "stopped" }));
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const answer = await fetch(url, { signal: AbortSignal.timeout(30_000) }).catch(() => null);
    if (answer?.ok) return;
    await sleep(500);
  }
  await stop({ server, reason: `did not answer at ${url}` });
}

function portAnswers(port: number): Promise<boolean> {
  return new Promise((done) => {
    const socket = connect(port, "127.0.0.1");
    socket.once("connect", () => done(true)).once("error", () => done(false));
    socket.once("connect", () => socket.destroy());
  });
}

// ---------------------------------------------------------------------------

async function main() {
  if (process.env.NODE_ENV === "production") {
    throw new Error("NODE_ENV=production. The preview is for sample data only.");
  }
  const origin = previewOrigin(process.env.PREVIEW_APP_ORIGIN);
  for (const port of [PREVIEW_PORTS.web, PREVIEW_PORTS.api]) {
    if (await portAnswers(port)) {
      throw new Error(`port ${port} is in use. Is another preview running?`);
    }
  }
  const database = (await import("./db/lib/local-db-name.mjs")).localDatabaseNames({
    cwd: ROOT,
    env: {},
  }).main;
  const given = givenAccount(process.env.SQUADRON_PREVIEW_ACCOUNTS);
  const credentials: PreviewCredentials = {
    ...loadPreviewCredentials(join(ROOT, CREDENTIALS_FILE)),
    ...(given ? { adminEmail: given.email, sharedSignIn: given.password } : {}),
  };
  const env = previewEnv({
    project: "ws-model-proxy-preview",
    database,
    origin,
    authSecret: credentials.authSecret,
    providerKeyring: credentials.providerKeyring,
    adminEmail: credentials.adminEmail,
  });
  // Before any import that validates the environment (the server, the web
  // config): from here on the preview's values win over shell and .env.
  Object.assign(process.env, env);

  const compose = [
    "scripts/compose.sh",
    "-p",
    "ws-model-proxy-preview",
    "-f",
    "docker-compose.dev.yml",
  ];
  run("bash", ...compose, "up", "-d", "--wait", "postgres", "mailpit");
  // A git worktree has a database of its own, which Postgres does not create.
  const db = await loadDatabaseModules();
  const admin = await db.adminClient(db.loadPg(), env.DATABASE_URL);
  await db.createDatabase(admin, database);
  await admin.end();
  run("pnpm", "db:migrate:apply");
  await runPreviewSeed({
    databaseUrl: env.DATABASE_URL,
    adminEmail: credentials.adminEmail,
    userEmail: credentials.userEmail,
    password: credentials.sharedSignIn,
    authSecret: credentials.authSecret,
    providerKeyring: credentials.providerKeyring,
  });

  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());
  const local = (port: number) => `http://127.0.0.1:${port}`;
  // The API first, so an answer on the web port means the whole app is ready.
  await startServer(
    "API server",
    "apps/server",
    ["--import", "tsx", "src/start.ts"],
    `${local(PREVIEW_PORTS.api)}/health`,
    env,
  );
  await startServer(
    "web server",
    "apps/web",
    [
      ...["node_modules/vite/bin/vite.js", "dev", "--strictPort"],
      // vite.config.ts listens on every address then; a preview platform needs that.
      ...(process.env.VITE_DEV_HOST === "true" ? [] : ["--host", "127.0.0.1"]),
    ],
    local(PREVIEW_PORTS.web),
    env,
  );

  log("");
  log(`Preview is up: ${origin}`);
  const source = given ? "SQUADRON_PREVIEW_ACCOUNTS" : CREDENTIALS_FILE;
  log(`Sign in as ${credentials.adminEmail} (admin) or ${credentials.userEmail}.`);
  log(`Both use the same password. It is in ${source}.`);
  log(`Test mailbox: http://localhost:${PREVIEW_PORTS.mailpitUi}`);
  log("Ctrl-C stops the app. Its services and data stay for the next start.");
  log(
    "To stop the services too: bash scripts/compose.sh -p ws-model-proxy-preview -f docker-compose.dev.yml down",
  );
}

main().catch((error: unknown) => {
  console.error(`[preview] FAILED: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
});
