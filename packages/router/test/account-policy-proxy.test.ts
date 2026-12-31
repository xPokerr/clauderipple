// The account policy through the real TLS proxy: Claude OAuth accounts and ChatGPT accounts.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";

import { startAdmin } from "../src/admin.ts";
import { CertStore } from "../src/certs.ts";
import { ConfigStore, DEFAULTS, type AccountPolicy, type Config } from "../src/config.ts";
import { UpstreamHealth } from "../src/health.ts";
import { Logger } from "../src/log.ts";
import { saveClaudeOAuthAccount, updateClaudeAccount } from "../src/providers/anthropic-accounts.ts";
import { ObservedClaudeCodeAuth } from "../src/providers/anthropic-observed.ts";
import { saveChatGptAccount } from "../src/providers/chatgpt/accounts.ts";
import { Proxy } from "../src/proxy.ts";
import { RequestLog } from "../src/requestlog.ts";
import { createCa, createLeaf } from "../src/x509.ts";
import { readLogged } from "./logged.ts";

const freePort = (): Promise<number> => new Promise((resolve) => {
  const server = net.createServer();
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address() as net.AddressInfo;
    server.close(() => resolve(port));
  });
});

async function rig(t: TestContext, provider: Config["providers"][string], model: string) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "cr-account-policy-"));
  const previous = { CLAUDERIPPLE_HOME: process.env.CLAUDERIPPLE_HOME, CODEX_HOME: process.env.CODEX_HOME };
  process.env.CLAUDERIPPLE_HOME = home;
  process.env.CODEX_HOME = home;

  const ca = createCa({ cn: "clauderipple account policy test" });
  const leaf = createLeaf({ host: "localhost", caCertPem: ca.certPem, caKeyPem: ca.keyPem });
  fs.writeFileSync(path.join(home, "ca.pem"), ca.certPem);
  fs.writeFileSync(path.join(home, "ca.key"), ca.keyPem);

  /** Bearer tokens in the order they were sent upstream. */
  const sent: string[] = [];
  /** Percent used (both windows) per token, and the status a token is refused with. */
  const used = new Map<string, number>();
  const refused = new Map<string, number>();
  const answer = (token: string): number => { sent.push(token); return refused.get(token) ?? 200; };

  const upstream = https.createServer({ cert: leaf.certPem, key: leaf.keyPem }, (req, res) => {
    req.resume();
    req.on("end", () => {
      const status = answer(String(req.headers.authorization).replace("Bearer ", ""));
      res.writeHead(status, { "content-type": "application/json", ...(status === 429 ? { "retry-after": "300" } : {}) });
      res.end(JSON.stringify(status === 200 ? { id: "msg", type: "message", role: "assistant", content: [], usage: {} } : { type: "error", error: { type: "rate_limit_error" } }));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));

  const fetch_ = globalThis.fetch;
  // Usage lookups and the Codex backend; nothing leaves this process.
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const token = String(new Headers(init?.headers).get("authorization")).replace("Bearer ", "");
    const percent = used.get(token) ?? 0;
    if (url.pathname === "/api/oauth/usage") return Response.json({ five_hour: { utilization: percent }, seven_day: { utilization: percent } });
    if (url.pathname === "/wham/usage") return Response.json({ rate_limit: {
      primary_window: { used_percent: percent, limit_window_seconds: 18000, reset_after_seconds: 600 },
      secondary_window: { used_percent: percent, limit_window_seconds: 604800, reset_after_seconds: 1200 },
    } });
    if (url.hostname !== "codex.example.test") return new Response("", { status: 404 });
    const status = answer(token);
    if (status !== 200) return Response.json({ error: { type: "usage_limit_reached" } }, { status, headers: { "retry-after": "600" } });
    const done = { type: "response.completed", response: { id: "r", output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }], usage: { input_tokens: 1, output_tokens: 1 } } };
    return new Response(`data: ${JSON.stringify(done)}\n\n`, { headers: { "content-type": "text/event-stream" } });
  });

  const observed = new ObservedClaudeCodeAuth();
  observed.observe(["authorization", "Bearer current-token", "anthropic-version", "2023-06-01"]);
  const port = await freePort();
  const cfg: Config = {
    ...DEFAULTS,
    upstream: "localhost",
    listen: { host: "127.0.0.1", port },
    providers: { p: provider },
    routes: { "claude-opus-4-8": { provider: "p", model } },
    direct: [],
  };
  let source = (): Config => cfg;
  const proxy = new Proxy({
    config: () => source(),
    log: new Logger(path.join(home, "router.log"), 1e6, 1, false),
    certs: new CertStore(home),
    health: new UpstreamHealth(() => 100, () => {}),
    home,
    requests: new RequestLog(path.join(home, "requests.jsonl")),
    observedClaudeCodeAuth: observed,
    claudeCodeCredentialReaders: { keychain: () => null, credentialsFile: () => null },
    claudeLoginKey: () => undefined,
    upstreamPort: (upstream.address() as net.AddressInfo).port,
    upstreamAgent: new https.Agent({ ca: ca.certPem }),
  });
  await proxy.listen();
  t.after(async () => {
    proxy.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  const send = async (conversation = "c1"): Promise<number> => {
    const socket = net.connect(port, "127.0.0.1");
    await new Promise<void>((resolve) => socket.once("connect", resolve));
    socket.write("CONNECT localhost:443 HTTP/1.1\r\nHost: localhost:443\r\n\r\n");
    await new Promise<void>((resolve) => socket.once("data", resolve));
    const secure = tls.connect({ socket, servername: "localhost", ca: ca.certPem });
    await new Promise<void>((resolve) => secure.once("secureConnect", resolve));
    const body = JSON.stringify({ model: "claude-opus-4-8", max_tokens: 32, metadata: { user_id: conversation }, messages: [{ role: "user", content: conversation }] });
    secure.write(`POST /v1/messages HTTP/1.1\r\nHost: localhost\r\ncontent-type: application/json\r\nauthorization: Bearer current-token\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
    const first = await new Promise<Buffer>((resolve) => secure.once("data", (chunk: Buffer) => setTimeout(() => resolve(chunk), 30)));
    secure.destroy();
    return Number(/^HTTP\/1\.1 (\d{3})/.exec(first.toString("latin1"))?.[1] ?? 0);
  };

  const setPolicy = (accountPolicy: AccountPolicy): void => { cfg.providers = { p: { ...provider, accountPolicy } as Config["providers"][string] }; };
  /** From here on the router reads `file` as the live router does, and the admin API saves into it. */
  const fromDisk = async () => {
    const file = path.join(home, "config.json");
    fs.writeFileSync(file, JSON.stringify({ ...cfg, admin: { port: 0 } }));
    const errors: string[] = [];
    const store = new ConfigStore(file, (_config, found) => errors.push(...found));
    source = () => store.get();
    const previousSettings = process.env.CLAUDE_SETTINGS_PATH;
    process.env.CLAUDE_SETTINGS_PATH = path.join(home, "claude-settings.json");
    const admin = await startAdmin({
      config: source,
      configFile: file,
      log: new Logger(null, 1e6, 1, false),
      stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 }),
      health: () => 0,
      version: "0.0.0-test",
      requests: new RequestLog(path.join(home, "admin-requests.jsonl")),
      claudeCodeCredentialReaders: { keychain: () => null, credentialsFile: () => null },
    });
    t.after(() => {
      admin.close();
      if (previousSettings === undefined) delete process.env.CLAUDE_SETTINGS_PATH; else process.env.CLAUDE_SETTINGS_PATH = previousSettings;
    });
    /** What a dashboard save does: read the config, change the provider, PUT it all back. */
    const put = async (change: (provider: Record<string, unknown>) => void): Promise<number> => {
      const url = `http://127.0.0.1:${admin.port}/api/config`;
      const next = await (await fetch_(url)).json() as { providers: Record<string, Record<string, unknown>> };
      change(next.providers.p!);
      const res = await fetch_(url, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(next) });
      await res.text();
      return res.status;
    };
    return { put, errors, saved: () => JSON.parse(fs.readFileSync(file, "utf8")).providers.p as Record<string, unknown> };
  };
  return { home, proxy, sent, used, refused, send, setPolicy, fromDisk, log: () => readLogged(path.join(home, "router.log")) };
}

const CLAUDE: Config["providers"][string] = { type: "anthropic", auth: "claude-code", accountPool: true, models: [{ id: "claude-opus-5" }] };
const CHATGPT: Config["providers"][string] = { type: "chatgpt", auth: "own", url: "https://codex.example.test", models: [{ id: "gpt-6-sol" }] };

async function claudeRig(t: TestContext, expiresInMs = 3_600_000) {
  const r = await rig(t, CLAUDE, "claude-opus-5");
  const stored = saveClaudeOAuthAccount(r.home, { accessToken: "stored-token", refreshToken: "stored-refresh", expiresAt: Date.now() + expiresInMs, accountId: "uuid", email: "s@example.test" });
  return { ...r, stored, tokens: ["current-token", "stored-token"] as const, prime: () => r.proxy.claudeUsage.snapshot() };
}

async function chatgptRig(t: TestContext) {
  const r = await rig(t, CHATGPT, "gpt-6-sol");
  for (const name of ["a", "b"]) saveChatGptAccount(r.home, { accessToken: `token-${name}`, accountId: `workspace-${name}`, expiresAt: Date.now() + 3_600_000 });
  return { ...r, tokens: ["token-a", "token-b"] as const, prime: () => r.proxy.chatgptFetchRateLimits("p") };
}

for (const [name, make] of [["Claude", claudeRig], ["ChatGPT", chatgptRig]] as const) {
  test(`${name}: no policy keeps a conversation on a nearly spent account and fails over on 429`, async (t) => {
    const r = await make(t);
    const [first, second] = r.tokens;
    r.used.set(first, 95);
    await r.prime();
    assert.equal(await r.send(), 200);
    assert.equal(await r.send(), 200);
    r.refused.set(first, 429);
    assert.equal(await r.send(), 200);
    assert.deepEqual(r.sent, [first, first, first, second]);
    assert.doesNotMatch(await r.log(), /conversation moved off/);
  });

  test(`${name}: a policy set while running moves a low account's conversation`, async (t) => {
    const r = await make(t);
    const [first, second] = r.tokens;
    r.used.set(first, 95);
    r.used.set(second, 10);
    await r.prime();
    assert.equal(await r.send(), 200);
    r.setPolicy({ reserve: { fiveHour: 20 } });
    assert.equal(await r.send(), 200);
    assert.equal(await r.send(), 200);
    assert.deepEqual(r.sent, [first, second, second]);
    const log = await r.log();
    assert.equal(log.match(/conversation moved off account \S{1,8}: 5-hour window has 5% left/g)?.length, 1);
    assert.doesNotMatch(log, /token-a|token-b|stored-token|current-token|@example/);
  });

  test(`${name}: autoSwitch off does not try the second account after a 429`, async (t) => {
    const r = await make(t);
    const [first] = r.tokens;
    r.setPolicy({ autoSwitch: false });
    r.refused.set(first, 429);
    assert.equal(await r.send(), 429);
    await r.send();
    assert.ok(r.sent.every((token) => token === first), r.sent.join());
  });
}

test("Claude: autoSwitch off with the preferred account's token lapsed and unrefreshable never uses another", async (t) => {
  const r = await claudeRig(t, -1000);
  updateClaudeAccount(r.home, r.stored.id, { preferred: true });
  r.setPolicy({ autoSwitch: false });
  assert.equal(await r.send(), 503);
  assert.deepEqual(r.sent, []);
});

test("Claude: a saved policy applies from disk without a restart and survives turning rotation off and on", async (t) => {
  const r = await claudeRig(t);
  const [first, second] = r.tokens;
  r.used.set(first, 95);
  r.used.set(second, 10);
  await r.prime();
  const disk = await r.fromDisk();
  assert.equal(await r.send(), 200);
  assert.equal(await disk.put((p) => { p.accountPolicy = { reserve: { fiveHour: 20 } }; }), 200);
  assert.equal(await r.send(), 200);
  assert.deepEqual(r.sent, [first, second]);
  assert.equal(await disk.put((p) => { delete p.accountPool; }), 200);
  assert.deepEqual(disk.saved().accountPolicy, { reserve: { fiveHour: 20 } });
  assert.equal(await disk.put((p) => { p.accountPool = true; }), 200);
  assert.equal(await disk.put((p) => { p.auth = "api-key"; delete p.accountPool; }), 400);
  assert.equal(disk.saved().auth, "claude-code");
  assert.deepEqual(disk.errors, []);
});
