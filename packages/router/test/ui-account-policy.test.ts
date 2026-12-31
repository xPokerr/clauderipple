// The account policy controls and the Move up / Move down buttons, evaluated from app.js against a small DOM stand-in.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const source = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../../ui/app.js"), "utf8").replaceAll("\r\n", "\n");
function block(from: string, to: string): string {
  const at = source.indexOf(from), until = source.indexOf(to, at);
  assert.ok(at > 0 && until > at, `app.js no longer contains ${from}`);
  return source.slice(at, until);
}

class Node {
  attrs: Record<string, unknown>;
  children: Node[];
  listeners: Record<string, () => unknown> = {};
  value = "";
  checked = false;
  disabled = false;
  textContent = "";
  focused = false;
  constructor(attrs: Record<string, unknown>, children: (Node | null)[]) {
    this.attrs = attrs;
    this.children = children.filter((child): child is Node => Boolean(child));
    this.checked = Boolean(attrs.checked);
    this.textContent = String(attrs.text ?? "");
  }
  addEventListener(type: string, listener: () => unknown) { this.listeners[type] = listener; }
  setAttribute(name: string, value: unknown) { this.attrs[name] = value; }
  focus() { this.focused = true; }
}
const el = (_tag: string, attrs: Record<string, unknown> = {}, children: (Node | null)[] = []) => new Node(attrs, children);
const all = (node: Node): Node[] => [node, ...node.children.flatMap(all)];
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
const code = block("const RESERVE_FIELDS", "/** The router names the current login");

type Policy = Record<string, unknown>;
function rig(initial?: Policy) {
  const state = { config: { providers: { p: { type: "chatgpt", url: "u", ...(initial ? { accountPolicy: initial } : {}) } } as Record<string, Record<string, unknown>> }, fail: false, errors: 0 };
  const build = new Function("el", "t", "cell", "section", "selectOption", "toast", "latestConfig", "configRequest", "configSaved", "clone", `
    let currentConfig = null, slotsLoaded, clientsLoaded;
    const latest = latestConfig;
    { latestConfig = async () => (currentConfig = await latest()); }
    ${code}
    currentConfig = null;
    return { cleanAccountPolicy, accountPolicySection };
  `) as (...deps: unknown[]) => { cleanAccountPolicy: (p: Policy) => Policy | null; accountPolicySection: (name: string, provider: unknown) => Node };
  const made = build(
    el,
    (key: string) => key,
    (label: Node, value: Node | Node[], sub?: Node[]) => el("div", {}, [label, ...[value].flat(), ...(sub ?? [])]),
    (_title: string, rows: Node[]) => el("section", {}, rows),
    (value: string) => el("option", { value }),
    () => { state.errors++; },
    async () => structuredClone(state.config),
    async (next: typeof state.config) => { if (state.fail) throw new Error("no"); state.config = structuredClone(next); return {}; },
    () => {},
    structuredClone,
  );
  const root = made.accountPolicySection("p", state.config.providers.p);
  const byId = (id: string) => all(root).find((node) => node.attrs.id === id)!;
  const change = async (id: string, value: string | boolean) => {
    const node = byId(id);
    if (typeof value === "boolean") node.checked = value; else node.value = value;
    node.listeners.change!();
    await settle();
  };
  return { ...made, state, root, byId, change, saved: () => state.config.providers.p! };
}

test("only non-default values are written", () => {
  const { cleanAccountPolicy } = rig();
  assert.equal(cleanAccountPolicy({ autoSwitch: true, priority: "order", reserve: { fiveHour: 0, weekly: 0 } }), null);
  assert.deepEqual(cleanAccountPolicy({ autoSwitch: false, priority: "most-remaining", reserve: { weekly: 10, newChatFiveHour: 0 } }), { autoSwitch: false, priority: "most-remaining", reserve: { weekly: 10 } });
});

test("saving keeps the other provider fields, and going back to defaults removes accountPolicy", async () => {
  const r = rig();
  await r.change("policy-fiveHour", "15");
  await r.change("policy-priority", "reset-soonest");
  assert.deepEqual(r.saved(), { type: "chatgpt", url: "u", accountPolicy: { priority: "reset-soonest", reserve: { fiveHour: 15 } } });
  await r.change("policy-fiveHour", "0");
  await r.change("policy-priority", "order");
  assert.deepEqual(r.saved(), { type: "chatgpt", url: "u" });
});

test("a value outside 0-90 or not whole is refused in place", async () => {
  const r = rig();
  for (const bad of ["91", "-1", "7.5", ""]) {
    await r.change("policy-weekly", bad);
    assert.equal(r.byId("policy-weekly-error").textContent, "providers.policyInvalid", bad);
    assert.equal(r.byId("policy-weekly").attrs["aria-invalid"], "true");
  }
  assert.equal("accountPolicy" in r.saved(), false);
  await r.change("policy-weekly", "90");
  assert.equal(r.byId("policy-weekly-error").textContent, "");
});

test("auto-switch off disables priority and limits; a failed save restores the control", async () => {
  const r = rig({ reserve: { fiveHour: 20 } });
  await r.change("policy-auto", false);
  assert.equal(r.byId("policy-priority").disabled, true);
  assert.equal(r.byId("policy-fiveHour").disabled, true);
  assert.deepEqual(r.saved().accountPolicy, { autoSwitch: false, reserve: { fiveHour: 20 } });
  r.state.fail = true;
  await r.change("policy-auto", true);
  assert.equal(r.byId("policy-auto").checked, false);
  assert.equal(r.byId("policy-priority").disabled, true);
  await r.change("policy-fiveHour", "33");
  assert.equal(r.byId("policy-fiveHour").value, "20");
  assert.equal(r.state.errors, 2);
});

test("move buttons: disabled at the ends, send the direction, and focus returns to a usable button", async () => {
  const requests: string[] = [];
  const page = new Map<string, Node>();
  const make = new Function("el", "t", "api", "toast", "document", `${block("function accountMoveButtons(", "let googleLoginBusy")}; return accountMoveButtons;`) as (...deps: unknown[]) => (url: string, account: { id: string }, label: string, atTop: boolean, atBottom: boolean, refresh: () => Promise<void>) => Node[];
  const buttons = make(el, (key: string) => key, async (url: string, options: { body: string }) => { requests.push(`${url} ${options.body}`); }, () => {}, { getElementById: (id: string) => page.get(id) ?? null });
  // After the move the account is first: the redrawn "up" is disabled.
  const redraw = async () => { for (const b of buttons("/x", { id: "a" }, "A", true, false, async () => {})) page.set(String(b.attrs.id), b); };
  const [up, down] = buttons("/x", { id: "a" }, "A", false, true, redraw);
  assert.equal(down!.disabled, true);
  assert.equal(up!.attrs["aria-label"], "providers.moveUp: A");
  await up!.listeners.click!();
  assert.deepEqual(requests, ['/x {"move":"up"}']);
  assert.equal(page.get("account-move-down-a")!.focused, true);
});
