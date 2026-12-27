import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { startAdmin } from "../src/admin.ts";
import { ConfigStore } from "../src/config.ts";
import { Logger } from "../src/log.ts";
import { ChatGptAccountPool, readChatGptAccounts, removeChatGptAccount, saveChatGptAccount, updateChatGptAccount } from "../src/providers/chatgpt/accounts.ts";
import { RequestLog } from "../src/requestlog.ts";
import { main } from "../../../scripts/import-dsh.ts";

const HOUR = 3600_000;
const KEY = "sk-SECRETKEY";
// The command needs macOS's launchd and Ruby.
const mac = { skip: process.platform !== "darwin" };

function jwt(email: string, serial: string): string {
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${b64({ alg: "none" })}.${b64({ "https://api.openai.com/profile": { email }, serial })}.SECRETSIG`;
}

type Fake = { n: number; expires?: number; serial?: string; valid?: boolean };
const accountId = (n: number) => `00000000-secret-account-${n}`;
const grant = ({ n, expires = Date.now() + HOUR, serial = "a" }: Fake) => ({
  type: "oauth", access: jwt(`u${n}@example.test`, serial), refresh: `rt-SECRET-${n}-${serial}`, expires, accountId: accountId(n),
});

function writeDsh(dir: string, accounts: Fake[], extra: { route?: Fake; active?: number; refs?: unknown } = {}): void {
  const records: Record<string, unknown> = {};
  for (const account of accounts) {
    records[`multi-account/openai-codex-0000000${account.n}`] = { kind: "grant", payload: { valid: account.valid ?? true, order: 0, provider: "openai-codex", label: `Label ${account.n}`, grant: grant(account) } };
  }
  if (extra.route) records["llm-pi-ai/openai-codex"] = { payload: grant(extra.route) };
  if (extra.active) records["multi-account/active"] = { payload: { "openai-codex": `openai-codex-0000000${extra.active}` } };
  // JSON is YAML.
  fs.writeFileSync(path.join(dir, ".credentials.yaml"), JSON.stringify({ version: 1, records, refs: extra.refs ?? { INFERHUB_API_KEY: KEY, LUTHEOS_API_KEY: KEY, MAGPIE_GATEWAY_KEY: KEY } }));
}

type Ctx = { home: string; dsh: string; agents: string; calls: string[][]; output: string[]; run: (...args: string[]) => Promise<number>; config: () => any };

async function withHome(providers: Record<string, unknown>, fn: (ctx: Ctx) => Promise<void>): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-dsh-"));
  const home = path.join(root, "ripple");
  const dsh = path.join(root, "dsh");
  const agents = path.join(root, "agents");
  fs.mkdirSync(home);
  fs.mkdirSync(dsh);
  const env = { HOME: root, CLAUDERIPPLE_HOME: home, DSH_HOME: dsh, CLAUDE_SETTINGS_PATH: path.join(root, "settings.json"), CLAUDERIPPLE_LAUNCH_AGENTS_DIR: agents, CLAUDERIPPLE_LAUNCHCTL: "/usr/bin/false" };
  const previous = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const configFile = path.join(home, "config.json");
  // Port 0: the default admin port may be a live router.
  fs.writeFileSync(configFile, JSON.stringify({ providers, admin: { port: 0 } }));
  const store = new ConfigStore(configFile);
  const log = path.join(root, "admin.log");
  const admin = await startAdmin({
    config: () => store.get(), configFile, log: new Logger(log, 1_000_000, 1, false),
    stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 }), health: () => 0, version: "0.0.0-test",
    requests: new RequestLog(path.join(home, "logs", "requests.jsonl")),
  });
  // The script finds the port in config.json; port 0 is only known now.
  fs.writeFileSync(configFile, JSON.stringify({ providers, admin: { port: admin.port } }));
  const calls: string[][] = [];
  const output: string[] = [];
  try {
    await fn({
      home, dsh, agents, calls, output,
      config: () => JSON.parse(fs.readFileSync(configFile, "utf8")),
      run: (...args) => main(args, { say: (line) => output.push(line), launchctl: (a) => { calls.push(a); return { ok: true, out: "" }; } }),
    });
    assert.doesNotMatch(output.join("\n"), /SECRET|secret-account/i, "no token, key or account id in the output");
  } finally {
    admin.close();
    for (const [k, v] of Object.entries(previous)) v === undefined ? delete process.env[k] : (process.env[k] = v);
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test("setup imports without refresh tokens, adds providers as the dashboard does, installs the agent", mac, async () => {
  await withHome({}, async ({ home, dsh, agents, calls, config, run }) => {
    const later = Date.now() + 5 * HOUR;
    writeDsh(dsh, [{ n: 1 }, { n: 2 }, { n: 3, expires: Date.now() - 1 }, { n: 4, valid: false }], { active: 2, route: { n: 2, expires: later, serial: "route" } });
    assert.equal(await run(), 0);
    const accounts = readChatGptAccounts(home);
    assert.deepEqual(accounts.map((a) => a.label), ["Label 1", "Label 2"]);
    assert.ok(accounts.every((a) => a.refreshToken === undefined));
    assert.equal(accounts[1]!.expiresAt, later, "the active account takes the newer route grant");
    assert.equal(fs.statSync(path.join(home, "chatgpt-accounts.json")).mode & 0o777, 0o600);
    assert.equal(fs.statSync(path.join(home, "dsh-import.json")).mode & 0o777, 0o600);

    const saved = config();
    assert.deepEqual(Object.keys(saved.providers).sort(), ["chatgpt", "inferhub", "lutheos", "magpie-local"]);
    assert.equal(saved.providers["magpie-local"].headers.authorization, `Bearer ${KEY}`);
    assert.deepEqual(saved.providers.inferhub.caps, { effortLevels: [], reasoning: "none" });
    assert.deepEqual(saved.providers["magpie-local"].models[0].effortLevels, []);
    assert.equal(saved.cli.extraModels.length, 12 + 5);
    const gpt = Object.fromEntries(saved.providers.chatgpt.models.map((m: any) => [m.id, m]));
    assert.deepEqual([gpt["gpt-6.2-sol"].contextWindow, gpt["gpt-6.1-sol"].contextWindow, gpt["gpt-5.5"].contextWindow], [950_000, 475_000, 258_400]);
    assert.deepEqual(gpt["gpt-5.5"].effortLevels, ["low", "medium", "high", "xhigh"]);
    assert.equal(gpt["gpt-6.3-astra"].effortLevels.at(-1), "max");
    assert.equal(saved.cli.extraModels.find((m: any) => m.model === "minimax-m4").contextWindow, 1_000_000);

    const plist = fs.readFileSync(path.join(agents, "com.clauderipple.dsh-sync.plist"), "utf8");
    assert.match(plist, /<string>--sync<\/string>/);
    assert.match(plist, /<integer>900<\/integer>/);
    assert.doesNotMatch(plist, /SECRET/);
    assert.equal(calls.at(-1)![0], "bootstrap");
  });
});

test("a second run changes nothing, --sync is silent, and existing providers stay untouched", mac, async () => {
  const mine = { type: "openai-compatible", url: "http://127.0.0.1:1/v1", preset: "inferhub", models: [{ id: "x", name: "x" }] };
  await withHome({ "my-hub": mine }, async ({ home, dsh, output, config, run }) => {
    writeDsh(dsh, [{ n: 1 }]);
    assert.equal(await run(), 0);
    assert.deepEqual(config().providers["my-hub"], mine);
    assert.equal(config().providers.inferhub, undefined);
    const id = readChatGptAccounts(home)[0]!.id;
    updateChatGptAccount(home, id, { label: "Mine", paused: true, preferred: true, usageCap: 50 });
    const files = ["chatgpt-accounts.json", "config.json", "dsh-import.json"].map((f) => path.join(home, f));
    const before = files.map((f) => fs.readFileSync(f, "utf8"));
    assert.equal(await run(), 0);
    output.length = 0;
    assert.equal(await run("--sync"), 0);
    assert.deepEqual(output, []);
    assert.deepEqual(files.map((f) => fs.readFileSync(f, "utf8")), before);

    writeDsh(dsh, [{ n: 1, expires: Date.now() + 9 * HOUR, serial: "b" }]);
    assert.equal(await run("--sync"), 0);
    const [account] = readChatGptAccounts(home);
    assert.deepEqual([account!.label, account!.paused, account!.preferred, account!.usageCap], ["Mine", true, true, 50]);
    assert.doesNotMatch(output.join(), /@|Mine|Label/);
  });
});

test("--sync revives an expired account and does not re-add a removed one", mac, async () => {
  await withHome({}, async ({ home, dsh, run }) => {
    writeDsh(dsh, [{ n: 1 }, { n: 2 }]);
    await run("--sync");
    const [first, second] = readChatGptAccounts(home);
    removeChatGptAccount(home, second!.id);
    const pool = new ChatGptAccountPool({ home, mode: "own", log: new Logger(null, 1_000_000, 1, false), now: () => first!.expiresAt + 1 });
    assert.deepEqual(await pool.credentials(), []);
    assert.equal(await pool.forceRefresh(first!.id), false);
    assert.equal(readChatGptAccounts(home)[0]!.needsReauth, undefined);

    writeDsh(dsh, [{ n: 1, expires: first!.expiresAt + HOUR, serial: "b" }, { n: 2, expires: first!.expiresAt + HOUR, serial: "b" }]);
    await run("--sync");
    assert.equal(readChatGptAccounts(home).length, 1);
    assert.equal((await pool.credentials()).length, 1);
  });
});

test("--take-over imports refresh tokens after stopping the sync; an own login is left alone", mac, async () => {
  await withHome({}, async ({ home, dsh, calls, output, run }) => {
    saveChatGptAccount(home, { accessToken: jwt("u2@example.test", "own"), refreshToken: "rt-SECRET-own", accountId: accountId(2), expiresAt: Date.now() + HOUR });
    writeDsh(dsh, [{ n: 1, expires: Date.now() - 1 }, { n: 2, expires: Date.now() + 9 * HOUR }]);
    assert.equal(await run("--take-over"), 0);
    assert.equal(calls[0]![0], "bootout");
    const tokens = readChatGptAccounts(home).map((a) => a.refreshToken);
    assert.deepEqual(tokens, ["rt-SECRET-own", "rt-SECRET-1-a"]);
    assert.match(output.join("\n"), /rimuovi questi account da DSH/);
    assert.equal(await run("--stop-sync"), 0);
    assert.equal(readChatGptAccounts(home).length, 2);
  });
});

test("--dry-run changes nothing", mac, async () => {
  await withHome({}, async ({ home, dsh, agents, calls, output, config, run }) => {
    writeDsh(dsh, [{ n: 1 }]);
    assert.equal(await run("--dry-run"), 0);
    assert.deepEqual(fs.readdirSync(home).filter((f) => f !== "logs"), ["config.json"]);
    assert.deepEqual(config().providers, {});
    assert.equal(fs.existsSync(agents), false);
    assert.equal(calls.length, 0);
    assert.match(output.join("\n"), /verrebbe aggiunto/);
  });
});

test("malformed input and a silent router stop before any change, leaking nothing", mac, async () => {
  await withHome({}, async ({ home, dsh, output, run }) => {
    fs.writeFileSync(path.join(dsh, ".credentials.yaml"), `refs:\n  INFERHUB_API_KEY: ${KEY}\n  bad: [${KEY}\n`);
    assert.equal(await run(), 1);
    assert.match(output.at(-1)!, /non è YAML valido/);
    writeDsh(dsh, [{ n: 1 }], { refs: [KEY] });
    assert.equal(await run(), 1);
    assert.match(output.at(-1)!, /refs/);
    writeDsh(dsh, [{ n: 1 }]);
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ providers: {}, admin: { port: 1 } }));
    assert.equal(await run(), 1);
    assert.equal(fs.existsSync(path.join(home, "chatgpt-accounts.json")), false);
  });
});

test("loads, reads real YAML and writes an account with only proper-lockfile installed", mac, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cr-dsh-bare-"));
  try {
    const repo = path.join(root, "repo");
    // The live checkout has the production dependencies the script reaches, and no YAML library.
    const deps = ["proper-lockfile", "graceful-fs", "retry", "signal-exit"].map((name) => `node_modules/${name}`);
    for (const part of ["package.json", "scripts/import-dsh.ts", "packages/router", ...deps]) {
      fs.cpSync(new URL(`../../../${part}`, import.meta.url), path.join(repo, part), { recursive: true, filter: (from) => !from.endsWith("node_modules") });
    }
    const home = path.join(root, "home");
    // Block YAML with what safe_load refuses by default: a timestamp, a date and an alias.
    fs.writeFileSync(path.join(root, ".credentials.yaml"), [
      "version: 1", "records:", "  multi-account/openai-codex-00000001:", "    kind: grant", "    createdAt: 2026-12-01T10:00:00Z", "    day: 2026-12-01",
      "    payload:", "      valid: true", "      label: Società", "      grant: &g", "        type: oauth", `        access: ${jwt("u1@example.test", "a")}`,
      `        expires: ${Date.now() + HOUR}`, `        accountId: ${accountId(1)}`, "  copy:", "    payload: *g", "",
    ].join("\n"));
    const out = execFileSync(process.execPath, [path.join(repo, "scripts", "import-dsh.ts"), "--sync"], {
      encoding: "utf8", env: { HOME: root, CLAUDERIPPLE_HOME: home, DSH_HOME: root },
    });
    assert.match(out, /1 aggiunti/);
    assert.equal(readChatGptAccounts(home)[0]!.label, "Società");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
