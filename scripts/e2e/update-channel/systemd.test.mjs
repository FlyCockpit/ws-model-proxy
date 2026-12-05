import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Processes } from "./processes.mjs";
import { FakeSystemd, parseExecStart, parseTimer, systemdWords } from "./systemd.mjs";

test("service startup refuses an overlong control socket path before spawning", () => {
  let spawned = false;
  const manager = new FakeSystemd({
    directory: "/tmp/manager",
    binary: "/tmp/wsmp",
    env: { HOME: "/tmp/home", XDG_CONFIG_HOME: "/tmp/config", WSMP_STATE_DIR: "/s".repeat(60) },
    processes: {
      spawn: () => {
        spawned = true;
      },
    },
  });
  assert.throws(() => manager.startRelay(), /must be under 100 bytes/);
  assert.equal(spawned, false);
});

test("parses the released CLI's UTC timer and rollback ExecStart without a shell", () => {
  assert.deepEqual(
    parseTimer(
      "[Timer]\nOnCalendar=2026-12-05 12:34:56 UTC\nPersistent=true\nUnit=wsmp-update-deadman.service\n",
    ),
    {
      at: Date.parse("2026-12-05T12:34:56Z"),
      unit: "wsmp-update-deadman.service",
    },
  );
  assert.deepEqual(
    parseExecStart(
      '[Service]\nExecStart="/home/A B/100%%/$binary" update rollback --if-unconfirmed abc --state-dir "/home/A B/100%%/$${HOME}/$$$$"\n',
    ),
    {
      program: "/home/A B/100%/$binary",
      args: [
        "update",
        "rollback",
        "--if-unconfirmed",
        "abc",
        "--state-dir",
        // biome-ignore lint/suspicious/noTemplateCurlyInString: systemd must preserve the literal variable reference.
        "/home/A B/100%/${HOME}/$$",
      ],
    },
  );
  assert.deepEqual(systemdWords('"a\\\\b\\"c" ""'), ['a\\b"c', ""]);
  assert.throws(() => parseTimer("[Timer]\nOnCalendar=tomorrow\nUnit=wsmp-update-deadman.service"));
  assert.throws(() =>
    parseTimer("[Timer]\nOnCalendar=2026-12-05 12:34:56 UTC\nUnit=other.service"),
  );
  assert.throws(() => parseExecStart("[Service]\nExecStart=/bin/sh -c %h"));
  assert.throws(() => parseExecStart("[Service]\nExecStart=/bin/sh $HOME"));
  assert.throws(() => parseExecStart("[Service]\nExecStart=/bin/sh $$$"));
  assert.throws(() => parseExecStart('[Service]\nExecStart="/unterminated'));
  assert.throws(() => parseExecStart("[Service]\nExecStart=/one\nExecStart=/two"));
});

test("fake systemctl exchanges files, logs calls, fires a due timer and fails unknown commands", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wsmp-compat-systemd-"));
  const processes = new Processes(join(directory, "processes.log"));
  const env = {
    PATH: process.env.PATH,
    HOME: directory,
    XDG_CONFIG_HOME: join(directory, "config"),
    WSMP_STATE_DIR: join(directory, "state"),
  };
  const manager = new FakeSystemd({
    directory: join(directory, "manager"),
    env,
    binary: process.execPath,
    processes,
  });
  try {
    await manager.install();
    const timer = join(manager.units, "wsmp-update-deadman.timer");
    const service = join(manager.units, "wsmp-update-deadman.service");
    const marker = join(directory, "fired");
    const program = join(directory, "rollback.mjs");
    await writeFile(
      program,
      `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'timer fired');`,
    );
    await writeFile(service, `[Service]\nExecStart="${process.execPath}" "${program}"\n`);
    await writeFile(
      timer,
      "[Timer]\nOnCalendar=2020-01-01 00:00:00 UTC\nUnit=wsmp-update-deadman.service\n",
    );
    const call = (args) =>
      processes.run(join(manager.directory, "bin/systemctl"), ["--user", ...args], { env });
    assert.match(
      await call(["show", "wsmp-update-deadman.timer", "-p", "LoadState,ActiveState"]),
      /LoadState=loaded\nActiveState=inactive/,
    );
    await call(["enable", "--now", "wsmp-update-deadman.timer"]);
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      if (await readFile(marker, "utf8").catch(() => "")) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(await readFile(marker, "utf8"), "timer fired");
    assert.equal(manager.timerFires, 1);
    await call(["stop", "wsmp-update-deadman.timer"]);
    assert.match(await call(["show", "wsmp-update-deadman.timer"]), /ActiveState=inactive/);
    assert.match(
      await readFile(join(manager.directory, "systemctl.log"), "utf8"),
      /"enable","--now"/,
    );
    await assert.rejects(call(["reboot", "wsmp.service"]), /unsupported systemctl/);
    assert.match(manager.error.message, /unsupported systemctl/);
  } finally {
    await manager.close();
    await processes.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("service restarts exit 75 but preserves the real unit's stop-on-4/5 rule", async () => {
  const directory = await mkdtemp(join(tmpdir(), "wsmp-compat-restart-"));
  const processes = new Processes(join(directory, "processes.log"));
  const env = {
    PATH: process.env.PATH,
    HOME: directory,
    XDG_CONFIG_HOME: join(directory, "config"),
    WSMP_STATE_DIR: join(directory, "state"),
  };
  const binary = join(directory, "wsmp");
  const manager = new FakeSystemd({
    directory: join(directory, "manager"),
    env,
    binary,
    processes,
  });
  try {
    await manager.install();
    await writeFile(binary, "#!/bin/sh\nexit 75\n", { mode: 0o755 });
    manager.startRelay();
    const first = manager.relay;
    assert.equal((await first.completion).code, 75);
    await writeFile(binary, "#!/bin/sh\nexit 5\n", { mode: 0o755 });
    manager.nextStart = Date.now() - 1;
    await manager.tick();
    assert.notEqual(manager.relay.pid, first.pid);
    assert.equal((await manager.relay.completion).code, 5);
    assert.equal(manager.nextStart, 0);
    const stopped = manager.relay;
    await manager.tick();
    assert.equal(manager.relay, stopped);
    await writeFile(binary, "#!/bin/sh\nexit 4\n", { mode: 0o755 });
    await manager.call(["--user", "restart", "wsmp.service"]);
    assert.equal((await manager.relay.completion).code, 4);
    assert.equal(manager.nextStart, 0);
  } finally {
    await manager.close();
    await processes.close();
    await rm(directory, { recursive: true, force: true });
  }
});
