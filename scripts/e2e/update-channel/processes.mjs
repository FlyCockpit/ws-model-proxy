import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** All direct children, and descendants observed through Linux /proc, are recorded by PID. */
export class Processes {
  children = new Set();
  descendants = new Map();
  constructor(logFile) {
    this.logFile = logFile;
    this.monitor = setInterval(() => this.scan(), 200);
    this.monitor.unref();
  }
  track(child, label) {
    assert(child.pid, `${label}: could not spawn`);
    this.children.add(child);
    appendFileSync(this.logFile, `${label}: pid ${child.pid}\n`);
    return child;
  }
  scan() {
    const visit = (pid) => {
      let ids;
      try {
        ids = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8")
          .trim()
          .split(/\s+/)
          .filter(Boolean)
          .map(Number);
      } catch {
        return;
      }
      for (const id of ids) {
        if (!this.descendants.has(id)) appendFileSync(this.logFile, `descendant: pid ${id}\n`);
        try {
          this.descendants.set(
            id,
            readFileSync(`/proc/${id}/stat`, "utf8").split(") ")[1].split(" ")[19],
          );
        } catch {
          continue;
        }
        visit(id);
      }
    };
    for (const child of this.children)
      if (child.exitCode === null && child.signalCode === null) visit(child.pid);
  }
  spawn(program, args, options, label = program) {
    assert(!this.closed, "process supervisor is closed");
    const child = this.track(
      spawn(program, args, { ...options, stdio: ["ignore", "pipe", "pipe"] }),
      label,
    );
    child.log = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => {
        child.log += chunk;
        appendFileSync(this.logFile, chunk);
      });
    child.completion = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    // A supervised service is allowed to fail; run() checks command failures separately.
    child.completion.catch(() => {});
    return child;
  }
  async run(program, args, options, label = program) {
    const child = this.spawn(program, args, options, label);
    const { code, signal } = await child.completion;
    assert.equal(code, 0, `${label} failed (${code ?? signal}):\n${child.log}`);
    return child.log;
  }
  async stop(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    for (
      let attempt = 0;
      attempt < 50 && child.exitCode === null && child.signalCode === null;
      attempt++
    )
      await pause(100);
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    if (child.exitCode === null && child.signalCode === null)
      await new Promise((resolve) => child.once("exit", resolve));
  }
  async close() {
    this.closed = true;
    this.scan();
    clearInterval(this.monitor);
    await Promise.all([...this.children].map((child) => this.stop(child)));
    // Descendants can outlive cargo/pnpm. Kill only recorded PIDs, never process names.
    for (const [pid, started] of this.descendants) {
      try {
        if (readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[19] === started)
          process.kill(pid, "SIGKILL");
      } catch (error) {
        if (error.code !== "ESRCH" && error.code !== "ENOENT") throw error;
      }
    }
  }
}
