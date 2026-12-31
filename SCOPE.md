# Jev via Command Code v1.0
1. Select and persist Command Code in the Jev source selector, keeping existing defaults.
2. Use the connected subscription for effort judging and the existing Jev test without new login, keys or secret copies.
3. Test missing account and failure fallback, existing sources and UI. No live changes.

# GPT worker tool profiles

## Now
- For a ChatGPT-backed delegation that needs only local tools, put `[[ripple-tools: local]]` on its first nonblank line, or after the routing marker and its optional `Model reason:` line. For Workflow, put it in the computed task, not the relayed user request. Do not opt in for browser, simulator, artifact or other MCP work.
- An ambiguous or missing worker identifier, a literal preamble, an attachment, or a second profile marker anywhere in the task (even quoted) leaves the normal inherited catalog in place. So does non-automatic `tool_choice`, including `none`: disabling new calls must not change the default catalog or schema context for historical calls.
- The profile only hides eager MCP schemas on the Codex wire. It keeps local tools, client-deferred declarations, late tool additions and tools already called in history. Permissions and `cli.limitWorkerTools` are unchanged; the profile cannot restore tools excluded by that earlier CLI setting. ToolSearch is not a recovery path for eagerly declared tools hidden by the router.
- To undo the profile, omit the marker on the next delegation, or continue the same worker with `[[ripple-tools: full]]` on its own first line. No configuration change is needed.

## Progress
- The translator regression failed before implementation. The loopback proxy now sends 2 rather than 22 schemas for the synthetic opt-in worker, then appends a late connector schema, restores its original name in streamed `tool_use`, and replays its result. The cache key is unchanged, and opt-out restores the full catalog.
- When the profile hides no schemas (including an already-deferred catalog), the outgoing payload is unchanged relative to a control with the same prompt and marker, excluding the existing per-request turn ID. This regression failed before the no-op guard.
- 231 targeted offline tests, including routing and the real loopback ingress, and the root TypeScript check passed. Regressions cover separate and merged Workflow tasks, relayed user text, quoted markers, attachments, and invalid worker headers. These checks used a simulated backend.
- Sol medium live, 12/12 synthetic requests. Five matched tasks passed in both profiles: full 6,574 input (3,072 cached) + 148 output vs local 3,064 input (0 cached) + 143 output. Total −52.3%; uncached input −12.5%. Separate control: full called the MCP, local requested escalation. No installed code changed.

- Dev badge: the band shows `dev` bottom right only when the router starts from a source checkout with `CLAUDERIPPLE_DEV_BUILD=1`. 79 mod and 9 router tests plus an isolated render passed; the owner approved the look. Not tried on the live install.
- Also on this branch: a shorter worker title-prefix instruction in `agents.ts` (about 16 input tokens per request) and its offline A/B benchmark, `scripts/ripple-ab-offline.mts`.
- State: everything is uncommitted on `dev` (from `origin/main` 58ada2d). Nothing installed or pushed. The full suite was not rerun after the badge and tool-profile changes were combined.
- Live caveats: the tasks were single synthetic tool calls. The final run read quota through the router's normal account endpoint, which can refresh logins in the background; whether it did was not checked. Its report is in a temporary scratchpad and may be cleared.

## Later
- Commit `dev` when the owner asks; rerun the full suite first.
- Verify cache hit rate and end-to-end task quality on representative long sessions before wider rollout. Consider automatic discovery only if the real client and Codex backend can verify recovery of previously eager tools without changing permissions.
