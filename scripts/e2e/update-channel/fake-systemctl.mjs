// Executed by the PATH shim. No daemon, bus, shell command, or real systemctl is used.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFile, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

const directory = process.env.WSMP_COMPAT_SYSTEMD;
assert(directory, "missing fake-systemctl directory");
const args = process.argv.slice(2);
await appendFile(
  join(directory, "systemctl.log"),
  `${new Date().toISOString()} ${JSON.stringify(args)}\n`,
);
const request = join(directory, "requests", `${randomUUID()}.request`);
await writeFile(`${request}.pending`, JSON.stringify(args));
await rename(`${request}.pending`, request);
const deadline = Date.now() + 12_000;
let response;
while (Date.now() < deadline) {
  try {
    response = JSON.parse(await readFile(`${request}.response`, "utf8"));
    break;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
}
assert(response, `fake systemctl timed out: ${JSON.stringify(args)}`);
await rm(`${request}.response`);
process.stdout.write(response.text);
process.exitCode = response.code;
