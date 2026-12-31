// Several accounts of one provider (2026-12-27): the band reads their total or the account in use,
// the limits pane keeps one tile per provider and carries the switch between the two.
import { expect, test } from 'claude-code/testing'

import type { LimitItem } from '../types'
import { normalizeSettings } from '../hooks/settings'
import { renderLimits } from '../hooks/ui/limits'
import { bandLimitGroups, limitGroupName, limitGroups, totalLimitGroup } from '../hooks/ui/view'
import type { BandAccounts, Frame } from '../hooks/ui/view'

const NOW = Date.parse('2026-10-10T13:20:00')
const at = (hours: number) => new Date(NOW + hours * 3_600_000).toISOString()
const gpt = (account: number, percent: number, hours: number, extra: Partial<LimitItem> = {}): LimitItem => ({ provider: 'chatgpt', type: 'chatgpt', title: 'GPT', account, kind: 'seven_day', label: '', windowMinutes: 10080, percent, resetsAt: at(hours), ...extra })
const ITEMS: LimitItem[] = [gpt(0, 10, 90, { exhaustsAt: NOW + 3_600_000 }), gpt(1, 25, 50, { inUse: true }), gpt(2, 90, -1)]

test('a total is the mean share, with the soonest reset still ahead', () => {
  const total = totalLimitGroup(limitGroups(ITEMS), NOW)
  expect(limitGroupName(total, false)).toBe('GPT ×3')
  expect(total.items.length).toBe(1)
  expect(total.items[0]!.percent).toBe(42)
  expect(total.items[0]!.resetsAt).toBe(at(50))
  expect(total.items[0]!.exhaustsAt).toBeUndefined()
  expect(total.inUse).toBeUndefined()
})

test('the row reads totals by default, the account in use when asked, and a dashboard choice wins', () => {
  const groups = limitGroups(ITEMS)
  const read = (mode?: BandAccounts, choices: Parameters<typeof bandLimitGroups>[1] = []) => bandLimitGroups(groups, choices, mode, NOW).map(g => [g.accounts ?? g.account, g.items[0]!.percent])
  expect(read()).toEqual([[3, 42]])
  expect(read('active')).toEqual([[1, 25]])
  expect(read('total', [{ provider: 'chatgpt', show: 'all' }]).length).toBe(3)
  // One account is no total.
  expect(bandLimitGroups(limitGroups([gpt(0, 10, 90)]), [], 'total', NOW)[0]!.accounts).toBeUndefined()
  expect(normalizeSettings({}).bandAccounts).toBe('total')
  expect(normalizeSettings({ bandAccounts: 'active' }).bandAccounts).toBe('active')
  expect(normalizeSettings({ bandAccounts: 'x' }).bandAccounts).toBe('total')
})

test('the pane heads one tile per provider and switches what the row shows', async ($, on) => {
  const picked: BandAccounts[] = []
  const actions = { close: () => {}, setBandAccounts: (mode: BandAccounts) => picked.push(mode) }
  const surfaces = ['terminal', 'desktop'] as const
  // Every pane answered before the first mount: the hooks beneath the plugins register first.
  for (const surface of surfaces) {
    const frame: Frame = { surface, columns: 100, maxRows: 30, now: NOW, lang: 'en', appearance: 'auto', skin: 'deep' }
    on('ui.render', { component: 'Pane', requestId: 'multi-' + surface }, ($, e) => renderLimits($.ui.resolve(e), frame, { items: ITEMS }, actions))
  }
  for (const surface of surfaces) {
    const ui = await $.ui.mount({ plugin: 'test', surface, component: 'Pane', requestId: 'multi-' + surface, props: { title: 'ui', isFocused: true, bodyColumns: 100, placement: 'inline', scroll: { offset: 0, bodyRows: 30 }, view: {} } as never, viewport: { columns: 100, rows: 40 } })
    const texts = (await ui.findAll({ type: 'Text' })).map(text => text.text).join('\n')
    for (const text of ['3 accounts', 'GPT 1', 'GPT 2', 'GPT 3', '42%']) expect(texts, surface + ' ' + text).toContain(text)
    await ui.press({ key: 'limits-bar-active' })
    await ui.unmount()
  }
  expect(picked).toEqual(['active', 'active'])
})

test('the pane warns only about provider totals, separately for each window', async ($, on) => {
  const surfaces = ['terminal', 'desktop'] as const
  const clear = 'All provider totals are under 80%.'
  const cases = [
    { id: 'below', shares: [95, 4, 96, 96], headline: clear },
    { id: 'total', shares: [100, 80, 60], headline: 'At 80% or more: GPT Weekly 80%, GPT 5-hour 96%' },
  ]
  for (const { id, shares } of cases) {
    const items = shares.map((percent, account) => gpt(account, percent, 50))
    if (id === 'total') items.push(...[95, 96, 96].map((percent, account) => gpt(account, percent, 4, { kind: 'five_hour', windowMinutes: 300 })))
    for (const surface of surfaces) {
      const frame: Frame = { surface, columns: 100, maxRows: 30, now: NOW, lang: 'en', appearance: 'auto', skin: 'deep' }
      on('ui.render', { component: 'Pane', requestId: id + '-' + surface }, ($, e) => renderLimits($.ui.resolve(e), frame, { items }, { close: () => {} }))
    }
  }
  for (const { id, headline } of cases) {
    for (const surface of surfaces) {
      const ui = await $.ui.mount({ plugin: 'test', surface, component: 'Pane', requestId: id + '-' + surface, props: { title: 'ui', isFocused: true, bodyColumns: 100, placement: 'inline', scroll: { offset: 0, bodyRows: 30 }, view: {} } as never, viewport: { columns: 100, rows: 40 } })
      const texts = (await ui.findAll({ type: 'Text' })).map(text => text.text)
      expect(texts.filter(text => text === clear || text?.startsWith('At 80% or more:')), id + ' ' + surface).toEqual([headline])
      await ui.unmount()
    }
  }
})

test('a total forecasts the pool: every account\'s pace against the room left on all of them', () => {
  const hours = (percent: number, projectedPercent?: number) => ({ kind: 'five_hour' as const, windowMinutes: 300, resetsAt: at(4), percent, ...(projectedPercent ? { projectedPercent, exhaustsAt: NOW + 3_600_000 } : {}) })
  const total = (...items: Partial<LimitItem>[]) => totalLimitGroup(limitGroups(items.map((item, account) => ({ ...gpt(account, 0, 4), ...item }))), NOW).items[0]!
  // One account burning fast, three idle: it runs out alone, the pool does not.
  expect(total(hours(19, 139), hours(0), hours(0), hours(0)).exhaustsAt).toBeUndefined()
  // Two at 80% and 500% of a window per window: 40 points left, 1000 points per 300 minutes.
  expect(total(hours(80, 500), hours(80, 500)).exhaustsAt).toBe(NOW + 12 * 60_000)
})
