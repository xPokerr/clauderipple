// The cost detail of a request and of a period's bucket: API-equivalent parts with their shares, the
// net cache saving (negative when caching cost more), the Long price tier, what is said when a
// breakdown is missing or partial, and the account filter's identities. Evaluated from the source text.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

type Node = { attrs: { text?: string }; children: Node[] };
type Fns = {
  preciseUsdText: (usd: number) => string;
  requestCost: (record: Record<string, unknown>) => Node | null;
  bucketCost: (title: string, bucket: unknown) => Node | null;
  accountKeyOf: (record: Record<string, unknown>) => string;
  accountSampleText: (records: Record<string, unknown>[], key: string) => string;
};

const app = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../ui/app.js"), "utf8");
const code = app.slice(app.indexOf("function totalInputOf"), app.indexOf("function requestDetail"));
const fns = new Function("t", "el", "formatNumber", `${code}; return { preciseUsdText, requestCost, bucketCost, accountKeyOf, accountSampleText };`)(
  (key: string, vars: Record<string, unknown> = {}) => key + Object.entries(vars).map(([k, v]) => `|${k}=${v}`).join(""),
  (_: string, attrs = {}, children: unknown[] = []) => ({ attrs, children }),
  String,
) as Fns;

const text = (node: Node | null): string => node === null ? "" : [node.attrs.text ?? "", ...node.children.map(text)].join("\n");
const detail = { uncached: 0.01, cacheRead: 0.002, cacheWrite: 0.008, output: 0.02, noCache: 0.035, requests: 1, inputTokens: 10000 };

test("small amounts keep their precision and a negative one its sign", () => {
  assert.equal(fns.preciseUsdText(0.0042), "$0.0042");
  assert.equal(fns.preciseUsdText(12.3456), "$12.35");
  assert.equal(fns.preciseUsdText(0.00001), "<$0.0001");
  assert.equal(fns.preciseUsdText(-0.005), "−$0.005");
});

test("a request shows its parts, shares, net saving, blended price and price tier", () => {
  const shown = text(fns.requestCost({
    kind: "messages", ok: true, ms: 2000, usage: { input: 2000, cached: 6000, cacheWrite: 2000, output: 100 },
    costUsd: 0.04, costEstimated: true, costDetail: detail, pricingContext: { tier: "short", threshold: 272000, warning: true },
  }));
  for (const part of ["≈$0.01 · 25.0%", "≈$0.02 · 50.0%", "≈$0.04", "≈−$0.005", "≈$2.00", "logs.costDetail.near|threshold=272000", "logs.costDetail.basis"]) assert.ok(shown.includes(part), part);
});

test("missing prices and breakdowns are said, and a request with nothing to price shows nothing", () => {
  assert.ok(text(fns.requestCost({ usage: { input: 1, cached: 0, output: 1 } })).includes("logs.costDetail.unpriced"));
  assert.ok(text(fns.requestCost({ costUsd: 0.5 })).includes("logs.costDetail.noBreakdown"));
  assert.equal(fns.requestCost({ ok: false }), null);
});

test("a bucket says how many requests it covers and its Long share", () => {
  const shown = text(fns.bucketCost("Total", { count: 10, costDetail: { ...detail, requests: 4 }, longContext: { requests: 8, longRequests: 2, inputTokens: 1000, longInputTokens: 750 }, estimatedRequests: 0, unpricedRequests: 1 }));
  assert.ok(shown.includes("logs.costDetail.coverage|covered=4|count=10"));
  assert.ok(shown.includes("logs.costDetail.longShare|long=2|eligible=8|percent=25.0|tokenPercent=75.0|count=10"));
  assert.ok(shown.includes("logs.cost.unpriced|count=1"));
  assert.equal(fns.bucketCost("Old", { count: 3 }), null);
});

test("switched current and borrowed logins are separate accounts", () => {
  const row = { provider: "claude", account: "current" };
  assert.notEqual(fns.accountKeyOf({ ...row, accountLabel: "a@example.test" }), fns.accountKeyOf({ ...row, accountLabel: "b@example.test" }));
  assert.notEqual(fns.accountKeyOf({ provider: "chatgpt", account: "codex", accountLabel: "a" }), fns.accountKeyOf({ provider: "chatgpt", account: "codex", accountLabel: "b" }));
  assert.equal(fns.accountKeyOf({ provider: "api" }), "");
});

test("the account sample counts only its own loaded rows, and prices only token requests", () => {
  const mine = { provider: "chatgpt", account: "a", accountLabel: "a", kind: "messages" };
  const usage = { input: 1, cached: 2, cacheWrite: 3, output: 4 };
  const key = fns.accountKeyOf(mine);
  const sample = (rows: Record<string, unknown>[]) => fns.accountSampleText(rows, key);
  const head = "logs.accountSample|count=";
  assert.equal(sample([
    { ...mine, usage, costUsd: 0.01 }, { ...mine, usage, costUsd: 0.02, costEstimated: true }, { ...mine, usage },
    { ...mine, kind: "image", costUsd: 9 }, { ...mine, kind: "count_tokens", usage }, { ...mine, ok: true, agentCalls: { n: 1 } }, { ...mine, account: "b", usage, costUsd: 5 },
  ]), `${head}4|input=18|output=12|cost=≈$0.03|priced=2|tokened=3`);
  assert.equal(sample([{ ...mine, usage, costUsd: 0 }]), `${head}1|input=6|output=4|cost=$0.00|priced=1|tokened=1`);
  assert.equal(sample([{ ...mine, usage }]), `${head}1|input=6|output=4|cost=—|priced=0|tokened=1`);
});

test("a successful agent envelope is no request or coverage, but its residual tokens and cost add up", () => {
  const mine = { provider: "agy", account: "a", kind: "messages", ok: true };
  const usage = { input: 1, cached: 2, cacheWrite: 3, output: 4 };
  assert.equal(fns.accountSampleText([
    { ...mine, usage, costUsd: 0.01 },
    { ...mine, agentCalls: { n: 2 }, usage, costUsd: 0.02, costDetail: { estimatedCharges: 1 } },
    { ...mine, agentCalls: { n: 2 } },
    { ...mine, usage: { input: 0, cached: 0, output: 0 } },
  ], fns.accountKeyOf(mine)), "logs.accountSample|count=2|input=12|output=8|cost=≈$0.03|priced=1|tokened=1");
});

test("a renamed stored account stays one account", () => {
  const row = { provider: "claude", account: "stored" };
  assert.equal(fns.accountKeyOf({ ...row, accountLabel: "old" }), fns.accountKeyOf({ ...row, accountLabel: "new" }));
});

test("the router's exact saving and estimate count are preferred, float noise is no saving, and residual cost shows", () => {
  const bucket = (costDetail: object) => text(fns.bucketCost("Total", { count: 3, estimatedRequests: 2, costDetail }));
  const exact = bucket({ ...detail, cacheSavings: 0.5, estimatedCharges: 0 });
  assert.ok(exact.includes("\n$0.50") && !exact.includes("≈$"), exact);
  assert.ok(bucket({ ...detail, cacheSavings: -0.5, estimatedCharges: 1 }).includes("≈−$0.50"));
  const noise = text(fns.requestCost({ costUsd: 0.3, costDetail: { uncached: 0.1, cacheRead: 0.2, cacheWrite: 0, output: 0, noCache: 0.3 } }));
  assert.ok(noise.includes("\n$0.00"), noise);
  const residual = bucket({ ...detail, requests: 0 });
  assert.ok(residual.includes("$0.04") && !residual.includes("logs.costDetail.coverage"), residual);
});
