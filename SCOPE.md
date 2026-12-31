# v1.0 of this fork: account rules and three providers

ClaudeRipple 0.12.92 already pools several Claude, ChatGPT and Google accounts (sign-in, per-conversation
stickiness, failover on 429/401, pause, "use first", ChatGPT usage cap). This fork adds only what the
`dsh-multi-account` plugin has and ClaudeRipple lacks.

1. **Account policy** for Claude (`accountPool`) and ChatGPT providers: auto-switch on/off; which account comes
   next (`order`, `most-remaining`, `reset-soonest`); switch early when the remaining 5h or weekly quota is at
   or below a percentage, with separate higher limits for new chats. No policy = upstream behaviour, unchanged.
2. **Dashboard**: those settings in the Claude and ChatGPT provider pages, and Move up / Move down on accounts.
3. **Providers**: InferHub, Lutheos and Magpie (local gateway) as presets, with model discovery and each model's
   reasoning levels where the vendor lists them.
4. **Proof**: tests for every rule, no new failures against the upstream baseline, and the dashboard checked in a
   browser on an isolated home and port.

Kept from ClaudeRipple on purpose: a conversation stays on its account while that account is usable (prompt
cache), instead of the plugin's single active account for everything.

# Jev via Command Code v1.0
1. Select and persist Command Code in the Jev source selector, keeping existing defaults.
2. Use the connected subscription for effort judging and the existing Jev test without new login, keys or secret copies.
3. Test missing account and failure fallback, existing sources and UI. No live changes.

# Worker tool profiles

## Now
- On Clients, keep **Limit worker tools** and add a separate **Worker tool profile** setting for ChatGPT and Command Code DeepSeek workers. Persist it as `cli.workerToolProfile`.
- **Off** (default) accepts only `[[ripple-tools: local]]` opt-ins. **Automatic** adds that instruction to covered generated agent descriptions for tasks that only need local tools. **Always** defaults to light; `[[ripple-tools: full]]` requests the inherited catalog.
- Keep the full catalog on invalid worker headers, ambiguous tasks or markers, attachments, or non-automatic `tool_choice`. Keep local tools, client-deferred tools, late additions, and tools used in history. Tell workers that ToolSearch cannot recover hidden tools and to ask their coordinator for `full`.

## Progress
- Both provider paths use the shared filter. The revisioned config API, generated descriptions, and dashboard keep the two settings independent. Existing dev badge and title-prefix work is unchanged.
- Verified offline: 135 targeted/serial tests, the revisioned config regression, typecheck, mod check, and 337 mod tests. The real Client page was checked with fake data: mouse and keyboard selection, independent switch, persistence after reload, and narrow layout.
- Full suite with a fresh home: 5,680 passed, 18 skipped, 3 failed. The known `allowLongSilences` failure remains; the small/fast slot test passed. Two legacy Desktop direct-mode cases failed in the full run but passed in isolation on both the updated code and the prior `dev` tip. No provider calls, install changes, or restart.

## Later
- Verify cache hit rate and task quality on representative long sessions before wider rollout.
