// Persistent mode: the main loop may not end its turn until it says it is done.
import type { PersistentRun } from '../types'

export const DONE_TOOL = 'persistent_done'
export const DONE_CALL = 'mcp__ripple__persistent_done' as const
/** The ceilings of one request: without them a model that never says done spends the whole limit. */
export const MAX_ROUNDS = 25
export const MAX_MS = 2 * 60 * 60 * 1000

export const PROMPT = `# Persistent mode

The person turned on persistent mode: they want you to work harder and longer on their request, without being asked to continue.

- A first working result is a starting point. Before ending, ask what you would do if they replied "keep going", and do that: verify the outcome, look for weaknesses, finish follow-ups.
- Difficulty or partial progress is no reason to stop. Try another approach within the scope of the request.
- Stay within what they asked and what you are allowed to do. Persistent mode grants no new permission: ask before anything destructive, external or costly, as usual.
- To wait for something outside (a build, a review, a time), use a background task, Monitor or ScheduleWakeup and end the turn; you are woken. Never spin in a loop of sleeps.
- When nothing useful is left within scope, or you need the person to decide something, call ${DONE_CALL} with a one-line summary, then give your final answer. Until you call it you are sent back to work.`

export const fresh = (now: number): PersistentRun => ({ startedAt: now, rounds: 0, done: false })

/** What a Stop gets: the run to keep, and the text that sends the model back (absent: let it stop). */
export function onStop(run: PersistentRun, now: number, isWaiting: boolean, hasWorked: boolean): { run: PersistentRun, block?: string } {
  // Waiting on background work or a wake-up: it is woken by itself, holding the turn open would only spin.
  // A round that used no tool found nothing left to do: asking again only spends the limit.
  if (run.done) return { run: { ...run, lastStop: 'done', endedAt: run.endedAt ?? now } }
  if (isWaiting) return { run: { ...run, lastStop: 'waiting' } }
  const reason = run.rounds >= MAX_ROUNDS ? 'roundLimit' : now - run.startedAt >= MAX_MS ? 'timeLimit' : run.rounds > 0 && !hasWorked ? 'idle' : null
  if (reason) return { run: { ...run, lastStop: reason, endedAt: now } }
  const rounds = run.rounds + 1
  return { run: { ...run, rounds, lastStop: 'blocked' }, block: `Persistent mode (round ${rounds} of ${MAX_ROUNDS}): keep going. Take the most promising next step and verify it. If nothing useful is left, or only the person can decide, call ${DONE_CALL} and answer.` }
}
