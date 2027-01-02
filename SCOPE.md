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

# Request cost telemetry

## Now
- Track API-equivalent input, cache reads and writes, and output for each observed request. Price each request before summing; use reported write durations and mark a fallback as estimated.
- Show per-request detail and price-tier warnings in Logs; the period breakdown stays in the admin API for diagnosis, not on screen. Keep provider quota and actual subscription charges separate from API equivalents.
- Keep existing request and hourly JSONL readable without fabricating breakdowns for already-aggregated history. Ship shared code for main and dev; do not change the live install.

## Progress
- Verified public rates, cache duration splits, exact tier boundaries, and JSONL restart behavior. Independent review caught coverage and account-identity issues; regression tests cover both fixes. The Logs dashboard was tested in a browser using fake data; account totals cover only loaded recent rows, not provider history.

## Later
- Do not extrapolate weekly or monthly dollars from quota percentages or infer a promo multiplier: without a reliable provider definition of the quota unit, the projection would mix unlike units.

# Jev via Command Code v1.0
1. Select and persist Command Code in the Jev source selector, keeping existing defaults.
2. Use the connected subscription for effort judging and the existing Jev test without new login, keys or secret copies.
3. Test missing account and failure fallback, existing sources and UI. No live changes.

# Desktop dev badge

## Now
- Show `dev` at the bottom right of the desktop band only for source checkouts started with `CLAUDERIPPLE_DEV_BUILD=1`.

## Progress
- Verified the badge offline: typecheck, source-build detection, the admin response, and desktop rendering passed.
- Tried and dropped the light worker tool profile: real sessions already defer MCP tools (last commit with the profile: `9f377af8`).
