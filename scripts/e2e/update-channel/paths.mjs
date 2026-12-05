import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function assertNodeSocketPaths(env) {
  assert(env.WSMP_STATE_DIR, "Set WSMP_STATE_DIR before starting a compatibility node.");
  // git show v1.0.1:apps/cli/src/process/control.rs: this is the only filesystem
  // Unix socket bound by wsmp. Leave room below Linux's sockaddr_un limit.
  const socket = join(env.WSMP_STATE_DIR, "relay-control.sock");
  const bytes = Buffer.byteLength(socket, "utf8");
  assert(
    bytes < 100,
    `Compatibility node socket path is ${bytes} bytes; it must be under 100 bytes: ${socket}. Set TMPDIR to a shorter path, such as /tmp, and retry.`,
  );
}

/** Only small config/state/runtime files go here; binaries and updater staging
 * stay in the checkout's .cache directory, beside the scratch builds.
 */
export async function createNodeHome(baseEnv, temporaryDirectory = tmpdir()) {
  const directory = await mkdtemp(join(temporaryDirectory, "wuc-"));
  const home = join(directory, "h");
  const env = {
    ...baseEnv,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_RUNTIME_DIR: join(directory, "r"),
    WSMP_CONFIG: join(home, ".config/ws-model-proxy/config.json"),
    WSMP_STATE_DIR: join(home, ".local/state/ws-model-proxy"),
  };
  try {
    assertNodeSocketPaths(env);
    await mkdir(env.WSMP_STATE_DIR, { recursive: true, mode: 0o700 });
    await mkdir(env.XDG_RUNTIME_DIR, { mode: 0o700 });
    return { directory, env };
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
}
