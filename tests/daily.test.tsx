import { beforeAll, describe, expect, it } from 'vitest'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { renderToStaticMarkup } from 'react-dom/server'
import { canExplain, chartValues, dailyText, DailyView, dayDetails, dayWindow, localDate, reportBlocks, type Daily, type DayStats } from '../src/components/assistant/DailyReport'
import { periodWindow } from '../src/components/assistant/reportPeriod'
import zh from '../src/i18n/zh-CN.json'

const i18n = createInstance()
beforeAll(async () => {
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zh } } })
})

const empty: Daily = { inspections: 0, latest_check: null, metrics: {}, findings: {}, changes: {}, pending: [], history_unavailable: false }
const sample: Daily = {
  ...empty, inspections: 2, metrics: { cpu: { first: 92, last: 0, peak: 92, count: 2 }, memory: { first: 45, last: 45, peak: 45, count: 1 } },
  changes: { cpu: { fired: 1, recovered: 1, adjusted: 0 }, http502: { fired: 3, recovered: 1, adjusted: 1 } },
  findings: { resources: 1 }, pending: [{ key: 'http502', kind: 'fired', at: 1700000000, value: 4, limit: 1 }],
}

describe('daily report', () => {
  it('computes consecutive local midnights across calendar boundaries', () => {
    for (const day of ['2024-02-29', '2026-03-08', '2026-11-01', '2026-12-31']) {
      const { start, end } = dayWindow(day)!
      const first = new Date(start * 1000)
      expect(localDate(first)).toBe(day)
      expect(first.getHours()).toBe(0)
      first.setDate(first.getDate() + 1)
      expect(first.getTime()).toBe(end * 1000)
    }
    expect(dayWindow('2026-02-29')).toBeNull()
    expect(dayWindow('')).toBeNull()
  })

  it('keeps actual zeroes and distinguishes a single measurement from a trend', () => {
    const blocks = reportBlocks(sample, i18n.t, 'zh-CN')
    expect(blocks[1].rows[0][1]).toBe('92% → 0%')
    expect(blocks[1].rows[1][1]).toBe('45%')
    expect(blocks[0].rows.slice(1).map(r => r[1])).toEqual(['4', '2', '1', '1'])
    expect(blocks[2].rows[0][1]).toBe('1 / 2')
    expect(canExplain(sample)).toBe(true)
  })

  it('avoids empty AI requests and marks unavailable history', () => {
    const unavailable = { ...empty, history_unavailable: true }
    expect(canExplain(unavailable)).toBe(false)
    const html = renderToStaticMarkup(<I18nextProvider i18n={i18n}>
      <DailyView data={unavailable} date="2026-01-01" site={false} answer={null} model="model" />
    </I18nextProvider>)
    expect(html).toContain(zh.historyAI.error)
    expect(html).toContain(zh.daily.empty)
    expect(html).not.toContain(zh.daily.export)
    expect(canExplain({ ...empty, pending: sample.pending })).toBe(true)
  })

  it('exports visible facts and includes a model explanation only when present', () => {
    const blocks = reportBlocks(sample, i18n.t, 'zh-CN')
    const text = dailyText('2026-01-01', blocks, [zh.daily.scope], null, 'test-model')
    expect(text).toContain('HTTP 502')
    expect(text).toContain(zh.ai.unmapped)
    expect(text).not.toContain('test-model')
    const full = dailyText('2026-01-01', blocks, [zh.daily.scope], {
      hypothesis: '可能原因', missing: '缺少样本', check: '人工复查', sources: ['E2', 'E3'],
    }, 'test-model')
    expect(full).toContain('test-model · E2 / E3')
    expect(full).toContain('人工复查')
  })
})

describe('weekly and monthly reports', () => {
  const today = '2026-12-19'
  const gap: DayStats = { inspections: 0, check: false, peaks: {}, transitions: { fired: 0, recovered: 0, adjusted: 0 } }
  const days = [gap, { ...gap, inspections: 1, peaks: { cpu: 0 } }, { ...gap, check: true, transitions: sample.changes.http502 }]
  const dates = ['2026-12-01', '2026-12-02', '2026-12-03']

  it('uses Monday through Sunday across years and truncates the current week', () => {
    const week = periodWindow('2026-01-04', 'week', today)!
    expect(week.dates).toHaveLength(7)
    expect([week.previous, week.dates[0], week.dates[6], week.next]).toEqual(['2025-12-28', '2025-12-29', '2026-01-04', '2026-01-05'])
    const current = periodWindow('2026-12-14', 'week', today)!
    expect(current.dates).toHaveLength(6)
    expect(current.dates.at(-1)).toBe(today)
    expect(current.next).toBeNull()
  })

  it('supports leap months and rejects invalid or future dates', () => {
    const feb = periodWindow('2024-02-10', 'month', today)!
    expect(feb.dates).toHaveLength(29)
    expect(feb.next).toBe('2024-03-01')
    expect(feb.args.end).toBe(dayWindow(feb.next!)!.start)
    expect(periodWindow(today, 'month', today)!.dates).toHaveLength(19)
    expect(periodWindow('2026-12-20', 'month', today)).toBeNull()
    expect(periodWindow('2026-02-29', 'week', today)).toBeNull()
    expect(periodWindow(today, 'day', today)!.args.calendar).toBeNull()
  })

  it('keeps all weekly boundaries aligned to local days through DST changes', () => {
    for (const date of ['2026-03-08', '2026-11-01']) {
      const { dates, args } = periodWindow(date, 'week', today)!
      const edges = args.calendar!.midnights
      expect(edges).toHaveLength(8)
      dates.forEach((day, i) => expect(dayWindow(day)).toEqual({ start: edges[i], end: edges[i + 1] }))
    }
  })

  it('keeps missing samples distinct from zero in charts and exported details', () => {
    expect(chartValues(days, 'cpu')).toEqual([null, 0, null])
    expect(chartValues(days, 'fired')).toEqual([null, 0, 3])
    const text = dailyText(zh.reports.month, [dayDetails(days, dates, i18n.t)], [], null, 'test')
    expect(text).toContain('2026-12-01 · —')
    expect(text).toContain(zh.monitor.cpu + ' 0%')
    expect(text).toContain(zh.alerts.fired + ' 3')
  })

  it('counts days with records and only lists repeated firings in descending order', () => {
    const data: Daily = { ...sample, period: 'week', days, changes: { ...sample.changes,
      root: { fired: 2, recovered: 1, adjusted: 0 }, swap: { fired: 0, recovered: 0, adjusted: 3 } } }
    const blocks = reportBlocks(data, i18n.t, 'zh-CN')
    expect(blocks[0].rows).toContainEqual([zh.reports.coverage, '2 / 3'])
    const repeated = blocks.find(b => b.title.includes(zh.reports.repeated))!
    expect(repeated.rows.map(row => row[0])).toEqual(['HTTP 502', zh.dashboard.disk + ' /'])
    const html = renderToStaticMarkup(<I18nextProvider i18n={i18n}>
      <DailyView data={data} date={dates[0]} dates={dates} site={false} answer={null} model="model" />
    </I18nextProvider>)
    expect(html).toContain(zh.reports.byDay)
    expect(html).toContain(zh.reports.scope)
  })
})
