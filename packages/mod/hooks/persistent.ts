// Persistent mode: the main loop may not end its turn until it says it is done.
import type { PersistentRun } from '../types'

export const DONE_TOOL = 'persistent_done'
export const DONE_CALL = 'mcp__ripple__persistent_done' as const
/** The ceilings of one request: without them a model that never says done spends the whole limit. */
export const MAX_ROUNDS = 25
export const MAX_MS = 2 * 60 * 60 * 1000

const autonomy = `Run already permitted local tests, builds and checks without asking. Fix in-scope failures and verify again. Use safe reversible defaults. A safe read-only check needed to answer the request is work to do, not a next step to offer. If the person only asked for advice, answer without starting separate work. Finish independent work before asking for a decision only the person can make. Never bypass approvals or expand scope.`
export const finish = `Before the desktop wrap-up or any final answer, call ${DONE_CALL} with a summary and reason: complete (report verification if applicable; no question or buttons), blocked (name the decision or permission only the person can provide), or waiting (set waitId to the pending task or cron ID; for ScheduleWakeup without an ID, use its exact wake-up prompt as waitId). Then give one final answer.`

export const PROMPT = `# Persistent mode

Work through the request to completion without asking whether to continue. ${autonomy}
- Before stopping, check the result against the request. If progress stalls, try another approach. Do not offer routine next steps as questions or buttons; do them.
- Respect the person's instructions. Ask before unauthorized destructive, external or costly actions. Persistent mode grants no new permission.
- ${finish} For waiting, first arrange a background task, Monitor or scheduled wake-up. End with plain text without desktop wrap-up or polling. Unrelated running tasks do not count.`

export const fresh = (now: number): PersistentRun => ({ startedAt: now, rounds: 0, done: false })

/** What a Stop gets: the run to keep, and the text that sends the model back (absent: let it stop). */
export function onStop(run: PersistentRun, now: number, isWaiting: boolean, hasWorked: boolean): { run: PersistentRun, block?: string } {
  if (run.done) return { run: { ...run, lastStop: 'done', endedAt: run.endedAt ?? now } }
  // Consume the wait once: a server left running must not stop the next turn.
  if (run.waitId && isWaiting) return { run: { ...run, waitId: undefined, idleRetry: false, lastStop: 'waiting' } }
  const idle = run.rounds > 0 && !hasWorked
  const reason = run.rounds >= MAX_ROUNDS ? 'roundLimit' : now - run.startedAt >= MAX_MS ? 'timeLimit' : idle && run.idleRetry ? 'idle' : null
  if (reason) return { run: { ...run, lastStop: reason, endedAt: now } }
  const rounds = run.rounds + 1
  return { run: { ...run, rounds, waitId: undefined, idleRetry: idle, lastStop: 'blocked' }, block: `Persistent mode (round ${rounds} of ${MAX_ROUNDS}): keep going. ${autonomy} ${finish}` }
}
