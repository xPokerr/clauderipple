import { test } from "node:test";
import assert from "node:assert/strict";

import { needsQuota, quotaFrom, type Member, type Quota } from "../src/account-policy.ts";
import { DEFAULTS, validate, validAccountPolicy, type AccountPolicy, type Config } from "../src/config.ts";
import { CredentialPool, pinnedCredential, type Credential } from "../src/pool.ts";
import { loginAuthKey } from "../src/providers/anthropic-identity.ts";
import { ClaudeUsage } from "../src/providers/anthropic-usage.ts";

const account = (id: string, extra: Partial<Credential> = {}): Credential => ({ id, ownerId: id, headers: {}, ...extra });
const [a, b, c] = [account("aaaaaaaa-1"), account("bbbbbbbb-2"), account("cccccccc-3")];
const all = [a, b, c];
const left = (fiveHour: number, weekly = 100, weeklyReset?: number): Quota =>
  ({ fiveHour: { remaining: fiveHour }, weekly: { remaining: weekly, ...(weeklyReset ? { resetAt: weeklyReset } : {}) } });

/** A pool with one provider's policy; `quota`, `policy` and `roster` may be changed mid-test. */
function rig(policy: AccountPolicy, quota: Record<string, Quota> = {}) {
  const state = { policy, quota, roster: null as Member[] | null, log: [] as string[] };
  const pool = new CredentialPool();
  pool.usePolicy((provider) => provider === "p" ? {
    policy: state.policy,
    quota: (owner) => state.quota[owner],
    roster: () => state.roster ?? all.map((x) => ({ ownerId: x.ownerId! })),
    log: (line) => state.log.push(line),
  } : undefined);
  const pick = (conversation?: string, list: Credential[] = all) => pool.pick("p", list, conversation)?.ownerId?.[0] ?? null;
  return { pool, state, pick };
}

test("windows are read by their length, and a passed reset is a full window", () => {
  const now = 1_000_000_000_000;
  const snapshot = { rate_limits: {
    primary: { used_percent: 90, window_minutes: 10_080, reset_at: now / 1000 + 60 },
    secondary: { used_percent: 30, window_minutes: 300, reset_after_seconds: 10 },
  } };
  assert.deepEqual(quotaFrom(snapshot, now, now), { weekly: { remaining: 10, resetAt: now + 60_000 }, fiveHour: { remaining: 70, resetAt: now + 10_000 } });
  assert.deepEqual(quotaFrom(snapshot, now, now + 30_000)?.fiveHour, { remaining: 100 });
  assert.deepEqual(quotaFrom({ rate_limits: { primary: { used_percent: 40, window_minutes: 10_080 }, secondary: null } }, now, now), { weekly: { remaining: 60 } });
  assert.equal(quotaFrom(null, now, now), undefined);
});

test("a low held account moves only when a usable, not-low one exists, and says so once", () => {
  const r = rig({ reserve: { fiveHour: 20 } }, { [a.ownerId!]: left(80), [b.ownerId!]: left(10) });
  assert.equal(r.pick("x"), "a");
  r.state.quota[a.ownerId!] = left(20);
  r.state.quota[c.ownerId!] = left(5);
  r.state.quota[b.ownerId!] = left(5);
  assert.equal(r.pick("x"), "a", "everyone else is low too");
  r.state.quota[c.ownerId!] = left(50);
  assert.equal(r.pick("x"), "c");
  assert.equal(r.pick("x"), "c");
  assert.deepEqual(r.state.log, ["conversation moved off account aaaaaaaa: 5-hour window has 20% left (reserve 20%)"]);
});

test("the weekly reserve counts too, and unknown usage is never low", () => {
  const r = rig({ reserve: { weekly: 30 } }, { [a.ownerId!]: left(100, 30) });
  assert.equal(r.pick("x"), "b");
});

test("a healthy held conversation never moves because the ranking changed", () => {
  const r = rig({ priority: "most-remaining" }, { [a.ownerId!]: left(90), [b.ownerId!]: left(50) });
  assert.equal(r.pick("x"), "a");
  r.state.quota[a.ownerId!] = left(1);
  assert.equal(r.pick("x"), "a");
});

test("new chats take the higher new-chat limit, then the normal one, then anyone", () => {
  const r = rig({ reserve: { fiveHour: 10, newChatFiveHour: 50 } }, { [a.ownerId!]: left(40), [b.ownerId!]: left(60), [c.ownerId!]: left(5) });
  assert.equal(r.pick("new"), "b");
  assert.equal(r.pick(), "b");
  r.state.quota[b.ownerId!] = left(45);
  assert.equal(r.pick("other"), "a", "all low for a new chat: not low by the normal limit");
  assert.equal(r.pick("new"), "b", "a held conversation is judged by the normal limit only");
  r.state.quota = { [a.ownerId!]: left(3), [b.ownerId!]: left(2), [c.ownerId!]: left(1) };
  assert.equal(r.pick("last"), "a", "quota rules never leave a turn without an account");
});

test("the preferred account comes first unless it is low", () => {
  const r = rig({ reserve: { fiveHour: 10 } }, { [b.ownerId!]: left(50) });
  const list = [a, { ...b, preferred: true }, c];
  assert.equal(r.pick("x", list), "b");
  r.state.quota[b.ownerId!] = left(5);
  assert.equal(r.pick("y", list), "a");
});

test("most-remaining and reset-soonest rank known accounts ahead of unknown ones", () => {
  const most = rig({ priority: "most-remaining" }, { [b.ownerId!]: left(90, 20), [c.ownerId!]: left(40, 80) });
  assert.equal(most.pick(), "c", "the tighter window decides");
  const soon = rig({ priority: "reset-soonest" }, { [b.ownerId!]: left(90, 90, 2e12), [c.ownerId!]: left(10, 10, 1.9e12) });
  assert.equal(soon.pick(), "c");
  soon.state.quota[c.ownerId!] = left(10, 10, 2e12);
  assert.equal(soon.pick(), "b", "ties go to the most remaining");
  assert.equal(rig({ priority: "reset-soonest" }, { [b.ownerId!]: left(50) }).pick(), "b", "no weekly reset still beats unknown");
});

test("autoSwitch off serves one account of the full list, whatever a retry's list holds", () => {
  const r = rig({ autoSwitch: false, priority: "most-remaining", reserve: { fiveHour: 90 } }, { [a.ownerId!]: left(1) });
  assert.equal(r.pick("x"), "a", "reserve and priority are ignored");
  assert.equal(r.pick("x", [b, c]), null, "the tried account removed does not promote the second");
  r.pool.penalise("p", a.id, 429, 60_000);
  assert.equal(r.pick("x"), null);
  assert.equal(r.pool.hasUsable("p", all), false);
  assert.equal(r.pool.report("p", all).some((row) => row.inUse), false);
  assert.deepEqual(r.pool.eligible("p", all), [a]);
  assert.equal(pinnedCredential("p", all, b.ownerId!, r.pool)?.ownerId, b.ownerId, "an explicit pin still wins");
  r.state.roster = [{ ownerId: a.ownerId! }, { ownerId: b.ownerId!, preferred: true }];
  assert.equal(r.pick("x"), "b", "the owner preferring another moves it");
  r.state.roster = [{ ownerId: a.ownerId!, paused: true }, { ownerId: b.ownerId! }];
  assert.equal(r.pick("y"), "b");
});

test("report reflects the policy and claims nothing; no policy is unchanged", () => {
  const r = rig({ priority: "most-remaining" }, { [b.ownerId!]: left(90) });
  assert.equal(r.pool.report("p", all).find((row) => row.inUse)?.id, b.id);
  r.state.quota = { [c.ownerId!]: left(95) };
  assert.equal(r.pick("x"), "c");
  const plain = new CredentialPool();
  plain.usePolicy(() => undefined);
  assert.equal(plain.pick("q", all, "x")?.id, a.id);
  assert.equal(plain.pick("q", [a, { ...b, preferred: true }], "y")?.id, b.id);
});

test("only a policy that reads usage asks for readings", () => {
  assert.equal(needsQuota({}), false);
  assert.equal(needsQuota({ reserve: { weekly: 0 } }), false);
  assert.equal(needsQuota({ autoSwitch: false, priority: "most-remaining" }), false);
  assert.equal(needsQuota({ reserve: { newChatWeekly: 5 } }), true);
  assert.equal(needsQuota({ priority: "reset-soonest" }), true);
});

test("a current-login reading taken on another login is not applied", async () => {
  const usage = new ClaudeUsage(
    { credentials: async () => [{ id: "current:1", ownerId: "current", headers: { authorization: "Bearer one" } }] },
    { upstream: () => "x", fetch: async () => Response.json({ five_hour: { utilization: 99 } }), loginOf: (key) => key },
  );
  await usage.snapshot();
  assert.ok(usage.reading({ id: "current:1", ownerId: "current", headers: { authorization: "Bearer one" } }));
  assert.ok(loginAuthKey({ authorization: "Bearer two" }));
  assert.equal(usage.reading({ id: "current:2", ownerId: "current", headers: { authorization: "Bearer two" } }), undefined);
});

test("accountPolicy is validated", () => {
  const errors = (provider: unknown) => validate({ ...DEFAULTS, routes: {}, direct: [], providers: { p: provider } } as unknown as Config).filter((e) => e.includes("accountPolicy"));
  const claude = { type: "anthropic", auth: "claude-code", accountPool: true };
  const good = { autoSwitch: false, priority: "reset-soonest", reserve: { fiveHour: 0, weekly: 90, newChatFiveHour: 5, newChatWeekly: 5 } };
  assert.equal(validAccountPolicy(good), true);
  assert.deepEqual(errors({ ...claude, accountPolicy: good }), []);
  assert.deepEqual(errors({ type: "chatgpt", accountPolicy: {} }), []);
  for (const bad of [null, [], "x", { extra: 1 }, { autoSwitch: "no" }, { priority: "random" }, { reserve: [] }, { reserve: { daily: 1 } },
    { reserve: { weekly: 91 } }, { reserve: { weekly: -1 } }, { reserve: { weekly: 1.5 } }, { reserve: { weekly: "5" } }]) {
    assert.equal(errors({ ...claude, accountPolicy: bad }).length, 1, JSON.stringify(bad));
  }
  // Rotation off keeps the settings, inactive.
  assert.deepEqual(errors({ type: "anthropic", auth: "claude-code", accountPolicy: good }), []);
  assert.equal(errors({ type: "anthropic", auth: "api-key", accountPolicy: {} }).length, 1);
  assert.equal(errors({ type: "openai-compatible", url: "https://x.test", accountPolicy: {} }).length, 1);
});
