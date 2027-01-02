import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { bundlePath, BUNDLE_ID, launcherPath, launcherScript } from "./bundle.ts";
import { agentOwnership, agentPid, LABEL, launchctl, restartAgent } from "./launchd.ts";
import { claimedElsewhere, ownerHomeKey, ownersPath, readOwners } from "./owners.ts";
import { plistProgramArguments, SWITCH_TRAY_REGISTRATION } from "./registration.ts";
import { plistEnvironment } from "./ownership.ts";
import { listenPids, probeRestart, readRestartState, routerIdentity } from "./router-state.ts";
import type { RestartLook } from "./router-state.ts";
import { DEFAULTS } from "../../router/src/config.ts";
import { withFileLock } from "../../router/src/locked-file.ts";

const ROUTER = "packages/router/src/index.ts";
const MOD = "packages/mod";
const PLUGIN_DIRS = "CLAUDE_CODE_PLUGIN_DIRS";
const PID_POLL_MS = 250;
const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const read = (file: string) => fs.readFileSync(file, "utf8");
const within = (root: string, file: string) => path.join(root, file);
const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

type Mode = "main" | "dev";
type Files = { file: string; before: Buffer; mode: number };
type Process = { pid: number; command: string };
type Ports = { proxy: number; admin: number; ingress: number };
export type SwitchOps = {
  process: () => Process | null;
  registered: (home: string) => boolean;
  deps: (repo: string) => boolean;
  ownedPorts: (pid: number, ports: Ports) => boolean;
  identity: (home: string, pid: number) => ReturnType<typeof routerIdentity>;
  activity: (home: string) => RestartLook;
  ready: (pid: number, ports: Ports) => boolean;
  restart: (home: string, knownCommands: readonly string[], beforeSignal: (pid: number) => void) => boolean;
  sign: (app: string) => void;
  verifySignature: (app: string) => void;
  sleep: (ms: number) => void;
  print: (message: string) => void;
};

function processInfo(): Process | null {
  const pid = agentPid();
  if (pid === null) return null;
  const ps = spawnSync("/bin/ps", ["-ww", "-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 2_000 });
  if (ps.status === 1 && !ps.stdout && !ps.stderr) return null;
  if (ps.status !== 0 || !ps.stdout.trim()) throw new Error(`Could not read the router process (PID ${pid})`);
  return { pid, command: ps.stdout.trim() };
}

const mac: SwitchOps = {
  process: processInfo,
  registered(home) {
    const plist = path.join(os.homedir(), "Library/LaunchAgents", `${LABEL}.plist`);
    const loaded = launchctl(["print", `gui/${process.getuid!()}/${LABEL}`]);
    const text = read(plist);
    if (process.env.CLAUDE_SETTINGS_PATH || plistEnvironment(text).CLAUDE_SETTINGS_PATH || /^\s*CLAUDE_SETTINGS_PATH\s*(?:=>|=)/m.test(loaded.out)) {
      throw new Error("ripple-switch does not support a custom CLAUDE_SETTINGS_PATH; no files changed.");
    }
    const args = plistProgramArguments(text);
    return agentOwnership(home).state === "ours" && args.length === 1 && args[0] === launcherPath(home)
      && loaded.ok && loaded.out.split("\n").some(line => line.trim() === `path = ${plist}`)
      && loaded.out.split("\n").some(line => line.trim() === `program = ${launcherPath(home)}`);
  },
  deps(repo) {
    return spawnSync("npm", ["--prefix", repo, "ls", "--all", "--omit=dev", "--json", "--logs-max=0", "--no-update-notifier"], { stdio: "ignore", timeout: 20_000 }).status === 0;
  },
  ownedPorts: (pid, ports) => Object.values(ports).every(port => {
    const owners = listenPids(port);
    return owners?.length === 1 && owners[0] === pid;
  }),
  identity: (home, pid) => routerIdentity(home, { expectedPid: pid }),
  // Do not exclude the caller's turn: a normal switch must not interrupt that turn either.
  activity: home => readRestartState(home, probeRestart, ""),
  ready(pid, ports) {
    if (!mac.ownedPorts(pid, ports)) return false;
    const admin = probeRestart(`http://127.0.0.1:${ports.admin}/api/restart`, 1_000);
    return !!admin && admin !== "missing" && admin.pid === pid && [ports.proxy, ports.ingress].every(port =>
      spawnSync("/usr/bin/nc", ["-z", "-G", "1", "127.0.0.1", String(port)], { stdio: "ignore", timeout: 2_000 }).status === 0);
  },
  restart(home, commands, beforeSignal) {
    const result = restartAgent(home, { onProgress: console.log, beforeSignal }, launchctl, pid => {
      const current = processInfo();
      if (!current || current.pid !== pid) return "absent";
      return commands.includes(current.command) ? mac.identity(home, pid) : "other";
    });
    return result === "drained" || result === "kickstarted";
  },
  sign(app) {
    execFileSync("/usr/bin/codesign", ["--force", "--sign", "-", "--identifier", BUNDLE_ID, app], { timeout: 10_000 });
  },
  verifySignature(app) {
    execFileSync("/usr/bin/codesign", ["--verify", "-R", `=identifier "${BUNDLE_ID}"`, app], { timeout: 10_000 });
  },
  sleep,
  print: console.log,
};

function snapshot(file: string): Files {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error(`Not a regular, unlinked install file: ${file}`);
  return { file, before: fs.readFileSync(file), mode: stat.mode & 0o777 };
}

function replace(file: Files, bytes: Buffer | string) {
  const dir = fs.mkdtempSync(path.join(path.dirname(file.file), ".ripple-switch-"));
  try {
    const staged = path.join(dir, "new");
    fs.writeFileSync(staged, bytes, { mode: file.mode });
    fs.chmodSync(staged, file.mode);
    fs.renameSync(staged, file.file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function portsFor(home: string): Ports {
  const cfg = JSON.parse(read(path.join(home, "config.json")));
  const proxy = cfg.listen?.port ?? DEFAULTS.listen.port;
  const admin = cfg.admin?.port ?? proxy + 1;
  const ingress = cfg.listen?.openaiPort ?? proxy + 2;
  const ports = [proxy, admin, ingress];
  if (new Set(ports).size !== 3 || ports.some(p => !Number.isInteger(p) || p < 1 || p > 65535)) {
    throw new Error("Expected three distinct, fixed router ports in config.json");
  }
  return { proxy, admin, ingress };
}

export function rippleSwitch(mode: Mode | "status", force = false, user = os.homedir(), ops: SwitchOps = mac): void {
  const home = path.join(user, ".clauderipple");
  const repos = { main: path.join(user, "clauderipple"), dev: path.join(user, "Coding/experiments/clauderipple/clauderipple-worktrees/dev") };
  const modes = ["main", "dev"] as const;
  const paths = path.join(home, "paths.json");
  const settings = path.join(user, ".claude/settings.json");
  const launcher = launcherPath(home);
  const current = ops.process();
  const modDir = (m: Mode) => within(repos[m], MOD);
  const modList = (s: { env?: Record<string, unknown> }) => {
    const value = s.env?.[PLUGIN_DIRS];
    return typeof value === "string" ? value.split(path.delimiter) : [];
  };
  const running = modes.find(m => current?.command.endsWith(` ${within(repos[m], ROUTER)}`));
  if (mode === "status") {
    const dirs = modList(JSON.parse(read(settings)));
    const mods = modes.filter(m => dirs.includes(modDir(m)));
    const agrees = running !== undefined && mods.length === 1 && mods[0] === running;
    ops.print(current ? `Running: ${running ? `${running} (${repos[running]})` : "unknown checkout"}, PID ${current.pid}` : "Running: no launchd router PID");
    ops.print(`Registered mod: ${mods.map(m => `${m} (${modDir(m)})`).join(", ") || "neither checkout"}. Service/mod: ${agrees ? "agree" : running ? "MISMATCH" : "unverified"}.`);
    return;
  }
  const repo = repos[mode];
  const rel = { router: ROUTER, cli: "packages/cli/src/index.ts", hookScript: "packages/cli/src/hooks/agent-title.ts" };
  for (const file of ["package.json", "package-lock.json", ...Object.values(rel), `${MOD}/.claude-plugin/plugin.json`]) {
    if (!fs.statSync(within(repo, file), { throwIfNoEntry: false })?.isFile()) throw new Error(`Target checkout missing ${within(repo, file)}. Restore the ${mode} checkout at ${repo}.`);
  }
  if (mode === "dev") {
    const registration = within(repo, "packages/cli/src/registration.ts");
    const capability = `export const SWITCH_TRAY_REGISTRATION = ${SWITCH_TRAY_REGISTRATION};`;
    if (!fs.statSync(registration, { throwIfNoEntry: false })?.isFile() || !read(registration).split(/\r?\n/).includes(capability)) {
      throw new Error("Update the dev checkout to a version whose Repair preserves the main login tray; no files changed.");
    }
  }
  const trayCli = within(repos.main, rel.cli);
  if (!fs.statSync(trayCli, { throwIfNoEntry: false })?.isFile()) throw new Error(`Main checkout is missing the tray entry point: ${trayCli}`);
  if (!ops.deps(repo)) throw new Error(`Cannot verify target dependencies. With Node 24+ and npm on PATH, run: cd ${shellQuote(repo)} && npm ci`);
  if (!current || !running || !ops.registered(home)) throw new Error("Expected a running source-checkout router owned by the standard ClaudeRipple LaunchAgent; no files changed.");
  const ports = portsFor(home);
  if (ops.identity(home, current.pid) !== "ours") throw new Error("Cannot verify the router installation ID and PID; no files changed.");
  if (!ops.ownedPorts(current.pid, ports)) throw new Error("The running router does not own all configured ports; no files changed.");
  const activityFor = (pid: number) => {
    const state = ops.activity(home);
    if (!state || typeof state !== "object" || state.pid !== pid) return null;
    const { agyTurns, modelCalls, imageCalls, heldCalls } = state;
    if (modelCalls === undefined || imageCalls === undefined || heldCalls === undefined || ![agyTurns, modelCalls, imageCalls, heldCalls].every(n => Number.isSafeInteger(n) && n >= 0)) return null;
    return agyTurns + modelCalls + imageCalls + heldCalls;
  };
  if (!force) {
    let activity: number | null = null;
    for (let i = 0; i < 3; i++) {
      activity = activityFor(current.pid);
      if (activity === 0) break;
      if (i === 0) ops.print("Waiting briefly for the router to become idle…");
      if (i < 2) ops.sleep(1_000);
    }
    if (activity !== 0) throw new Error(`${activity === null ? "Cannot verify router activity" : "Router is still busy"}; no files changed. Try again when idle, or use --force to override.`);
  }

  const lock = path.join(home, ".ripple-switch.lock");
  try { fs.mkdirSync(lock, { mode: 0o700 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    throw new Error(`Another switch is running, or a switch was interrupted. Check status and the install before removing ${lock}.`);
  }
  try {
    const p = snapshot(paths), l = snapshot(launcher), s = snapshot(settings), ownerFile = snapshot(ownersPath(settings));
    const installed = JSON.parse(p.before.toString());
    if (installed.repo !== repos[running] || installed.install?.kind !== "checkout" || typeof installed.node !== "string"
      || !path.isAbsolute(installed.node) || Object.entries(rel).some(([key, file]) => installed[key] !== within(repos[running], file))) {
      throw new Error("paths.json does not match the running source checkout; no files changed.");
    }
    fs.accessSync(installed.node, fs.constants.X_OK);
    const command = (root: string) => `${installed.node} ${within(root, ROUTER)}`;
    const script = (m: Mode, developmentBuild = m === "dev", tray = developmentBuild ? trayCli : undefined) =>
      launcherScript({ home, node: installed.node, script: within(repos[m], ROUTER), developmentBuild, ...(tray ? { trayCli: tray } : {}) });
    const liveCommand = command(repos[running]);
    const legacy = launcherScript({ home, node: installed.node, script: within(repos[running], ROUTER), developmentBuild: running === "dev" });
    if (current.command !== liveCommand || ![script(running), script(running, false), legacy].includes(l.before.toString())) {
      throw new Error("The router launcher is not the expected generated launcher; no files changed.");
    }
    const config = JSON.parse(s.before.toString());
    const dirs = modList(config);
    const knownMods = dirs.filter(dir => modes.some(m => dir === modDir(m)));
    const { store, error } = readOwners(settings);
    if (error) throw new Error(error);
    const claim = store.homes[ownerHomeKey(home)];
    const oldMod = knownMods[0];
    if (!oldMod || knownMods.length !== 1 || !claim?.mods?.includes(oldMod) || [oldMod, modDir(mode)].some(dir => claimedElsewhere(store, home, c => c.mods, dir))) {
      throw new Error("Expected exactly one mod path owned by this installation; no files changed.");
    }
    const changes: Array<[Files, string]> = [];
    if (oldMod !== modDir(mode)) {
      claim.mods = claim.mods.map(dir => dir === oldMod ? modDir(mode) : dir);
      config.env[PLUGIN_DIRS] = dirs.map(dir => dir === oldMod ? modDir(mode) : dir).join(path.delimiter);
      changes.push([ownerFile, json(store)], [s, json(config)]);
    }
    const dev = mode === "dev";
    if (repo !== installed.repo || (installed.developmentBuild === true) !== dev || installed.trayCli !== (dev ? trayCli : undefined)) {
      for (const [key, file] of Object.entries(rel)) installed[key] = within(repo, file);
      if (dev) {
        installed.developmentBuild = true;
        installed.trayCli = trayCli;
      } else {
        delete installed.developmentBuild;
        delete installed.trayCli;
      }
      changes.push([p, json({ ...installed, repo })]);
    }
    const launcherChanged = l.before.toString() !== script(mode);
    if (launcherChanged) changes.push([l, script(mode)]);
    const live = ops.process();
    if (live?.pid !== current.pid || live.command !== liveCommand) throw new Error("The running router changed during preflight; retry. No files changed.");
    const app = bundlePath(home);
    const signatureDir = path.join(app, "Contents/_CodeSignature");
    if (launcherChanged) ops.verifySignature(app);
    const signature = launcherChanged ? fs.readdirSync(signatureDir).map(name => snapshot(path.join(signatureDir, name))) : [];
    const applied: Array<[Files, string]> = [];
    let signing = false;
    const targetCommand = command(repo);
    const commands = [liveCommand, targetCommand];
    const requireIdle = (pid: number) => {
      if (!force && activityFor(pid) !== 0) throw new Error("Router became busy or activity could not be verified; not stopping it.");
    };
    const verified = (proc: Process, expected: string) => proc.command === expected && ops.ready(proc.pid, ports)
      && ops.identity(home, proc.pid) === "ours" && ops.process()?.pid === proc.pid;
    const verify = (expected: string, previousPid: number | null) => {
      for (let i = 0; i < 20; i++) {
        const proc = ops.process();
        if (proc && proc.pid !== previousPid && verified(proc, expected)) return;
        if (i < 19) ops.sleep(PID_POLL_MS);
      }
      throw new Error(`Could not verify process and listeners for ${expected}`);
    };
    try {
      if (changes.length) withFileLock(settings, () => {
        for (const file of [s, ownerFile, p, l]) {
          if (!snapshot(file.file).before.equals(file.before)) throw new Error(`${file.file} changed during preflight`);
        }
        for (const [file, next] of changes) {
          replace(file, next);
          applied.push([file, next]);
        }
      });
      if (launcherChanged) {
        signing = true;
        ops.sign(app);
        ops.verifySignature(app);
        if (ops.process()?.pid !== current.pid) throw new Error("The running router changed during signing.");
        if (!ops.restart(home, commands, pid => {
          if (pid !== current.pid) throw new Error("The running router changed before restart.");
          requireIdle(pid);
        })) throw new Error("LaunchAgent restart failed");
      }
      verify(targetCommand, launcherChanged ? current.pid : null);
    } catch (error) {
      const failures: string[] = [];
      try {
        if (applied.length) withFileLock(settings, () => {
          for (const [file, next] of applied.reverse()) {
            try {
              if (read(file.file) !== next) throw new Error(`${file.file} was changed by another process; refusing to overwrite it`);
              replace(file, file.before);
            } catch (err) { failures.push(String(err)); }
          }
        });
      } catch (err) { failures.push(String(err)); }
      if (signing) {
        try {
          if (!snapshot(launcher).before.equals(l.before)) throw new Error("Launcher was not restored; not rewriting its signature");
          for (const file of signature) replace(file, file.before);
          for (const name of fs.readdirSync(signatureDir)) {
            if (!signature.some(file => file.file === path.join(signatureDir, name))) fs.unlinkSync(path.join(signatureDir, name));
          }
          ops.verifySignature(app);
        } catch (err) { failures.push(String(err)); }
      }
      if (signing && failures.length === 0) {
        try {
          const proc = ops.process();
          if (!proc || !verified(proc, liveCommand)) {
            if (!ops.restart(home, commands, pid => {
              if (pid !== proc?.pid) throw new Error("The running router changed before rollback restart.");
              requireIdle(pid);
            })) throw new Error("LaunchAgent rollback restart failed");
            verify(liveCommand, proc?.pid ?? null);
          }
        } catch (err) { failures.push(String(err)); }
      }
      throw new Error(`${error}\n${failures.length ? `ROLLBACK NOT VERIFIED: ${failures.join("; ")}` : signing ? `ROLLBACK VERIFIED: restored files and verified ${running} is running.` : "Files restored; the switch did not restart the router."}`);
    }
    ops.print(`Running ${mode}: ${repo} (ports ${ports.proxy}/${ports.admin}/${ports.ingress} verified).`);
    ops.print("Start a new Claude Code session. For the band, quit and reopen Claude Desktop yourself. Tray login still uses the main checkout.");
  } finally {
    fs.rmdirSync(lock);
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [mode, flag, ...rest] = process.argv.slice(2);
    if ((mode !== "main" && mode !== "dev" && mode !== "status") || (flag !== undefined && (flag !== "--force" || mode === "status")) || rest.length) {
      throw new Error("Usage: ripple-switch main|dev [--force] | ripple-switch status");
    }
    if (process.platform !== "darwin") throw new Error("ripple-switch requires macOS and the source-checkout LaunchAgent.");
    rippleSwitch(mode, flag === "--force");
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
