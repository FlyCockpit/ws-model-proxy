import assert from "node:assert/strict";
import {
  access,
  appendFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { assertNodeSocketPaths } from "./paths.mjs";

/** Just the systemd quoting emitted by released wsmp, with no shell evaluation. */
export function systemdWords(value, { arguments: expandDollars = false } = {}) {
  const words = [];
  let word = "",
    quoted = false,
    started = false;
  for (let at = 0; at < value.length; at++) {
    const character = value[at];
    if (character === '"') {
      quoted = !quoted;
      started = true;
    } else if (character === "\\") {
      const next = value[++at];
      assert(next === "\\" || next === '"', "unsupported systemd escape");
      word += next;
      started = true;
    } else if (/\s/.test(character) && !quoted) {
      if (started) {
        words.push(word);
        word = "";
        started = false;
      }
    } else {
      word += character;
      started = true;
    }
  }
  assert(!quoted, "unterminated systemd quote");
  if (started) words.push(word);
  return words.map((item, index) => {
    const expand = expandDollars && index > 0;
    let result = "";
    for (let at = 0; at < item.length; at++) {
      const character = item[at];
      if (character === "%" || (expand && character === "$")) {
        assert.equal(item[++at], character, "unsupported systemd specifier/variable");
      }
      result += character;
    }
    return result;
  });
}

export function unitValue(text, section, name) {
  let current = "";
  const matches = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("[")) current = line.slice(1, -1);
    else if (current === section && line.startsWith(`${name}=`))
      matches.push(line.slice(name.length + 1));
  }
  assert.equal(matches.length, 1, `expected one ${section}.${name}`);
  return matches[0];
}

export function parseTimer(text) {
  const calendar = unitValue(text, "Timer", "OnCalendar");
  assert.match(calendar, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC$/);
  const at = Date.parse(calendar.replace(" ", "T").replace(" UTC", "Z"));
  assert(Number.isFinite(at), "invalid OnCalendar");
  const unit = unitValue(text, "Timer", "Unit");
  assert.equal(unit, "wsmp-update-deadman.service");
  return { at, unit };
}

export function parseExecStart(text) {
  const value = unitValue(text, "Service", "ExecStart");
  const [program] = systemdWords(value);
  const args = systemdWords(value, { arguments: true }).slice(1);
  assert(program?.startsWith("/"), "ExecStart must name an absolute program");
  return { program, args };
}

const exists = (file) =>
  access(file).then(
    () => true,
    () => false,
  );
const alive = (child) => child && child.exitCode === null && child.signalCode === null;

/** A deliberately narrow user manager: relay restarts, dead-man timer, show/stop/disable.
 * Unknown commands fail, so a new service dependency cannot accidentally pass this test.
 */
export class FakeSystemd {
  states = new Map();
  enabled = new Set();
  fired = new Set();
  closed = false;
  nextStart = 0;
  constructor({ directory, env, binary, processes }) {
    Object.assign(this, { directory, env, binary, processes });
    this.units = join(env.XDG_CONFIG_HOME, "systemd/user");
    this.requests = join(directory, "requests");
  }
  async install() {
    await mkdir(this.requests, { recursive: true });
    await mkdir(this.units, { recursive: true });
    const bin = join(this.directory, "bin");
    await mkdir(bin);
    // JSON string quoting is safe inside a JS launcher; no shell interprets paths.
    await writeFile(
      join(bin, "systemctl"),
      `#!${process.execPath}\nimport(${JSON.stringify(fileURLToPath(new URL("./fake-systemctl.mjs", import.meta.url)))});\n`,
      { mode: 0o755 },
    );
    this.env.PATH = `${bin}:${this.env.PATH}`;
    this.env.WSMP_COMPAT_SYSTEMD = this.directory;
    this.loop = setInterval(() => {
      if (this.ticking || this.closed) return;
      this.ticking = this.tick()
        .catch((error) => {
          this.error = error;
        })
        .finally(() => {
          this.ticking = null;
        });
    }, 50);
  }
  startRelay() {
    assertNodeSocketPaths(this.env);
    this.relay = this.processes.spawn(
      this.binary,
      ["run"],
      { env: this.env, cwd: this.env.HOME },
      "relay service",
    );
    this.states.set("wsmp.service", this.relay);
    const current = this.relay;
    current.completion
      .then(({ code }) => {
        if (this.relay === current && code !== 0 && code !== 4 && code !== 5)
          this.nextStart = Date.now() + 5_000;
      })
      .catch((error) => {
        this.error = error;
      });
  }
  async call(args) {
    assert.equal(args.shift(), "--user", "only user systemctl is supported");
    const command = args.shift();
    if (command === "daemon-reload") return "";
    const unit = args.find(
      (argument) => argument.endsWith(".service") || argument.endsWith(".timer"),
    );
    assert(
      ["wsmp.service", "wsmp-update-deadman.service", "wsmp-update-deadman.timer"].includes(unit),
      `unsupported unit: ${unit}`,
    );
    const loaded = await exists(join(this.units, unit));
    const active = unit.endsWith(".timer") ? this.enabled.has(unit) : alive(this.states.get(unit));
    if (command === "show")
      return `LoadState=${loaded ? "loaded" : "not-found"}\nActiveState=${active ? "active" : "inactive"}\n`;
    if (command === "enable") {
      assert(loaded, `cannot enable missing ${unit}`);
      assert(unit.endsWith(".timer"), "only the dead-man timer is enabled by this harness");
      this.enabled.add(unit);
      // A re-arm with the same calendar value is a new timer registration.
      this.fired.clear();
      return "";
    }
    if (command === "disable" || command === "stop") {
      this.enabled.delete(unit);
      if (command === "stop") {
        if (unit === "wsmp.service") this.relay = null;
        await this.processes.stop(this.states.get(unit));
      }
      return "";
    }
    if (command === "reset-failed") return "";
    if (command === "restart" && unit === "wsmp.service") {
      const previous = this.relay;
      this.relay = null;
      await this.processes.stop(previous);
      this.startRelay();
      return "";
    }
    throw new Error(`unsupported systemctl command: ${command}`);
  }
  async tick() {
    for (const file of (await readdir(this.requests)).filter((name) => name.endsWith(".request"))) {
      const path = join(this.requests, file);
      const args = JSON.parse(await readFile(path, "utf8"));
      let response;
      try {
        response = { code: 0, text: await this.call(args) };
      } catch (error) {
        response = { code: 1, text: error.message };
        this.error = error;
      }
      await writeFile(`${path}.response.pending`, JSON.stringify(response));
      await rename(`${path}.response.pending`, `${path}.response`);
      await rm(path);
    }
    if (this.closed) return;
    if (this.relay && !alive(this.relay) && this.nextStart && Date.now() >= this.nextStart) {
      this.nextStart = 0;
      this.startRelay();
    }
    for (const unit of this.enabled) {
      const text = await readFile(join(this.units, unit), "utf8");
      const { at, unit: service } = parseTimer(text);
      const key = `${unit}:${text}`;
      if (Date.now() < at || this.fired.has(key) || alive(this.states.get(service))) continue;
      this.fired.add(key);
      const { program, args } = parseExecStart(await readFile(join(this.units, service), "utf8"));
      await appendFile(join(this.directory, "systemctl.log"), `timer fired: ${service}\n`);
      this.timerFires = (this.timerFires ?? 0) + 1;
      const child = this.processes.spawn(
        program,
        args,
        { env: this.env, cwd: this.env.HOME },
        "dead-man service",
      );
      this.states.set(service, child);
      child.completion
        .then(({ code }) => {
          if (code !== 0) setTimeout(() => this.fired.delete(key), 60_000).unref();
        })
        .catch((error) => {
          this.error = error;
        });
    }
  }
  async close() {
    this.closed = true;
    clearInterval(this.loop);
    await this.ticking;
    await Promise.all([...this.states.values()].map((child) => this.processes.stop(child)));
  }
}
