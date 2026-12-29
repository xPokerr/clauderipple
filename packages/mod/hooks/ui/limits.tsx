// The limits pane, opened from the band's limits row: every plan window the router answered —
// Claude's 5-hour, weekly and per-model weeklies, then each other provider account's — with the
// share used in it and exactly when it resets. The band's row gauges the shares alone; its room went
// to them, so the reset reads here (2026-10-25). The first pane was a bare table of figures and
// "4시간 뒤" or "수 15:35", and the owner asked for the mod's own look and the exact moment
// (2026-10-29): the reset as a local date and time to the minute and the time left, both.
//
// The pane lists every account, including Claude's stored accounts. The band's row defaults to
// provider totals, with an account-in-use mode and dashboard overrides (view.ts bandLimitGroups).
//
// The desktop draws one capsule, as the Context pane does: the title, one line naming the windows
// at 80% or more, then a tile per provider with a line per window: its name, a bar of the share in
// limitTone's colour, the figure, and under them when it resets and the time left. A provider with
// several accounts keeps one tile (2026-12-27): its windows are the total (view.ts
// totalLimitGroup), under them one short line per account ("GPT 1", "사용 중" as a small badge on
// the one the router serves new turns with, the account's label, then each window's share and time
// left), and the head carries the switch for what the band shows, total or account in use. A window
// whose reset has passed says so. Save mode, while on, says until when in Claude's tile. The
// terminal draws the same in lines of text, the badge as "(사용 중)" and the label after a "·".
//
// A window the router expects to run out before its reset (`exhaustsAt`, 2026-11-09) is at least
// amber, red within the hour, and says under its reset how long until it runs out at its pace.
// Any other window with a projection (`projectedPercent`, 2026-11-10) adds a label after its time
// left ("2일 9시간 남음 · 예상 사용률 84%"): comfortable in the muted tone, tight (95 to 100%) in amber.
// No time left (the reset passed, or none is given), no label.
// After the windows a cost tile says what the requests cost at public API prices (see costDrawn).
//
// The pane redraws when the limits are read again (once a minute at most) and as the minute
// changes, so the water holds still: no ripples to start over.

import { t } from '../i18n'
import type { Lang } from '../i18n'
import type { RenderNode } from 'claude-code'

import type { CostSummary, LimitItem } from '../../types'
import { CELL_PX, GLYPH, INK, ROW_PX, TONE, barArt, esc, labelPx, r, svg } from './art'
import type { Tone } from './art'
import { capsule, closeButton, pic, raises, segmented } from './kit'
import { DISPLAY, displayText } from './display'
import { lookOf } from './look'
import type { Look } from './look'
import { canDraw, segmented as textSegmented, textButton } from './parts'
import type { Els } from './parts'
import { chOf, displayWidth, limitTone, providerColor, svgDoc, textTone } from './theme'
import { costFigure, exhaustSentence, paceLabel, paceLevel, providerDisplayName, limitGroupAccount, limitGroupName, limitGroups, limitItemName, limitItemTone, limitWindowKey, resetMoment, timeLeft, totalLimitGroup } from './view'
import type { BandAccounts, Frame, LimitGroup, LimitsActions, LimitsView } from './view'

// ---- What each window says -----------------------------------------------------------------------

/** When a window resets: still ahead, already passed (the share may predate it), or not given. */
type Reset = { kind: 'ahead'; at: number } | { kind: 'passed'; at: number } | { kind: 'none' }

function resetOf(item: LimitItem, now: number): Reset {
  const at = item.resetsAt ? Date.parse(item.resetsAt) : NaN
  if (!Number.isFinite(at)) return { kind: 'none' }
  return at > now ? { kind: 'ahead', at } : { kind: 'passed', at }
}

type Tonal = ReturnType<typeof limitTone>

/** A provider's tile: its accounts, and the group whose windows head it (their total when it has several). */
type Tile = { name: string; accounts: LimitGroup[]; head: LimitGroup }

function tilesOf(groups: readonly LimitGroup[], now: number): Tile[] {
  const by = new Map<string, LimitGroup[]>()
  for (const group of groups) by.set(group.provider, [...(by.get(group.provider) ?? []), group])
  return [...by.values()].map(accounts => ({ name: limitGroupName(accounts[0]!, false), accounts, head: accounts.length > 1 ? totalLimitGroup(accounts, now) : accounts[0]! }))
}

/** A total under 80% can hide an account at its cap; name that account instead. */
function nearLine(tiles: readonly Tile[], lang: Lang): { text: string; tone: Tonal } {
  const near: { text: string; tone: Tonal }[] = []
  for (const { name, head, accounts } of tiles) {
    for (const item of head.items) {
      const tone = limitTone(item.percent)
      const window = windowName(item, head, lang)
      if (tone !== 'ink') near.push({ text: name + ' ' + window + ' ' + percentOf(item), tone })
      else if (accounts.length > 1) {
        const key = limitWindowKey(item)
        for (const account of accounts) {
          const own = account.items.find(other => limitWindowKey(other) === key)
          if (!own) continue
          const tone = limitTone(own.percent)
          if (tone !== 'ink') near.push({ text: limitGroupName(account, true) + ' ' + window + ' ' + percentOf(own), tone })
        }
      }
    }
  }
  if (!near.length) return { text: t(lang, 'limits.clear'), tone: 'ink' }
  const list = near.map(entry => entry.text).join(', ')
  return { text: t(lang, 'limits.nearList', { list }), tone: near.some(entry => entry.tone === 'bad') ? 'bad' : 'warn' }
}

const barOptions = (lang: Lang): { value: BandAccounts; label: string }[] => [{ value: 'total', label: t(lang, 'limits.barTotal') }, { value: 'active', label: t(lang, 'limits.barActive') }]

const isClaudeGroup = (group: LimitGroup): boolean => group.type === 'anthropic' || group.provider === 'claude' || group.provider === 'anthropic'

/**
 * The Claude tile save mode's sentence goes under: the account in use, else the first. Save mode
 * follows the plan of the account the turns are spent on, and once is enough: with every Claude
 * account listed it stood under each of them (2026-11-04).
 */
function saveGroupOf(groups: readonly LimitGroup[]): LimitGroup | undefined {
  const claude = groups.filter(isClaudeGroup)
  return claude.find(group => group.inUse) ?? claude[0]
}

/** Save mode's sentence under Claude's own tile, while it holds Auto down. */
function saveLine(view: LimitsView, tile: Tile, saveGroup: LimitGroup | undefined, now: number, lang: Lang): string {
  return saveGroup && tile.accounts.includes(saveGroup) && view.saveUntil !== undefined && view.saveUntil > now ? t(lang, 'limits.saveOn', { date: resetMoment(view.saveUntil, lang) }) : ''
}

const percentOf = (item: LimitItem): string => Math.round(item.percent) + '%'

/**
 * A window's name in the pane: the band's (limitItemName), and its span after it when another
 * window of the account shares that name — Gemini's two "3P" windows read "3P 5시간", "3P 주간".
 */
function windowName(item: LimitItem, group: LimitGroup, lang: Lang): string {
  const name = limitItemName(item, lang)
  const twin = group.items.some(other => other !== item && limitItemName(other, lang) === name)
  return twin && item.windowMinutes ? name + ' ' + limitItemName({ kind: 'window', label: '', windowMinutes: item.windowMinutes }, lang) : name
}

// ---- Desktop -------------------------------------------------------------------------------------

/** A window's bar: its height, px, and the least and most it is drawn across. */
const BAR_H = 8
const BAR_MIN = 48
const BAR_MAX = 640
/** The least room a window's name takes, so the bars start alike. */
const NAME_MIN = 6
/** Cells a figure takes: the widest ("100%") in bold, right-aligned in it. */
const FIGURE_CELLS = Math.ceil(chOf('100%') * 1.08)

/** Cells of text a capsule has across: the pane less its air and edges (context.tsx). */
function innerCells(frame: Frame): number {
  return Math.max(24, frame.columns - 4)
}

/** A tone of limitTone as the deep's lights name it. */
const lightOf = (tone: Tonal): Tone | 'ink' => (tone === 'warn' ? 'amber' : tone === 'bad' ? 'red' : 'ink')

/** A figure's colour on a capsule: the skin's ink while all is well, amber, then red. */
function figureWord(k: Look, tone: Tonal): { color?: string } {
  return tone === 'warn' ? { color: k.tone('amber') } : tone === 'bad' ? { color: k.tone('red') } : k.ink
}

/**
 * A window's share as a bar `width` px across: the band's own (art.ts `barArt`) on the deep, its
 * track a hairline on the water; on flat the app's surface, the track a soft grey and the fill the
 * accent, amber or red of the theme.
 */
function barOf(frame: Frame, percent: number, tone: Tonal, width: number): string {
  if (frame.skin !== 'flat') return barArt(percent, lightOf(tone), width, BAR_H)
  const share = Math.max(0, Math.min(1, Math.round(percent) / 100))
  const fill = tone === 'warn' ? 'var(--warn)' : tone === 'bad' ? 'var(--bad)' : 'var(--accent)'
  return svgDoc(width, BAR_H,
    frame.appearance,
    '<defs><clipPath id="c"><rect width="' + width + '" height="' + BAR_H + '" rx="' + BAR_H / 2 + '"/></clipPath></defs>' +
    '<rect width="' + width + '" height="' + BAR_H + '" rx="' + BAR_H / 2 + '" fill="#8a867d" fill-opacity=".2"/>' +
    '<g clip-path="url(#c)"><rect width="' + r(width * share) + '" height="' + BAR_H + '" fill="' + fill + '"/></g>')
}

/** The in-use badge's height, px, and its type size: under a line's, so the tile's head keeps its height. */
const TAG_H = 16
const TAG_TYPE = 10.5

/**
 * "사용 중" as a small badge right after the account's number: on the deep a faint glass capsule
 * edged and lettered in violet (the accent, never a violet ground); on flat the app's grey with the
 * accent. Its width is the label's own, px; it is never cut, the account's name beside it is.
 */
function tagOf(frame: Frame, label: string): { source: string; width: number } {
  const flat = frame.skin === 'flat'
  const pad = 6
  const width = Math.ceil(labelPx(label, TAG_TYPE) + pad * 2)
  const edge = flat ? 'var(--accent)' : TONE.violet.hi
  const ink = flat ? 'var(--accent)' : TONE.violet.text
  const body =
    '<rect x=".5" y=".5" width="' + (width - 1) + '" height="' + (TAG_H - 1) + '" rx="' + r((TAG_H - 1) / 2) + '" fill="' + (flat ? '#8a867d' : '#fff') + '" fill-opacity="' + (flat ? 0.1 : 0.06) + '" stroke="' + edge + '" stroke-opacity=".5"/>' +
    '<text x="' + r(width / 2) + '" y="' + r(TAG_H / 2 + TAG_TYPE * 0.36) + '" text-anchor="middle" font-size="' + TAG_TYPE + '" font-weight="600" style="fill:' + ink + '">' + esc(label) + '</text>'
  return { source: flat ? svgDoc(width, TAG_H, frame.appearance, body) : svg(width, TAG_H, body), width }
}

/**
 * A banked reset as a small mark right after the account's name, the count beside it past one; the
 * whole sentence, expiry included, is its tip and its picture's name.
 */
function resetMark(el: Els, frame: Frame, group: LimitGroup): RenderNode {
  const text = bankedResetLine(group, frame)
  if (!text) return null
  const { Box, Text } = el
  const flat = frame.skin === 'flat'
  const count = group.bankedResets!.count
  const figure = count > 1 ? String(count) : ''
  const width = Math.ceil(14 + (figure ? labelPx(figure, TAG_TYPE) + 3 : 0))
  const ink = flat ? 'var(--accent)' : TONE.violet.text
  const body =
    '<g transform="translate(1 2)" fill="none" style="stroke:' + ink + '" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' + GLYPH.reset + '</g>' +
    (figure ? '<text x="15" y="' + r(TAG_H / 2 + TAG_TYPE * 0.36) + '" font-size="' + TAG_TYPE + '" font-weight="600" style="fill:' + ink + '">' + figure + '</text>' : '')
  const source = flat ? svgDoc(width, TAG_H, frame.appearance, body) : svg(width, TAG_H, body)
  const scope = 'ripple-resets-' + group.key
  const cells = Math.ceil(labelPx(text, 12) * 1.08 / CELL_PX) + 3
  const { ink: tipInk, accent, ...plate } = lookOf(frame).tooltip
  return (
    <Box key={'resets-' + group.key} flexShrink={0} alignItems="center" {...raises(scope)}>
      {pic(el, 'resets-mark-' + group.key, source, text, width, TAG_H)}
      {/* Its own width: an absolute Box is otherwise squeezed to the mark's. */}
      <Box position="absolute" top={0} left={Math.ceil(width / CELL_PX) + 0.5} width={cells} display="none" hover={{ scope, display: 'flex' }}>
        <Box borderStyle="round" paddingX={1.25} overflow="hidden" {...plate}>
          <Text size="caption" wrap="clip" color={tipInk}>{text}</Text>
        </Box>
      </Box>
    </Box>
  )
}

function headDrawn(el: Els, frame: Frame, view: LimitsView, tiles: readonly Tile[], near: ReturnType<typeof nearLine> | null, actions: LimitsActions): RenderNode {
  const { Box, Text } = el
  const k = lookOf(frame)
  const L = frame.lang
  return (
    <Box key="limits-head" flexDirection="column" width="100%" minWidth={0}>
      <Box key="limits-title" flexDirection="row" alignItems="center" columnGap={2} width="100%" minWidth={0}>
        <Box flexGrow={1} flexShrink={1} minWidth={0}><Text bold {...k.ink}>{t(L, 'limits.title')}</Text></Box>
        <Box key="limits-tools" flexDirection="row" alignItems="center" flexShrink={0}>
          {closeButton(el, frame, 'limits-close', t(L, 'settings.close'), actions.close)}
        </Box>
      </Box>
      <Text {...(near && near.tone !== 'ink' ? figureWord(k, near.tone) : k.sub)} wrap="wrap">{near ? near.text : t(L, 'limits.empty')}</Text>
      {tiles.some(tile => tile.accounts.length > 1) ? (
        <Box key="limits-bar" flexDirection="row" alignItems="center" columnGap={1} flexWrap="wrap" marginTop={0.5}>
          <Text {...k.mute}>{t(L, 'limits.barShows')}</Text>
          {segmented(el, frame, 'limits-bar', barOptions(L), view.bandAccounts ?? 'total', mode => actions.setBandAccounts?.(mode))}
        </Box>
      ) : null}
    </Box>
  )
}

/** Cells the widest window name of a group takes, so its bars start alike. */
function nameCells(group: LimitGroup, lang: Lang): number {
  return Math.max(NAME_MIN, ...group.items.map(item => Math.ceil(chOf(windowName(item, group, lang)))))
}

/** Lines `text` wraps to in `cells` of room. */
function linesOf(text: string, cells: number): number {
  return Math.max(1, Math.ceil(chOf(text) / Math.max(8, cells)))
}

/**
 * Lines the reset takes under a window's bar, in `cells` (the tile's room less the name's). In a
 * narrow pane the date wraps and the time left drops to a line of its own: counted as one line, the
 * water stopped short of the last tiles and the page showed white beneath them (2026-11-07, four
 * accounts in a pane a phone's width). The pace label (`pace`, '' for none) follows the time left in
 * the same group, so the group is one unit that wraps as a row: beside the date when it fits, else
 * on a line of its own, the time left and the label each wrapping as they must.
 */
function whenLines(reset: Reset, cells: number, lang: Lang, now: number, pace: string): number {
  if (reset.kind === 'none') return linesOf(t(lang, 'limits.noReset'), cells)
  if (reset.kind === 'passed') return linesOf(t(lang, 'limits.passed', { date: resetMoment(reset.at, lang) }), cells) + linesOf(t(lang, 'limits.stale'), cells)
  const on = t(lang, 'limits.resetsOn', { date: resetMoment(reset.at, lang) })
  const left = t(lang, 'limits.left', { time: timeLeft(reset.at - now, lang) })
  if (!pace) return chOf(on) + 2 + chOf(left) <= cells ? 1 : linesOf(on, cells) + linesOf(left, cells)
  const label = ' · ' + pace
  const group = chOf(left) + chOf(label) <= cells ? 1 : linesOf(left, cells) + linesOf(label, cells)
  return chOf(on) + 2 + chOf(left) + chOf(label) <= cells ? 1 : linesOf(on, cells) + group
}

/** One window: its name, bar and figure on a line; when it resets and the time left under them. */
function windowDrawn(el: Els, frame: Frame, group: LimitGroup, item: LimitItem, i: number, name: number, barPx: number, whenCells: number): { node: RenderNode; rows: number } {
  const { Box, Text } = el
  const k = lookOf(frame)
  const L = frame.lang
  // A forecast that the window runs out before it resets makes the line at least amber (view.ts).
  const tone = limitItemTone(item, frame.now)
  const reset = resetOf(item, frame.now)
  const label = windowName(item, group, L)
  const note = exhaustSentence(item, frame.now, L)
  // With no exhaust forecast, the pace says where the window lands at its reset: a label after the
  // time left, muted when comfortable, amber when tight.
  const level = note ? null : paceLevel(item, frame.now)
  const pace = level ? paceLabel(item, frame.now, L) : ''
  const paceStyle = level === 'tight' ? figureWord(k, 'warn') : k.mute
  // A passed reset leaves a share that may be the old window's, so its figure is quiet.
  const figure = reset.kind === 'passed' ? k.sub : figureWord(k, tone)
  const leftText = reset.kind === 'ahead' ? t(L, 'limits.left', { time: timeLeft(reset.at - frame.now, L) }) : ''
  const when: RenderNode[] = reset.kind === 'ahead'
    ? [
        <Box key="on" flexShrink={1} minWidth={0}><Text {...k.sub} wrap="wrap">{t(L, group.accounts ? 'limits.nextReset' : 'limits.resetsOn', { date: resetMoment(reset.at, L) })}</Text></Box>,
        pace
          ? (
            <Box key="left" flexDirection="row" flexWrap="wrap" flexShrink={1} minWidth={0}>
              <Box key="time" flexShrink={0}><Text bold {...k.ink}>{leftText}</Text></Box>
              <Box key="pace" flexShrink={1} minWidth={0}><Text {...paceStyle} wrap="wrap">{' · ' + pace}</Text></Box>
            </Box>
          )
          : <Box key="left" flexShrink={0}><Text bold {...k.ink}>{leftText}</Text></Box>,
      ]
    : reset.kind === 'passed'
      ? [
          <Box key="passed" flexDirection="column" flexShrink={1} minWidth={0}>
            <Text color={k.tone('amber')} wrap="wrap">{t(L, 'limits.passed', { date: resetMoment(reset.at, L) })}</Text>
            <Text {...k.mute} wrap="wrap">{t(L, 'limits.stale')}</Text>
          </Box>,
        ]
      : [<Box key="none" flexShrink={1} minWidth={0}><Text {...k.mute} wrap="wrap">{t(L, 'limits.noReset')}</Text></Box>]
  return {
    node: (
      <Box key={'window-' + i} flexDirection="column" width="100%" minWidth={0}>
        <Box key="gauge" flexDirection="row" alignItems="center" columnGap={1} width="100%" minWidth={0}>
          <Box key="name" width={name} flexShrink={0}>
            <Text {...k.ink} wrap="truncate">{label}</Text>
          </Box>
          <Box key="bar" flexGrow={1} flexShrink={1} minWidth={0} alignItems="center">
            {pic(el, 'bar-' + i, barOf(frame, item.percent, tone, barPx), label + ' ' + percentOf(item), barPx, BAR_H)}
          </Box>
          <Box key="figure" width={FIGURE_CELLS} flexShrink={0} flexDirection="row" justifyContent="flex-end">
            <Text bold {...figure}>{percentOf(item)}</Text>
          </Box>
        </Box>
        <Box key="when" flexDirection="row" flexWrap="wrap" justifyContent="space-between" columnGap={2} paddingLeft={name + 1} width="100%" minWidth={0}>
          {when}
        </Box>
        {note ? (
          <Box key="note" paddingLeft={name + 1} width="100%" minWidth={0}>
            <Text {...figureWord(k, tone)} wrap="wrap">{note}</Text>
          </Box>
        ) : null}
      </Box>
    ),
    rows: 1.2 + whenLines(reset, whenCells, L, frame.now, pace) * 1.05 + (note ? linesOf(note, whenCells) * 1.05 : 0),
  }
}

function bankedResetLine(group: LimitGroup, { lang }: Frame): string | undefined {
  const resets = group.bankedResets
  if (!resets) return undefined
  const count = t(lang, resets.count === 1 ? 'limits.bankedOne' : 'limits.bankedMany', { count: resets.count })
  if (!resets.expiresAt) return count
  const day = new Date(resets.expiresAt)
  return count + ' · ' + t(lang, 'limits.bankedExpiry', { month: t(lang, 'units.month' + (day.getMonth() + 1)), day: day.getDate() })
}

/** One account's window in its provider's list: its share and the time left, '—' when the account has no such window. */
function accountCell(account: LimitGroup, window: LimitItem, head: LimitGroup, now: number, lang: Lang): { name: string; figure: string; left: string; tone: Tonal; note: string } {
  const name = windowName(window, head, lang)
  const item = account.items.find(other => limitWindowKey(other) === limitWindowKey(window))
  if (!item) return { name, figure: '—', left: '', tone: 'ink', note: '' }
  const reset = resetOf(item, now)
  return {
    name,
    figure: percentOf(item),
    left: reset.kind === 'ahead' ? ' · ' + timeLeft(reset.at - now, lang) : '',
    // No pace forecast here: the pool's, under the total, is the one that says when the work stops.
    tone: reset.kind === 'passed' ? 'ink' : limitTone(item.percent),
    note: reset.kind === 'passed' ? name + ': ' + t(lang, 'limits.passed', { date: resetMoment(reset.at, lang) }) + ' ' + t(lang, 'limits.stale') : '',
  }
}

/** Cells the account's name takes at least and at most before its windows. */
const WHO_MIN = 24
const WHO_MAX = 46

function accountsDrawn(el: Els, frame: Frame, tile: Tile, room: number): { node: RenderNode; rows: number } {
  const { Box, Text } = el
  const k = lookOf(frame)
  const L = frame.lang
  const rows = tile.accounts.map(account => ({ account, cells: tile.head.items.map(window => accountCell(account, window, tile.head, frame.now, L)) }))
  const widths = tile.head.items.map((_, i) => Math.max(...rows.map(row => { const c = row.cells[i]!; return Math.ceil(chOf(c.name + ' ' + c.figure + c.left) * 1.08) })))
  const windows = widths.reduce((n, w) => n + w + 2, 0)
  const who = Math.min(room, Math.max(WHO_MIN, Math.min(WHO_MAX, room - windows)))
  const lines = who + windows <= room ? 1 : 1 + Math.ceil(windows / room)
  let height = 0
  const nodes = rows.map(({ account, cells }) => {
    const { tag, label } = limitGroupAccount(account, true, L)
    const badge = tag ? tagOf(frame, tag) : null
    const notes = cells.filter(c => c.note)
    height += 0.5 + lines * 1.1 + notes.reduce((n, c) => n + linesOf(c.note, room) * 1.05, 0)
    return (
      <Box key={'account-' + account.key} flexDirection="column" width="100%" minWidth={0}>
        <Box key="row" flexDirection="row" flexWrap="wrap" alignItems="center" columnGap={2} width="100%" minWidth={0}>
          <Box key="who" flexDirection="row" alignItems="center" columnGap={1} width={who} flexShrink={1} minWidth={0}>
            <Box flexShrink={0}><Text {...k.ink}>{limitGroupName(account, true)}</Text></Box>
            {resetMark(el, frame, account)}
            {badge ? <Box key="tag" flexShrink={0} alignItems="center">{pic(el, 'in-use-' + account.key, badge.source, tag, badge.width, TAG_H)}</Box> : null}
            {label ? <Box key="label" flexShrink={1} minWidth={0}><Text {...k.mute} wrap="truncate">{label}</Text></Box> : null}
          </Box>
          {cells.map((c, i) => (
            <Box key={'cell-' + i} flexDirection="row" columnGap={1} width={widths[i]!} flexShrink={0}>
              <Text {...k.mute}>{c.name}</Text>
              <Box flexDirection="row">
                <Text bold {...figureWord(k, c.tone)}>{c.figure}</Text>
                {c.left ? <Text {...k.mute}>{c.left}</Text> : null}
              </Box>
            </Box>
          ))}
        </Box>
        {notes.map((c, i) => <Text key={'note-' + i} {...figureWord(k, c.tone === 'ink' ? 'warn' : c.tone)} wrap="wrap">{c.note}</Text>)}
      </Box>
    )
  })
  return { node: <Box key="accounts" flexDirection="column" rowGap={0.5} width="100%" minWidth={0}>{nodes}</Box>, rows: height + 1 }
}

function groupDrawn(el: Els, frame: Frame, view: LimitsView, tile: Tile, saveGroup: LimitGroup | undefined): { node: RenderNode; rows: number } {
  const { Box, Text } = el
  const k = lookOf(frame)
  const L = frame.lang
  const group = tile.head
  const several = tile.accounts.length > 1
  const name = nameCells(group, L)
  // The tile's text room: the capsule's, less the tile's own air and edge.
  const room = innerCells(frame) - 4
  const barPx = Math.max(BAR_MIN, Math.min(BAR_MAX, Math.floor((room - name - FIGURE_CELLS - 2) * CELL_PX)))
  const save = saveLine(view, tile, saveGroup, frame.now, L)
  const windows = group.items.map((item, i) => windowDrawn(el, frame, group, item, i, name, barPx, room - name - 1))
  const accounts = several ? accountsDrawn(el, frame, tile, room) : null
  return {
    node: (
      <Box key={'limits-group-' + group.key} flexDirection="column" rowGap={1} width="100%" minWidth={0} paddingX={1.5} paddingY={0.5} {...k.tile}>
        <Box key="head" flexDirection="column" width="100%" minWidth={0}>
          <Box key="name" flexDirection="row" alignItems="center" columnGap={1} width="100%" minWidth={0}>
            <Text color={providerColor(group.type ?? group.provider)}>●</Text>
            <Box key="title" flexShrink={0}><Text bold {...k.ink}>{tile.name}</Text></Box>
            {several ? <Box key="count" flexShrink={1} minWidth={0}><Text {...k.mute} wrap="truncate">{t(L, 'limits.accounts', { count: tile.accounts.length })}</Text></Box> : null}
            {resetMark(el, frame, group)}
            {save ? <Box key="save" flexShrink={0}><Text color={k.tone('violet')}>{t(L, 'alerts.save')}</Text></Box> : null}
          </Box>
          {save ? <Text key="save" {...k.sub} wrap="wrap">{save}</Text> : null}
        </Box>
        {windows.map(w => w.node)}
        {accounts ? accounts.node : null}
      </Box>
    ),
    rows: 1 + (save ? 2 : 0) + windows.reduce((n, w) => n + w.rows + 0.5, 0) + (accounts ? accounts.rows : 0) + 0.6,
  }
}

// ---- Cost ----------------------------------------------------------------------------------------
//
// Under the plan windows, what the requests cost at public API prices (2026-11-09): today since the
// local midnight, each provider's share and the models that cost most, then the last seven days. A
// subscription's requests are shown at what the API would have charged, which the note under the
// figures says, with what the figures leave out: requests with no known price ("—" on a line that
// has nothing but those) and the "≈" of a total that includes an estimated cache rate. A part the
// router has not answered is left out, and with none the tile says so; a failed read keeps the last
// good one (register.tsx refreshCost), so no figure here is ever a placeholder.

/** A cost line: a name (a provider's with its dot) and its amount at the right. */
type CostRow = { key: string; name: string; dot?: string; figure: string; bold?: boolean }

function costRows(summary: CostSummary, items: readonly LimitItem[]): { providers: CostRow[]; models: CostRow[] } {
  return {
    providers: summary.providers.map((line, i) => ({ key: 'provider-' + i, name: providerDisplayName(line.name, items), dot: providerColor(line.name), figure: costFigure(line) })),
    models: summary.models.map((line, i) => ({ key: 'model-' + i, name: displayText(line.name, DISPLAY.name), figure: costFigure(line) })),
  }
}

/**
 * The notes under the figures: how the amounts are worked out, then what they leave out. The
 * counts are the largest of the totals shown (the week holds the day), since the note is for all.
 */
function costNotes(cost: NonNullable<LimitsView['cost']>, lang: Lang): { text: string; warn: boolean }[] {
  const periods = [cost.today, cost.week].filter((p): p is CostSummary => !!p)
  if (!periods.length) return []
  const unpriced = Math.max(...periods.map(p => p.total.unpricedRequests))
  const estimated = Math.max(...periods.map(p => p.total.estimatedRequests))
  return [
    { text: t(lang, 'cost.note'), warn: false },
    ...(unpriced > 0 ? [{ text: t(lang, 'cost.unpriced', { count: unpriced }), warn: true }] : []),
    ...(estimated > 0 ? [{ text: t(lang, 'cost.estimated', { count: estimated }), warn: false }] : []),
  ]
}

/** One line of the cost tile: the name gives way (cut) before the amount does. */
function costLine(el: Els, k: Look, row: CostRow): RenderNode {
  const { Box, Text } = el
  return (
    <Box key={row.key} flexDirection="row" alignItems="center" columnGap={1} width="100%" minWidth={0}>
      {row.dot ? <Text color={row.dot}>●</Text> : null}
      <Box key="name" flexGrow={1} flexShrink={1} minWidth={0}>
        <Text {...(row.bold ? k.ink : k.sub)} wrap="truncate">{row.name}</Text>
      </Box>
      <Box key="figure" flexShrink={0}>
        <Text bold={row.bold} {...k.ink}>{row.figure}</Text>
      </Box>
    </Box>
  )
}

/** The cost tile, or null when the view carries no cost at all (an older caller). */
function costDrawn(el: Els, frame: Frame, cost: LimitsView['cost'], items: readonly LimitItem[], room: number): { node: RenderNode; rows: number } | null {
  if (!cost) return null
  const { Box, Text } = el
  const k = lookOf(frame)
  const L = frame.lang
  const today = cost.today
  const week = cost.week
  const lists = today ? costRows(today, items) : { providers: [], models: [] }
  const notes = costNotes(cost, L)
  const sections: { node: RenderNode; lines: number }[] = []
  const section = (key: string, children: RenderNode[], lines: number) => sections.push({ node: <Box key={key} flexDirection="column" width="100%" minWidth={0}>{children}</Box>, lines })
  const total = (key: string, label: string, summary: CostSummary) => costLine(el, k, { key, name: label, figure: costFigure(summary.total), bold: true })
  if (!today && !week) section('none', [<Text key="none" {...k.sub} wrap="wrap">{t(L, 'cost.unavailable')}</Text>], linesOf(t(L, 'cost.unavailable'), room))
  if (today) section('today', [total('today-total', t(L, 'cost.today'), today)], 1)
  if (lists.providers.length) section('providers', [<Text key="head" {...k.mute}>{t(L, 'cost.providers')}</Text>, ...lists.providers.map(row => costLine(el, k, row))], 1 + lists.providers.length)
  if (lists.models.length) section('models', [<Text key="head" {...k.mute}>{t(L, 'cost.models')}</Text>, ...lists.models.map(row => costLine(el, k, row))], 1 + lists.models.length)
  if (week) section('week', [total('week-total', t(L, 'cost.week'), week)], 1)
  if (notes.length) {
    section('notes', notes.map((note, i) => <Text key={'note-' + i} {...(note.warn ? { color: k.tone('amber') } : k.mute)} wrap="wrap">{note.text}</Text>), notes.reduce((n, note) => n + linesOf(note.text, room), 0))
  }
  return {
    node: (
      <Box key="limits-cost" flexDirection="column" rowGap={1} width="100%" minWidth={0} paddingX={1.5} paddingY={0.5} {...k.tile}>
        <Text key="title" bold {...k.ink}>{t(L, 'cost.title')}</Text>
        {sections.map(s => s.node)}
      </Box>
    ),
    rows: 1 + sections.reduce((n, s) => n + s.lines * 1.05 + 0.5, 0) + 0.6,
  }
}

function limitsDrawn(el: Els, frame: Frame, view: LimitsView, actions: LimitsActions): RenderNode {
  const groups = limitGroups(view.items)
  const tiles = tilesOf(groups, frame.now)
  const near = tiles.length ? nearLine(tiles, frame.lang) : null
  const saveGroup = saveGroupOf(groups)
  const drawn = tiles.map(tile => groupDrawn(el, frame, view, tile, saveGroup))
  const cost = costDrawn(el, frame, view.cost, view.items, innerCells(frame) - 4)
  if (cost) drawn.push(cost)
  // Taken generously: a capsule taller than its water would show the page beneath (kit.tsx).
  const rows = 5 + drawn.reduce((n, tile) => n + tile.rows + 0.5, 0) + 2
  return capsule(el, frame, {
    key: 'limits',
    // The light stays still as the pane redraws and goes amber with the headline.
    sea: { tone: near && near.tone !== 'ink' ? 'amber' : 'violet', reach: 100, at: { x: 1.5 * CELL_PX + 28, y: ROW_PX * 0.5 + 28 } },
    rows,
    paddingY: 1,
    gap: 1,
    children: [headDrawn(el, frame, view, tiles, near, actions), ...drawn.map(tile => tile.node)],
  })
}

// ---- Terminal ------------------------------------------------------------------------------------

/** Cells of the terminal's bar. */
const TEXT_BAR = 10

/** The cost as lines of text (the same sections as the cost tile), or '' when the view carries none. */
function costLines(el: Els, frame: Frame, cost: LimitsView['cost'], items: readonly LimitItem[]): RenderNode {
  if (!cost) return ''
  const { Box, Text } = el
  const L = frame.lang
  const tone = textTone(frame.appearance)
  const today = cost.today
  const lists = today ? costRows(today, items) : { providers: [], models: [] }
  const rows = [...lists.providers, ...lists.models]
  const name = Math.min(32, Math.max(NAME_MIN, displayWidth(t(L, 'cost.today')), displayWidth(t(L, 'cost.week')), ...rows.map(row => displayWidth(row.name) + (row.dot ? 2 : 0))))
  const line = (row: CostRow, indent: number) => (
    <Box key={row.key} flexDirection="row" columnGap={2} paddingLeft={indent}>
      <Box width={name} flexShrink={0}><Text wrap="truncate">{row.dot ? <Text color={row.dot}>•</Text> : null}{row.dot ? ' ' : ''}{row.name}</Text></Box>
      <Text>{row.figure}</Text>
    </Box>
  )
  const total = (key: string, label: string, summary: CostSummary) => (
    <Box key={key} flexDirection="row" columnGap={2} paddingLeft={2}>
      <Box width={name} flexShrink={0}><Text wrap="truncate">{label}</Text></Box>
      <Text bold>{costFigure(summary.total)}</Text>
    </Box>
  )
  const notes = costNotes(cost, L)
  return (
    <Box key="limit-cost" flexDirection="column">
      <Text bold>{t(L, 'cost.title')}</Text>
      {!today && !cost.week ? <Box paddingLeft={2}><Text dimColor wrap="wrap">{t(L, 'cost.unavailable')}</Text></Box> : null}
      {today ? total('today', t(L, 'cost.today'), today) : null}
      {lists.providers.length ? <Box key="providers" flexDirection="column"><Box paddingLeft={2}><Text dimColor>{t(L, 'cost.providers')}</Text></Box>{lists.providers.map(row => line(row, 4))}</Box> : null}
      {lists.models.length ? <Box key="models" flexDirection="column"><Box paddingLeft={2}><Text dimColor>{t(L, 'cost.models')}</Text></Box>{lists.models.map(row => line(row, 4))}</Box> : null}
      {cost.week ? total('week', t(L, 'cost.week'), cost.week) : null}
      {notes.map((note, i) => <Box key={'note-' + i} paddingLeft={2}><Text color={note.warn ? tone.warn : undefined} dimColor={!note.warn} wrap="wrap">{note.text}</Text></Box>)}
    </Box>
  )
}

function limitsText(el: Els, frame: Frame, view: LimitsView, actions: LimitsActions): RenderNode {
  const { Box, Text } = el
  const L = frame.lang
  const tone = textTone(frame.appearance)
  const groups = limitGroups(view.items)
  const tiles = tilesOf(groups, frame.now)
  const colorOf = (level: Tonal) => (level === 'warn' ? tone.warn : level === 'bad' ? tone.bad : undefined)
  const near = tiles.length ? nearLine(tiles, L) : null
  const head = (
    <Box key="limits-head" flexDirection="column" width="100%" minWidth={0}>
      <Box flexDirection="row" flexWrap="wrap" columnGap={2}>
        <Text bold>{t(L, 'limits.title')}</Text>
        {textButton(el, 'limits-close', t(L, 'settings.close'), actions.close, 'x')}
      </Box>
      <Text color={near ? colorOf(near.tone) : undefined} dimColor={!near || near.tone === 'ink'} wrap="wrap">{near ? near.text : t(L, 'limits.empty')}</Text>
      {tiles.some(tile => tile.accounts.length > 1) ? (
        <Box key="limits-bar" flexDirection="row" flexWrap="wrap" columnGap={2}>
          <Text dimColor>{t(L, 'limits.barShows')}</Text>
          {textSegmented(el, frame, 'limits-bar', barOptions(L), view.bandAccounts ?? 'total', mode => actions.setBandAccounts?.(mode))}
        </Box>
      ) : null}
    </Box>
  )
  if (!tiles.length) return <Box flexDirection="column" rowGap={1} width="100%">{head}{costLines(el, frame, view.cost, view.items)}</Box>
  const saveGroup = saveGroupOf(groups)
  const name = Math.max(NAME_MIN, ...tiles.flatMap(tile => tile.head.items.map(item => displayWidth(windowName(item, tile.head, L)))))
  return (
    <Box flexDirection="column" rowGap={1} width="100%">
      {head}
      {tiles.map(tile => {
        const group = tile.head
        const several = tile.accounts.length > 1
        const save = saveLine(view, tile, saveGroup, frame.now, L)
        const banked = bankedResetLine(group, frame)
        return (
          <Box key={'limit-group-' + group.key} flexDirection="column">
            <Box key="head" flexDirection="row" alignItems="center" columnGap={1} minWidth={0}>
              <Text color={providerColor(group.type ?? group.provider)}>•</Text>
              <Box key="title" flexShrink={0}><Text bold>{tile.name}</Text></Box>
              {several ? <Box key="count" flexShrink={1} minWidth={0}><Text dimColor wrap="truncate">{'· ' + t(L, 'limits.accounts', { count: tile.accounts.length })}</Text></Box> : null}
              {save ? <Box key="save" flexShrink={0}><Text color={tone.accent}>{t(L, 'alerts.save')}</Text></Box> : null}
            </Box>
            {save ? <Box key="save" paddingLeft={2}><Text dimColor wrap="wrap">{save}</Text></Box> : null}
            {banked ? <Box key="banked" paddingLeft={2}><Text dimColor wrap="wrap">{banked}</Text></Box> : null}
            {group.items.map((item, i) => {
              const level = limitItemTone(item, frame.now)
              const note = exhaustSentence(item, frame.now, L)
              // With no exhaust forecast, the pace says where the window lands at its reset: a label after the time left, muted when comfortable, amber when tight.
              const paceLvl = note ? null : paceLevel(item, frame.now)
              const pace = paceLvl ? paceLabel(item, frame.now, L) : ''
              const reset = resetOf(item, frame.now)
              const filled = Math.round((Math.max(0, Math.min(100, item.percent)) / 100) * TEXT_BAR)
              const when = reset.kind === 'ahead'
                ? t(L, several ? 'limits.nextReset' : 'limits.resetsOn', { date: resetMoment(reset.at, L) }) + ' · ' + t(L, 'limits.left', { time: timeLeft(reset.at - frame.now, L) })
                : reset.kind === 'passed'
                  ? t(L, 'limits.passed', { date: resetMoment(reset.at, L) }) + ' ' + t(L, 'limits.stale')
                  : t(L, 'limits.noReset')
              return (
                <Box key={'window-' + i} flexDirection="column" paddingLeft={2}>
                  <Box key="gauge" flexDirection="row" columnGap={2}>
                    <Box width={name} flexShrink={0}><Text wrap="truncate">{windowName(item, group, L)}</Text></Box>
                    <Text>
                      <Text color={colorOf(level) ?? tone.accent}>{'█'.repeat(filled)}</Text>
                      <Text dimColor>{'░'.repeat(TEXT_BAR - filled)}</Text>
                    </Text>
                    <Box width={4} justifyContent="flex-end" flexShrink={0}>
                      <Text bold color={colorOf(level)}>{percentOf(item)}</Text>
                    </Box>
                  </Box>
                  <Box key="when" paddingLeft={name + 2}>
                    <Text color={reset.kind === 'passed' ? tone.warn : undefined} dimColor={reset.kind !== 'passed'} wrap="wrap">{when}{pace ? <Text color={paceLvl === 'tight' ? tone.warn : undefined} dimColor={paceLvl !== 'tight'}>{' · ' + pace}</Text> : null}</Text>
                  </Box>
                  {note ? (
                    <Box key="note" paddingLeft={name + 2}>
                      <Text color={colorOf(level)} wrap="wrap">{note}</Text>
                    </Box>
                  ) : null}
                </Box>
              )
            })}
            {several ? tile.accounts.map(account => {
              const { tag, label } = limitGroupAccount(account, true, L)
              const cells = group.items.map(window => accountCell(account, window, group, frame.now, L))
              const resets = bankedResetLine(account, frame)
              return (
                <Box key={'account-' + account.key} flexDirection="column" paddingLeft={2}>
                  <Box key="who" flexDirection="row" columnGap={1} minWidth={0}>
                    <Box key="title" flexShrink={0}><Text>{limitGroupName(account, true)}</Text></Box>
                    {tag ? <Box key="tag" flexShrink={0}><Text color={tone.accent}>{'(' + tag + ')'}</Text></Box> : null}
                    {label ? <Box key="label" flexShrink={1} minWidth={0}><Text dimColor wrap="truncate">{'· ' + label}</Text></Box> : null}
                  </Box>
                  {resets ? <Box key="banked" paddingLeft={2}><Text dimColor wrap="wrap">{resets}</Text></Box> : null}
                  <Box key="cells" flexDirection="row" flexWrap="wrap" columnGap={3} paddingLeft={2}>
                    {cells.map((c, i) => (
                      <Box key={'cell-' + i} flexDirection="row" columnGap={1}>
                        <Text dimColor>{c.name}</Text>
                        <Box flexDirection="row">
                          <Text bold color={colorOf(c.tone)}>{c.figure}</Text>
                          {c.left ? <Text dimColor>{c.left}</Text> : null}
                        </Box>
                      </Box>
                    ))}
                  </Box>
                  {cells.filter(c => c.note).map((c, i) => <Box key={'note-' + i} paddingLeft={2}><Text color={colorOf(c.tone) ?? tone.warn} wrap="wrap">{c.note}</Text></Box>)}
                </Box>
              )
            }) : null}
          </Box>
        )
      })}
      {costLines(el, frame, view.cost, view.items)}
    </Box>
  )
}

// ---- The pane ------------------------------------------------------------------------------------

/** The limits pane body: drawn in a capsule on the desktop, as lines of text on the terminal. */
export function renderLimits(el: Els, frame: Frame, view: LimitsView, actions: LimitsActions): RenderNode {
  view = { ...view, items: view.items.filter(item => (item.bankedResets?.expiresAt ?? Infinity) > frame.now) }
  return canDraw(el, frame) ? limitsDrawn(el, frame, view, actions) : limitsText(el, frame, view, actions)
}

/** The render boundary's last resort: the error in plain words and the way out, nothing to fail again. */
export function renderLimitsFallback(el: Els, frame: Frame, error: string, close: () => void): RenderNode {
  const { Box, Text, Button } = el
  return (
    <Box flexDirection="column" rowGap={1} width="100%">
      <Box flexDirection="row" columnGap={2}>
        <Text bold>{t(frame.lang, 'limits.title')}</Text>
        <Button key="limits-close" plain role="dismiss" label={t(frame.lang, 'settings.close')} onPress={() => close()} />
      </Box>
      <Text dimColor wrap="wrap">{displayText(error, DISPLAY.preview)}</Text>
    </Box>
  )
}
