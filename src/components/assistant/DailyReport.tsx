import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { invoke } from '@tauri-apps/api/core'
import StoredAnalysis, { type Explanation } from './StoredAnalysis'
import { adviceKey, type Change } from './AlertAnalysis'
import { localDate, periodWindow, type Period } from './reportPeriod'
export { localDate, dayWindow } from './reportPeriod'
import './DailyReport.css'

type Metric = { first: number; last: number; peak: number; count: number }
type Counts = { fired: number; recovered: number; adjusted: number }
export type DayStats = { inspections: number; check: boolean; peaks: Record<string, number>; transitions: Counts }
export type Daily = {
  period?: 'week' | 'month' | null
  days?: DayStats[]
  inspections: number
  latest_check: number | null
  metrics: Record<string, Metric>
  findings: Record<string, number>
  changes: Record<string, Counts>
  pending: Change[]
  history_unavailable: boolean
}

export function canExplain(report: Daily) {
  return !!(report.pending.length || Object.keys(report.metrics).length ||
    Object.keys(report.changes).length || Object.keys(report.findings).length)
}

type Block = { title: string; rows: string[][]; note?: string }
const kinds = ['fired', 'recovered', 'adjusted'] as const

function metricLabels(t: TFunction) {
  const labels: Record<string, string> = {
    cpu: t('monitor.cpu'), memory: t('monitor.memory'), root: t('dashboard.disk') + ' /',
    inode: 'Inode /', swap: t('monitor.swap'), http502: 'HTTP 502', days: t('certAI.title'),
    resources: t('health.title'), services: t('inspection.services'), site: t('ai.title'), certificate: t('certAI.title'),
  }
  return (key: string) => key.startsWith('service/') ? key.slice(8) : labels[key]
}

export function hasRecords(day: DayStats) {
  return !!(day.inspections || day.check || kinds.some(k => day.transitions[k] > 0))
}

export function reportBlocks(data: Daily, t: TFunction, language: string): Block[] {
  const label = metricLabels(t)
  const time = (ts: number) => new Date(ts * 1000).toLocaleString(language)
  const totals = kinds.map(kind => [t('alerts.' + kind), String(Object.values(data.changes).reduce((n, c) => n + c[kind], 0))])
  const blocks: Block[] = [{
    title: t(data.period ? 'reports.summary' : 'daily.summary'),
    rows: [[t('historyAI.title'), String(data.inspections)], ...totals, [t('daily.pending'), String(data.pending.length)]],
    note: data.latest_check ? t('alerts.last') + ' · ' + time(data.latest_check) : undefined,
  }]
  const changes = Object.entries(data.changes).sort((a, b) => b[1].fired - a[1].fired)
  if (data.period && data.days) {
    const covered = data.days.filter(hasRecords).length
    blocks[0].rows.push([t('reports.coverage'), covered + ' / ' + data.days.length])
    const repeats = changes.filter(([, c]) => c.fired >= 2)
    if (repeats.length) blocks.push({
      title: 'E2 · ' + t('reports.repeated'),
      rows: repeats.map(([key, c]) => [label(key), t('alerts.fired') + ' ' + c.fired, t(adviceKey({ key, kind: 'fired' }))]),
      note: t('incident.repeated'),
    })
  }
  const metrics = Object.entries(data.metrics)
  blocks.push({
    title: 'E1 · ' + t('historyAI.trend'),
    rows: metrics.map(([key, v]) => [
      label(key), v.count > 1 ? v.first + '% → ' + v.last + '%' : v.first + '%',
      t('daily.peak') + ' ' + v.peak + '% · ' + t('daily.samples') + ' ' + v.count,
    ]),
    note: metrics.length ? t('daily.order') : t(data.period ? 'incident.noMetrics' : 'daily.noMetrics'),
  })
  if (Object.keys(data.findings).length) blocks.push({
    title: t('daily.findings'),
    rows: Object.entries(data.findings).map(([key, n]) => [label(key), n + ' / ' + data.inspections]),
  })
  if (changes.length) blocks.push({
    title: 'E2 · ' + t('alerts.events'),
    rows: changes.map(([key, c]) => [label(key),
      kinds.filter(k => c[k]).map(k => t('alerts.' + k) + ' ' + c[k]).join(' · ')]),
  })
  if (data.pending.length) blocks.push({
    title: 'E3 · ' + t('daily.pending'),
    rows: data.pending.map(event => {
      const unit = event.key === 'days' ? t('alerts.days') : event.key === 'http502' ? '' : '%'
      const reading = event.key.startsWith('service/') ? t('inspection.failed') : event.value + unit
      return [label(event.key), time(event.at) + ' · ' + reading, t(adviceKey(event))]
    }),
    note: t('daily.cutoff'),
  })
  if (data.period && data.days) {
    const suggestions = metrics.filter(([, m]) => m.peak >= 90).map(([key, m]) =>
      [label(key), t('daily.peak') + ' ' + m.peak + '%', t('health.' + key)])
    if (data.days.some(d => !Object.keys(d.peaks).length)) {
      suggestions.push([t('historyAI.title'), '', t('incident.baseline')])
    }
    if (suggestions.length) blocks.push({ title: t('incident.plan'), rows: suggestions })
  }
  return blocks
}

export function dayDetails(days: DayStats[], dates: string[], t: TFunction): Block {
  const label = metricLabels(t)
  return {
    title: t('reports.byDay'),
    rows: days.map((d, i) => {
      if (!hasRecords(d)) return [dates[i], '—']
      const summary = [
        t('historyAI.title') + ' ' + d.inspections,
        ...kinds.map(k => t('alerts.' + k) + ' ' + d.transitions[k]),
      ]
      if (d.check) summary.push(t('alerts.last'))
      const peaks = Object.entries(d.peaks).map(([key, value]) => label(key) + ' ' + value + '%')
      return [dates[i], summary.join(' · '), peaks.length ? t('daily.peak') + ' · ' + peaks.join(' / ') : t('incident.noMetrics')]
    }),
    note: t('reports.gaps'),
  }
}

export function chartValues(days: DayStats[], metric: string) {
  return days.map(d => metric === 'fired' ? (hasRecords(d) ? d.transitions.fired : null) : d.peaks[metric] ?? null)
}

function PeriodChart({ days, metrics, detail }: { days: DayStats[]; metrics: string[]; detail: Block }) {
  const { t } = useTranslation()
  const [choice, setChoice] = useState('')
  const [selected, setSelected] = useState<number | null>(null)
  const options = [...metrics, 'fired']
  const metric = options.includes(choice) ? choice : options[0]
  const values = chartValues(days, metric)
  const max = metric === 'fired' ? Math.max(1, ...values.map(n => n ?? 0)) : 100
  const label = metricLabels(t)
  const name = (key: string) => key === 'fired' ? t('alerts.fired') : label(key) + ' · ' + t('daily.peak')
  const latest = values.findLastIndex(n => n != null)
  const current = selected ?? (latest < 0 ? days.length - 1 : latest)
  const [date, counts, peaks] = detail.rows[current]
  const display = (v: number | null) => v === null ? '—' : String(v) + (metric === 'fired' ? '' : '%')
  return <section className="period-chart">
    <div className="alert-line">
      <strong>{detail.title}</strong>
      <select className="site-logs-select" aria-label={detail.title} value={metric}
        onChange={e => { setChoice(e.target.value); setSelected(null) }}>
        {options.map(key => <option key={key} value={key}>{name(key)}</option>)}
      </select>
    </div>
    <div className="period-bars" dir="ltr">
      {values.map((v, index) => {
        const hint = [detail.rows[index][0], name(metric), display(v)].join(' · ')
        return <button key={index} title={hint} aria-label={hint} aria-pressed={index === current}
          onClick={() => setSelected(index)}>{v === null ? '–' :
            <span style={{ height: v * 100 / max + '%' }} data-alert={metric === 'fired' && v > 0} />}</button>
      })}
    </div>
    <div className="period-axis" dir="ltr">
      <small>{detail.rows[0][0]}</small><small>{detail.rows[days.length - 1][0]}</small>
    </div>
    <div className="period-detail" aria-live="polite">
      <strong><bdi>{date}</bdi> · {name(metric)} · {display(values[current])}</strong>
      <small>{counts}</small>{peaks && <small>{peaks}</small>}
    </div>
    <small>{detail.note}</small>
  </section>
}

export function dailyText(title: string, blocks: Block[], notes: string[], answer: Explanation | null, model: string) {
  const sections = blocks.map(b => [b.title, ...b.rows.map(row => row.filter(Boolean).join(' · ')), b.note].filter(Boolean).join('\n'))
  if (answer) sections.push([model + ' · ' + answer.sources.join(' / '), answer.hypothesis, answer.missing, answer.check].join('\n'))
  return [title, ...notes, ...sections].join('\n\n') + '\n'
}

type ViewProps = { data: Daily; date: string; dates?: string[]; site: boolean; answer: Explanation | null; model: string }

function dateRange(dates: string[]) {
  return dates.length > 1 ? dates[0] + ' – ' + dates[dates.length - 1] : dates[0]
}

export function DailyView({ data, date, dates = [date], site, answer, model }: ViewProps) {
  const { t, i18n } = useTranslation()
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState('')
  const blocks = reportBlocks(data, t, i18n.language)
  const detail = data.period && data.days?.length === dates.length ? dayDetails(data.days, dates, t) : null
  const notes = [t(data.period ? 'reports.scope' : 'daily.scope')]
  if (data.history_unavailable) notes.push(t('historyAI.error'))
  const hasData = canExplain(data) || !!data.inspections || !!data.latest_check
  const title = [t(data.period ? 'reports.' + data.period : 'daily.title'), dateRange(dates),
    Intl.DateTimeFormat().resolvedOptions().timeZone, t(site ? 'daily.site' : 'daily.host')].join(' · ')
  useEffect(() => setStatus(''), [data, answer])

  async function save() {
    setSaving(true)
    setStatus('')
    try {
      const content = dailyText(title, detail ? [...blocks, detail] : blocks, notes, answer, model)
      const saved = await invoke<boolean>('ai_daily_export', { date: dates[0], period: data.period ?? null, content })
      if (saved) setStatus(data.period ? 'reports.saved' : 'daily.saved')
    } catch {
      setStatus('daily.error')
    } finally {
      setSaving(false)
    }
  }

  return <>
    {notes.map((note, i) => <small key={i} role={i ? 'alert' : undefined}>{note}</small>)}
    {hasData ? <>
      <div className="alert-line">
        <button className="daily-export" disabled={saving} onClick={save}>↓ {t('daily.export')}</button>
        {status && <small role="status">{t(status)}</small>}
      </div>
      {detail && data.days && <PeriodChart days={data.days} detail={detail} metrics={Object.keys(data.metrics)} />}
      {blocks.map((b, i) => <section key={i} className={i === 0 ? 'diag-summary daily-summary' : 'daily-block'}>
        <strong>{b.title}</strong>
        <div className="daily-rows">
          {b.rows.map(([key, value, note], j) => <div key={j}>
            <div className="alert-line"><span>{key}</span><b dir="auto">{value}</b></div>
            {note && <small>{note}</small>}
          </div>)}
        </div>
        {b.note && <small>{b.note}</small>}
      </section>)}
    </> : <p>{t(data.period ? 'reports.empty' : 'daily.empty')}</p>}
  </>
}

type Props = { sessionId: string; domain: string; onBack: () => void }

export default function DailyReport({ sessionId, domain, onBack }: Props) {
  const { t } = useTranslation()
  const [date, setDate] = useState(() => localDate())
  const [period, setPeriod] = useState<Period>('day')
  const [revision, setRevision] = useState(0)
  const main = useRef<HTMLElement>(null)
  const today = localDate()
  const range = useMemo(() => periodWindow(date, period, today), [date, period, today])
  const source = useMemo(() => range && { command: 'ai_daily_report' as const, args: range.args }, [range])
  useEffect(() => { main.current?.closest('dialog')?.scrollTo(0, 0) }, [])
  return <main className="daily-report" ref={main}>
    <div className="alert-line">
      <button onClick={onBack}>‹ {t('common.back')}</button>
      <h2>{t('reports.title')}</h2>
    </div>
    <div className="report-periods">
      {(['day', 'week', 'month'] as const).map(key => <button key={key} aria-pressed={period === key}
        onClick={() => setPeriod(key)}>{t(key === 'day' ? 'daily.title' : 'reports.' + key)}</button>)}
    </div>
    <div className="daily-controls">
      <button aria-label={t('reports.previous')} disabled={!range?.previous} onClick={() => range?.previous && setDate(range.previous)}>‹</button>
      <input aria-label={t('daily.date')} type="date" min="1970-01-02" max={today} value={date} onChange={e => setDate(e.target.value)} />
      <button aria-label={t('reports.next')} disabled={!range?.next} onClick={() => range?.next && setDate(range.next)}>›</button>
      <button onClick={() => setRevision(v => v + 1)}>{t('common.refresh')}</button>
    </div>
    {range && <small><bdi>{dateRange(range.dates)}</bdi> · {Intl.DateTimeFormat().resolvedOptions().timeZone}</small>}
    {source && range ?
      <StoredAnalysis<Daily> key={[period, date, revision, today].join('/')} sessionId={sessionId} domain={domain} source={source} canExplain={canExplain}>
        {(data, answer, model) => <DailyView data={data} date={date} dates={range.dates} site={!!domain} answer={answer} model={model} />}
      </StoredAnalysis> : <p role="alert">{t('daily.date')}</p>}
  </main>
}
