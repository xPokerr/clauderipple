// The order of the stored accounts is the order they are tried: moving one changes the order and nothing else.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULTS } from "../src/config.ts";
import { Logger } from "../src/log.ts";
import { startAdmin } from "../src/admin.ts";
import { RequestLog } from "../src/requestlog.ts";
import { claudeAccountsPath, moveClaudeAccount, readClaudeOAuthAccounts, saveClaudeOAuthAccount, updateClaudeAccount } from "../src/providers/anthropic-accounts.ts";
import { chatgptAccountsPath, moveChatGptAccount, readChatGptAccounts, saveChatGptAccount, updateChatGptAccount } from "../src/providers/chatgpt/accounts.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cr-order-"));
process.env.CODEX_HOME = tmp(); // no Codex CLI login

const later = Date.now() + 3_600_000;
const claudeGrant = (n: string) => ({ accessToken: `test-access-${n}`, refreshToken: `test-refresh-${n}`, expiresAt: later, accountId: `uuid-${n}` });
const gptGrant = (n: string) => ({ accessToken: `test-access-${n}`, refreshToken: `test-refresh-${n}`, expiresAt: later, accountId: `acct-${n}` });

test("claude: move swaps neighbours, ends are no-ops, fields are untouched, a re-login keeps its place", () => {
  const home = tmp();
  const [a, b, c] = ["a", "b", "c"].map((n) => saveClaudeOAuthAccount(home, claudeGrant(n)).id) as [string, string, string];
  updateClaudeAccount(home, b, { paused: true });
  const before = readClaudeOAuthAccounts(home);
  const order = () => readClaudeOAuthAccounts(home).map((x) => x.id);

  assert.equal(moveClaudeAccount(home, c, "up"), true);
  assert.deepEqual(order(), [a, c, b]);
  assert.deepEqual(readClaudeOAuthAccounts(home)[2], before[1]);
  assert.equal(moveClaudeAccount(home, a, "up"), true);
  assert.equal(moveClaudeAccount(home, b, "down"), true);
  assert.deepEqual(order(), [a, c, b]);
  assert.equal(moveClaudeAccount(home, "nope", "up"), false);

  saveClaudeOAuthAccount(home, claudeGrant("c"));
  assert.deepEqual(order(), [a, c, b]);
  assert.ok(fs.existsSync(claudeAccountsPath(home)));
});

test("claude: a preferred neighbour is stepped over, since it is tried first wherever it stands", () => {
  const home = tmp();
  const [a, b, c] = ["a", "b", "c"].map((n) => saveClaudeOAuthAccount(home, claudeGrant(n)).id) as [string, string, string];
  updateClaudeAccount(home, b, { preferred: true });
  const order = () => readClaudeOAuthAccounts(home).map((x) => x.id);
  moveClaudeAccount(home, c, "up");
  assert.deepEqual(order(), [c, b, a]);
  assert.equal(readClaudeOAuthAccounts(home)[1]!.preferred, true);
});

test("chatgpt: move swaps neighbours, ends are no-ops, fields are untouched, a re-login keeps its place", () => {
  const home = tmp();
  const [a, b, c] = ["a", "b", "c"].map((n) => saveChatGptAccount(home, gptGrant(n)).id) as [string, string, string];
  updateChatGptAccount(home, a, { preferred: true, usageCap: 80 });
  const before = readChatGptAccounts(home);
  const order = () => readChatGptAccounts(home).map((x) => x.id);

  assert.equal(moveChatGptAccount(home, a, "down"), true);
  assert.deepEqual(order(), [b, a, c]);
  assert.deepEqual(readChatGptAccounts(home)[1], before[0]);
  assert.equal(moveChatGptAccount(home, b, "up"), true);
  assert.equal(moveChatGptAccount(home, c, "down"), true);
  assert.deepEqual(order(), [b, a, c]);
  assert.equal(moveChatGptAccount(home, "nope", "up"), false);

  saveChatGptAccount(home, gptGrant("a"));
  assert.deepEqual(order(), [b, a, c]);
  assert.ok(fs.existsSync(chatgptAccountsPath(home)));
});

test("admin PATCH move: 200, 400 for a bad value, 409 for the external logins, 404 unknown, no tokens", async () => {
  const home = tmp();
  const previous = { home: process.env.CLAUDERIPPLE_HOME, settings: process.env.CLAUDE_SETTINGS_PATH };
  process.env.CLAUDERIPPLE_HOME = home;
  process.env.CLAUDE_SETTINGS_PATH = path.join(home, "claude-settings.json");
  const cfg = { ...DEFAULTS, admin: { port: 0 } };
  const admin = await startAdmin({
    config: () => cfg,
    configFile: path.join(home, "config.json"),
    log: new Logger(null, 1_000_000, 1, false),
    stats: () => ({ inFlight: 0, messagesInFlight: 0, started: 0, completed: 0, failed: 0 }),
    health: () => 0,
    version: "0.0.0-test",
    requests: new RequestLog(path.join(home, "logs", "requests.jsonl")),
    claudeCodeCredentialReaders: { keychain: () => null, credentialsFile: () => null },
  });
  try {
    for (const [kind, save, read, external] of [
      ["claude-accounts", (n: string) => saveClaudeOAuthAccount(home, claudeGrant(n)).id, () => readClaudeOAuthAccounts(home), "current"],
      ["chatgpt-accounts", (n: string) => saveChatGptAccount(home, gptGrant(n)).id, () => readChatGptAccounts(home), "codex"],
    ] as const) {
      const [a, b] = [save("a"), save("b")];
      const patch = async (id: string, body: unknown) => {
        const res = await fetch(`http://127.0.0.1:${admin.port}/api/${kind}/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        assert.doesNotMatch(await res.text(), /test-(access|refresh)/);
        return res.status;
      };
      const before = read();
      assert.equal(await patch(b, { move: "up" }), 200, kind);
      assert.deepEqual(read(), [before[1], before[0]], `${kind}: only the order changes`);
      assert.equal(await patch(b, { move: "up" }), 200, "past the end");
      for (const bad of ["left", "", null, 1]) assert.equal(await patch(a, { move: bad }), 400, `${kind} ${bad}`);
      assert.equal(await patch(external, { move: "up" }), 409, kind);
      assert.equal(await patch("00000000-0000-4000-8000-000000000000", { move: "up" }), 404, kind);
      assert.deepEqual(read().map((x) => x.id), [b, a]);
    }
  } finally {
    admin.close();
    for (const [key, value] of [["CLAUDERIPPLE_HOME", previous.home], ["CLAUDE_SETTINGS_PATH", previous.settings]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
