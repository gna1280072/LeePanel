import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { adviceKey, type Change } from './AlertAnalysis'
import StoredAnalysis from './StoredAnalysis'
import { CaseMatches } from './Knowledge'

type Sample = {
  at: number
  check: boolean
  readings: Record<string, number>
  attention: ('resources' | 'services' | 'site' | 'certificate')[]
}
export type Review = {
  event: Change
  pair: Change | null
  active: boolean
  start: number
  end: number
  changes: Change[]
  samples: Sample[]
  history_unavailable: boolean
}

type Display = {
  label: (key: string) => string
  format: (key: string, value: number) => string
}

type Item = { source: 'E1' | 'E2'; row: Change } | { source: 'E3'; row: Sample }

export function timeline(data: Review) {
  const primary = data.pair ? [data.event, data.pair] : [data.event]
  if (data.event.kind !== 'fired') primary.reverse()
  const items: Item[] = [
    ...primary.map(row => ({ source: 'E1' as const, row })),
    ...data.changes.map(row => ({ source: 'E2' as const, row })),
    ...data.samples.map(row => ({ source: 'E3' as const, row })),
  ]
  return items.sort((a, b) => a.row.at - b.row.at)
}

export function resourceChanges(samples: Sample[]) {
  return ['cpu', 'memory', 'root', 'inode', 'swap'].flatMap(key => {
    const values = samples.map(s => s.readings[key]).filter(v => v != null)
    if (!values.length) return []
    return [{ key, first: values[0], last: values[values.length - 1], peak: Math.max(...values), count: values.length }]
  })
}

export function IncidentView({ data, label, format }: Display & { data: Review }) {
  const { t, i18n } = useTranslation()
  const stamp = (at: number) => new Date(at * 1000).toLocaleString(i18n.language)
  const { event, pair, changes, samples } = data
  const closing = event.kind === 'fired' ? pair : event
  const metrics = resourceChanges(samples)
  const entries = timeline(data)
  const repeated = entries.filter(({ row }) => 'kind' in row && row.key === event.key && row.kind === 'fired').length > 1
  const [filter, setFilter] = useState('all')
  const areas = { resources: t('health.title'), services: t('inspection.services'), site: t('ai.title'), certificate: t('certAI.title') }
  const status = data.active ? 'alerts.active' : closing ? 'alerts.' + closing.kind : 'ai.unknown'
  const counts = { all: entries.length, E1: pair ? 2 : 1, E2: changes.length, E3: samples.length }
  return <>
    <section className="diag-summary">
      <div className="alert-line"><h2>{label(event.key)}</h2><strong>{t(status)}</strong></div>
      <strong>E1 · {t('alerts.' + event.kind)} · {format(event.key, event.value)}</strong>
      <small>{stamp(event.at)}</small>
      {pair && <div className="alert-line">
        <span>{t('alerts.' + pair.kind)} · {format(pair.key, pair.value)}</span><small>{stamp(pair.at)}</small>
      </div>}
      {!pair && !data.active && <small>{t('incident.unpaired')}</small>}
      <small>{t('incident.window')}</small>
      <small>{stamp(data.start)} – {stamp(data.end)}</small>
    </section>
    <section>
      <strong>{t('incident.plan')}</strong>
      <ul className="resource-advice">
        <li>{t(adviceKey({ ...event, kind: 'fired' }))}</li>
        {closing && <li>{t(adviceKey(closing))}</li>}
        {repeated && <li>{t('incident.repeated')}</li>}
        {!samples.some(s => !s.check) && <li>{t('incident.baseline')}</li>}
      </ul>
    </section>
    <section>
      <strong>E3 · {t('historyAI.trend')}</strong>
      {data.history_unavailable && <p role="alert">{t('historyAI.error')}</p>}
      {!metrics.length && <small>{t('incident.noMetrics')}</small>}
      {metrics.map(({ key, first, last, peak, count }) => <div key={key} className="alert-line">
        <span>{label(key)}</span>
        <bdi>{first}%{count > 1 && ' → ' + last + '%'}</bdi>
        <small>{t('daily.peak')} {peak}% · {t('daily.samples')} {count}</small>
      </div>)}
      {!!metrics.length && <small>{t('daily.order')}</small>}
    </section>
    <section>
      <div className="alert-line"><strong>{t('incident.timeline')}</strong>
        <select className="site-logs-select" aria-label={t('incident.timeline')} value={filter}
          onChange={e => setFilter(e.target.value)}>
          {Object.entries(counts).map(([key, n]) =>
            <option key={key} value={key}>{key === 'all' ? t('alerts.all') : key} ({n})</option>)}
        </select>
      </div>
      <small>{t('incident.sources')}</small>
      <ol className="incident-list" aria-live="polite">
        {entries.map(({ source, row }, i) => {
          if (filter !== 'all' && source !== filter) return null
          return <li key={i} data-kind={'kind' in row ? row.kind : 'sample'} data-primary={source === 'E1'}>
            <small>{source} · {stamp(row.at)}</small>
            {'kind' in row ? <>
              <div className="alert-line"><strong>{label(row.key)} · {t('alerts.' + row.kind)}</strong>
                <bdi>{format(row.key, row.value)}</bdi></div>
              {!row.key.startsWith('service/') && <small>
                {t('alerts.rules')} {row.key === 'days' ? '≤' : '≥'} {format(row.key, row.limit)}
              </small>}
            </> : <>
              <strong>{t(row.check ? 'alerts.last' : 'inspection.title')}</strong>
              {!!row.attention.length && <span>{t('inspection.attention')} · {row.attention.map(k => areas[k]).join(' / ')}</span>}
              <small>{Object.entries(row.readings).map(([k, v]) => label(k) + ' ' + format(k, v)).join(' · ') || t('inspection.incomplete')}</small>
            </>}
          </li>
        })}
      </ol>
      {filter === 'E2' && !changes.length && <small>{t('common.noData')}</small>}
      {filter === 'E3' && !samples.length && <small>{t('common.noData')}</small>}
    </section>
    <small>{t('daily.scope')}</small>
    <small>{t('alertAI.local')}</small>
  </>
}

type Props = Display & { sessionId: string; domain: string; event: Change; onBack: () => void }

export default function IncidentReview({ sessionId, domain, event, onBack, ...display }: Props) {
  const { t } = useTranslation()
  const main = useRef<HTMLElement>(null)
  const [revision, setRevision] = useState(0)
  const [selected, choose] = useState<string | null>(null)
  const source = useMemo(() => ({ command: 'ai_incident_review' as const, args: { event } }), [event])
  useEffect(() => { main.current?.closest('dialog')?.scrollTo(0, 0) }, [revision])
  return <main ref={main} className="incident-review">
    <div className="alert-line">
      <button onClick={onBack}>‹ {t('common.back')}</button>
      <h2>{t('incident.title')}</h2>
      <button onClick={() => { choose(null); setRevision(v => v + 1) }}>{t('common.refresh')}</button>
    </div>
    <StoredAnalysis<Review> key={revision} sessionId={sessionId} domain={domain} source={source} caseRevision={selected}>
      {(data, _answer, _model, locked) => <>
        <IncidentView data={data} {...display} />
        <CaseMatches sessionId={sessionId} domain={domain} event={data.event} {...display}
          review={{ anchor: data.pair?.kind === 'fired' ? data.pair : data.event, selected, choose, locked }} />
      </>}
    </StoredAnalysis>
  </main>
}
