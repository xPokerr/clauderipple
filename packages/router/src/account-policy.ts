// The owner's per-provider rules for which subscription account answers (docs/ARCHITECTURE.md,
// "Account policy"). Pure: CredentialPool applies it, the proxy feeds it. Quota rules only rank and
// move; nothing here may leave a turn without an account that would have answered without them.

import type { AccountPolicy } from "./config.ts";

export type WindowQuota = { remaining: number; resetAt?: number };
/** What is left of an account's two plan windows; a window nobody reported is absent. */
export type Quota = { fiveHour?: WindowQuota; weekly?: WindowQuota };

/** An account as `autoSwitch: false` sees it: signed in, whether or not it can answer right now. */
export type Member = { ownerId: string; preferred?: boolean | undefined; paused?: boolean | undefined };

/** What CredentialPool asks about a provider that has a policy. */
export type ProviderPolicy = {
  policy: AccountPolicy;
  quota(ownerId: string, credential: { headers: Record<string, string> }): Quota | undefined;
  /** Every signed-in account in configured order, never narrowed by what a turn already tried. */
  roster(): readonly Member[];
  log(line: string): void;
};

type Limits = { fiveHour: number; weekly: number };

/**
 * A quota snapshot (`rate_limits.primary/secondary`) by window length, not by slot: some plans
 * report only a weekly window, in `primary`. A window whose reset has passed is fully available.
 */
export function quotaFrom(snapshot: Record<string, unknown> | null | undefined, readAt: number, now: number): Quota | undefined {
  type Window = { used_percent?: unknown; window_minutes?: unknown; reset_after_seconds?: unknown; reset_at?: unknown } | null | undefined;
  const limits = snapshot?.rate_limits as { primary?: Window; secondary?: Window } | undefined;
  const out: Quota = {};
  for (const w of [limits?.primary, limits?.secondary]) {
    if (!w || typeof w.used_percent !== "number" || typeof w.window_minutes !== "number") continue;
    const key = w.window_minutes === 300 ? "fiveHour" : w.window_minutes >= 7 * 24 * 60 ? "weekly" : undefined;
    if (!key) continue;
    const resetAt = typeof w.reset_after_seconds === "number" ? readAt + w.reset_after_seconds * 1000
      : typeof w.reset_at === "number" ? (w.reset_at > 1e12 ? w.reset_at : w.reset_at * 1000) : undefined;
    const passed = resetAt !== undefined && resetAt <= now;
    const read: WindowQuota = passed ? { remaining: 100 } : { remaining: 100 - w.used_percent, ...(resetAt !== undefined ? { resetAt } : {}) };
    // Two windows of one kind (a week and a month): the tighter one counts.
    if (!out[key] || read.remaining < out[key].remaining) out[key] = read;
  }
  return out.fiveHour || out.weekly ? out : undefined;
}

/** The reserve a held conversation is judged by, or the higher of it and the new-chat one. */
function limitsOf(policy: AccountPolicy, newChat: boolean): Limits {
  const r = policy.reserve ?? {};
  return {
    fiveHour: Math.max(r.fiveHour ?? 0, newChat ? r.newChatFiveHour ?? 0 : 0),
    weekly: Math.max(r.weekly ?? 0, newChat ? r.newChatWeekly ?? 0 : 0),
  };
}

/** The window that makes an account low, for the log; undefined when it is not (or unknown). */
export function lowWindow(policy: AccountPolicy, quota: Quota | undefined, newChat = false): { window: string; remaining: number; limit: number } | undefined {
  const limits = limitsOf(policy, newChat);
  for (const [key, window] of [["fiveHour", "5-hour"], ["weekly", "weekly"]] as const) {
    const remaining = quota?.[key]?.remaining;
    if (remaining !== undefined && limits[key] > 0 && remaining <= limits[key]) return { window, remaining, limit: limits[key] };
  }
  return undefined;
}

/** `[first, second]`, lower first; accounts with unknown usage sort after every known one. */
function rankOf(priority: AccountPolicy["priority"], quota: Quota | undefined): [number, number] {
  if (priority !== "most-remaining" && priority !== "reset-soonest") return [0, 0];
  const left = quota ? -Math.min(quota.fiveHour?.remaining ?? Infinity, quota.weekly?.remaining ?? Infinity) : 1;
  return priority === "most-remaining" ? [left, 0] : [quota?.weekly?.resetAt ?? Number.MAX_VALUE, left];
}

type Choosable = { headers: Record<string, string>; id: string; ownerId?: string; preferred?: boolean };

/**
 * The account to move to, or to start on, among usable ones: not low by the limit that applies
 * (for a new chat, else by the normal one, else anyone), the preferred one first, then by priority.
 */
export function chooseAccount<T extends Choosable>(rules: ProviderPolicy, usable: readonly T[], newChat: boolean): T | undefined {
  const quotas = new Map(usable.map((c) => [c, rules.quota(c.ownerId ?? c.id, c)]));
  const ranked = (list: readonly T[]): T[] => [...list].sort((a, b) => {
    const x = rankOf(rules.policy.priority, quotas.get(a));
    const y = rankOf(rules.policy.priority, quotas.get(b));
    return x[0] !== y[0] ? x[0] - y[0] : x[1] - y[1];
  });
  for (const strict of newChat ? [true, false] : [false]) {
    const ok = usable.filter((c) => !lowWindow(rules.policy, quotas.get(c), strict));
    if (ok.length) return ok.find((c) => c.preferred) ?? ranked(ok)[0];
  }
  return ranked(usable)[0];
}

/** The one account that serves under `autoSwitch: false`. */
export function primaryOf(roster: readonly Member[]): string | null {
  return (roster.find((m) => m.preferred && !m.paused) ?? roster.find((m) => !m.paused))?.ownerId ?? null;
}

/** Whether the policy reads usage at all, and so is worth refreshing readings for. */
export function needsQuota(policy: AccountPolicy): boolean {
  if (policy.autoSwitch === false) return false;
  return (policy.priority ?? "order") !== "order" || Object.values(policy.reserve ?? {}).some((value) => value > 0);
}
