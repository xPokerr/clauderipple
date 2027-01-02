import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { bundlePath, launcherPath, launcherScript, writeBundle } from "../src/bundle.ts";
import { registration, writePaths } from "../src/registration.ts";
import { readRestartState } from "../src/router-state.ts";
import { HoldGate } from "../../router/src/hold.ts";
import { ownersPath } from "../src/owners.ts";
import { rippleSwitch } from "../src/ripple-switch.ts";
import type { SwitchOps } from "../src/ripple-switch.ts";

function fixture(t: TestContext) {
  const user = fs.mkdtempSync(path.join(os.tmpdir(), "ripple-switch-test-"));
  t.after(() => fs.rmSync(user, { recursive: true, force: true }));
  const home = path.join(user, ".clauderipple");
  const main = path.join(user, "clauderipple");
  const dev = path.join(user, "Coding/experiments/clauderipple/clauderipple-worktrees/dev");
  const node = path.join(user, "node");
  const paths = path.join(home, "paths.json");
  const settings = path.join(user, ".claude/settings.json");
  const launcher = launcherPath(home);
  const signature = path.join(bundlePath(home), "Contents/_CodeSignature/CodeResources");
  const config = path.join(home, "config.json");
  const router = (repo: string) => path.join(repo, "packages/router/src/index.ts");
  const mod = (repo: string) => path.join(repo, "packages/mod");
  const cmd = (repo: string) => `${node} ${router(repo)}`;
  const put = (file: string, value: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
  };
  const get = (file: string) => fs.readFileSync(file, "utf8");
  for (const repo of [main, dev]) {
    for (const rel of ["package.json", "package-lock.json", "packages/router/src/index.ts", "packages/cli/src/index.ts", "packages/cli/src/hooks/agent-title.ts", "packages/mod/.claude-plugin/plugin.json"]) put(path.join(repo, rel), "{}");
  }
  put(path.join(dev, "packages/cli/src/registration.ts"), fs.readFileSync(new URL("../src/registration.ts", import.meta.url), "utf8"));
  put(node, '#!/bin/sh\nprintf "%s\\n" "$@"\n');
  fs.chmodSync(node, 0o700);
  put(config, '{"listen":{"port":18103,"openaiPort":18109},"admin":{"port":18107}}');
  put(paths, JSON.stringify({ repo: main, router: router(main), cli: path.join(main, "packages/cli/src/index.ts"), hookScript: path.join(main, "packages/cli/src/hooks/agent-title.ts"), node, install: { kind: "checkout" }, env: { KEEP: "yes" }, extra: [1, 2] }));
  put(settings, JSON.stringify({ env: { CLAUDE_CODE_PLUGIN_DIRS: ["/first", mod(main), "/last"].join(path.delimiter), KEEP: "yes" }, hooks: { Keep: ["untouched"] } }));
  put(ownersPath(settings), JSON.stringify({ version: 1, homes: { [fs.realpathSync(home)]: { mods: [mod(main)] }, "/other": { mods: ["/first"] } } }));
  put(launcher, launcherScript({ home, node, script: router(main) }));
  fs.chmodSync(launcher, 0o751);
  put(signature, "original signature");
  const tracked = [paths, settings, ownersPath(settings), launcher, signature, config];
  const bytes = () => tracked.map(get);
  const state = { running: { pid: 100, command: cmd(main) } as { pid: number; command: string } | null, restarts: 0, checks: 0, busy: 0, imageCalls: 0 as number | undefined, busyAfterSign: false, foreign: false, deps: true, fail: "" };
  const hold = new HoldGate();
  t.after(() => hold.close());
  const lines: string[] = [];
  const ops: SwitchOps = {
    process: () => state.running,
    registered: seen => seen === home,
    deps: () => state.deps,
    ownedPorts: (_pid, ports) => {
      assert.deepEqual(ports, { proxy: 18103, admin: 18107, ingress: 18109 });
      return true;
    },
    ready: () => !["ports", "idle kickstart"].includes(state.fail) || state.restarts !== 1,
    identity: (_home, pid) => state.foreign || (state.fail === "foreign replacement" && pid === 101) ? "other" : "ours",
    activity: () => {
      state.checks++;
      return readRestartState(home, () => ({ agyTurns: 0, pid: state.running?.pid ?? null, turns: "", modelCalls: state.busy, imageCalls: state.imageCalls, heldCalls: hold.waiting }), "");
    },
    restart(seen, commands, beforeSignal) {
      assert.equal(seen, home);
      assert.deepEqual(new Set(commands), new Set([cmd(main), cmd(dev)]));
      if (state.restarts === 0 && state.fail === "idle kickstart") state.running = null;
      if (state.running) {
        if (ops.identity(home, state.running.pid) !== "ours") return false;
        beforeSignal(state.running.pid);
      }
      state.restarts++;
      if (state.restarts === 1 && state.fail === "start") {
        state.running = null;
        return false;
      }
      const repo = state.restarts === 1 && state.fail === "wrong checkout" ? main : JSON.parse(get(paths)).repo;
      state.running = { pid: 100 + state.restarts, command: cmd(repo) };
      return true;
    },
    sign() { put(signature, "new signature"); if (state.busyAfterSign) state.busy = 1; },
    verifySignature() { assert.ok(get(signature)); },
    sleep() {},
    print: line => lines.push(line),
  };
  const run = (mode: "main" | "dev" | "status", force = false) => rippleSwitch(mode, force, user, ops);
  return { run, ops, state, hold, lines, main, dev, mod, launcher, settings, paths, get, bytes, cmd, tracked };
}

test("switches main → dev → main, preserving unrelated registration and settings", t => {
  const f = fixture(t);
  for (const [mode, repo] of [["dev", f.dev], ["main", f.main]] as const) {
    f.run(mode);
    assert.equal(f.state.running?.command, f.cmd(repo));
    assert.equal(f.get(f.launcher).includes("CLAUDERIPPLE_DEV_BUILD=1"), mode === "dev");
    assert.equal(fs.statSync(f.launcher).mode & 0o777, 0o751);
    const paths = JSON.parse(f.get(f.paths));
    assert.equal(paths.repo, repo);
    assert.equal(paths.developmentBuild === true, mode === "dev");
    const trayCli = path.join(f.main, "packages/cli/src/index.ts");
    assert.equal(paths.trayCli, mode === "dev" ? trayCli : undefined);
    assert.equal(execFileSync(f.launcher, ["tray"], { encoding: "utf8" }), `${trayCli}\ntray\n--at-login\n`);
    const rt = { ...paths, packaged: false };
    assert.equal(launcherScript({ home: path.dirname(f.paths), ...registration(rt, path.dirname(f.paths), "0.0.0", "darwin").bundle! }), f.get(f.launcher));
    writePaths(rt, path.dirname(f.paths));
    assert.equal(JSON.parse(f.get(f.paths)).developmentBuild === true, mode === "dev");
    assert.equal(JSON.parse(f.get(f.paths)).trayCli, paths.trayCli);
    fs.writeFileSync(f.paths, JSON.stringify(paths));
    for (const k of ["router", "cli", "hookScript"]) assert.ok(paths[k].startsWith(repo + "/packages/"));
    assert.deepEqual(paths.extra, [1, 2]);
    assert.deepEqual(paths.env, { KEEP: "yes" });
    assert.deepEqual(JSON.parse(f.get(f.settings)), {
      env: { CLAUDE_CODE_PLUGIN_DIRS: ["/first", f.mod(repo), "/last"].join(path.delimiter), KEEP: "yes" },
      hooks: { Keep: ["untouched"] },
    });
  }
  assert.equal(f.state.restarts, 2);
});

test("rebuilding the launcher from the active dev CLI registration keeps the main tray", t => {
  const f = fixture(t);
  f.run("dev");
  const home = path.dirname(f.paths);
  const rt = { ...JSON.parse(f.get(f.paths)), packaged: false };
  assert.equal(rt.cli, path.join(f.dev, "packages/cli/src/index.ts"));
  const reg = registration(rt, home, "0.0.0", "darwin");
  assert.ok(reg.bundle);
  fs.unlinkSync(f.launcher);
  writePaths(rt, home);
  writeBundle({ home, ...reg.bundle }, () => {});
  assert.match(f.get(f.launcher), /CLAUDERIPPLE_DEV_BUILD=1/);
  assert.equal(execFileSync(f.launcher, [], { encoding: "utf8" }), `${rt.router}\n`);
  assert.equal(execFileSync(f.launcher, ["tray"], { encoding: "utf8" }), `${path.join(f.main, "packages/cli/src/index.ts")}\ntray\n--at-login\n`);
});

test("busy abort retries without changing files; --force skips activity only", t => {
  const f = fixture(t);
  const before = f.bytes();
  f.state.busy = 1;
  assert.throws(() => f.run("dev"), /still busy/);
  assert.equal(f.state.checks, 3);
  assert.equal(f.state.restarts, 0);
  assert.deepEqual(f.bytes(), before);
  f.run("dev", true);
  assert.equal(f.state.checks, 3);
  assert.equal(f.state.restarts, 1);
});

test("model calls held for a network change prevent a normal switch before and after signing", t => {
  const f = fixture(t);
  const before = f.bytes();
  f.hold.engage("Wi-Fi return", 10_000);
  void f.hold.wait();
  assert.throws(() => f.run("dev"), /still busy/);
  f.hold.release();

  const sign = f.ops.sign;
  f.ops.sign = app => {
    sign(app);
    f.hold.engage("Wi-Fi return", 10_000);
    void f.hold.wait();
  };
  assert.throws(() => f.run("dev"), /became busy/);
  assert.equal(f.state.restarts, 0);
  assert.deepEqual(f.bytes(), before);

  // A router that reports images, but predates the held-call counter, cannot prove idle either.
  f.ops.activity = () => ({ pid: f.state.running?.pid ?? null, agyTurns: 0, turns: "", modelCalls: 0, imageCalls: 0 });
  assert.throws(() => f.run("dev"), /Cannot verify router activity/);
});

test("image-only activity makes a normal switch wait; an older report cannot prove idle", t => {
  const f = fixture(t);
  const before = f.bytes();
  f.state.imageCalls = 1;
  assert.throws(() => f.run("dev"), /still busy/);
  f.state.imageCalls = undefined;
  assert.throws(() => f.run("dev"), /Cannot verify router activity/);
  assert.equal(f.state.restarts, 0);
  assert.deepEqual(f.bytes(), before);
});

test("even --force rejects a dev checkout whose Repair cannot preserve the login tray", t => {
  const f = fixture(t);
  const before = f.bytes();
  fs.writeFileSync(path.join(f.dev, "packages/cli/src/registration.ts"), "// Older Repair code");
  assert.throws(() => f.run("dev", true), /Update the dev checkout.*Repair/);
  assert.equal(f.state.restarts, 0);
  assert.deepEqual(f.bytes(), before);
});

test("activity after signing restores files without stopping the router", t => {
  const f = fixture(t);
  const before = f.bytes();
  f.state.busyAfterSign = true;
  assert.throws(() => f.run("dev"), /became busy/);
  assert.equal(f.state.restarts, 0);
  assert.deepEqual(f.bytes(), before);
});

test("even --force cannot switch a mismatched installation ID", t => {
  const f = fixture(t);
  const before = f.bytes();
  f.state.foreign = true;
  assert.throws(() => f.run("dev", true), /installation ID and PID/);
  assert.equal(f.state.restarts, 0);
  assert.deepEqual(f.bytes(), before);
});

for (const failure of ["start", "wrong checkout", "ports", "idle kickstart"]) {
  test(`${failure} failure restores original bytes and verifies the previous router`, t => {
    const f = fixture(t);
    f.state.fail = failure;
    const before = f.bytes();
    assert.throws(() => f.run("dev"), /ROLLBACK VERIFIED: restored files and verified main is running/);
    assert.deepEqual(f.bytes(), before);
    assert.deepEqual(f.state.running, { pid: failure === "wrong checkout" ? 101 : 102, command: f.cmd(f.main) });
  });
}

test("a matching replacement command and listeners cannot pass without installation identity", t => {
  const f = fixture(t);
  const before = f.bytes();
  f.state.fail = "foreign replacement";
  assert.throws(() => f.run("dev"), /ROLLBACK NOT VERIFIED/);
  assert.equal(f.state.restarts, 1, "never signal the foreign replacement during rollback");
  assert.deepEqual(f.bytes(), before);
});

test("status reads the actual process, flags mod mismatch, and writes nothing", t => {
  const f = fixture(t);
  const before = f.bytes();
  f.run("status");
  assert.match(f.lines.join("\n"), /Running: main .*Service\/mod: agree\./s);
  f.lines.length = 0;
  f.state.running = { pid: 101, command: f.cmd(f.dev) };
  f.run("status");
  assert.match(f.lines.join("\n"), /Running: dev .*Registered mod: main .*MISMATCH/s);
  assert.equal(f.state.restarts, 0);
  assert.equal(f.state.checks, 0);
  assert.deepEqual(f.bytes(), before);
});

test("missing dependencies give the exact fix before touching the install", t => {
  const f = fixture(t);
  const before = f.bytes();
  f.state.deps = false;
  assert.throws(() => f.run("dev"), { message: `Cannot verify target dependencies. With Node 24+ and npm on PATH, run: cd '${f.dev}' && npm ci` });
  assert.deepEqual(f.bytes(), before);
  assert.equal(f.state.restarts, 0);
});
