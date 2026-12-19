import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { useTranslation } from 'react-i18next'
import { useAlertDisplay, type AlertView, type Journal } from './AlertCenter'
import { incompleteResources, meters, type Snapshot } from './fleet'
import { useMeterLabels } from './FleetRisk'
import Inspection, { type InspectionData, type Snapshot as Report } from './Inspection'
import { parseHistory } from './inspectionTrends'
import { GuideDrawer, type Symptom } from './Troubleshoot'
import './Workbench.css'

type Props = {
  sessionId: string
  name: string
  alertRevision: number
  onChat: () => void
  onView: (domain: string, view: AlertView) => void
}

// Keep the host sample independent of local scope changes and scheduler updates.
// Null indicates failure, undefined indicates a pending request.
function useRead<T>(read: (sessionId: string, domain: string) => Promise<T>, sessionId: string, domain: string, revision: number) {
  const [value, setValue] = useState<T | null>()
  useEffect(() => {
    let active = true
    setValue(undefined)
    queueMicrotask(() => {
      if (!active) return
      read(sessionId, domain).then(data => {
        if (active) setValue(data)
      }).catch(() => {
        if (active) setValue(null)
      })
    })
    return () => { active = false }
  }, [read, sessionId, domain, revision])
  return value
}

const sample = (sessionId: string) => invoke<Snapshot>('ai_server_overview', { sessionId, cacheForComparison: false })
const journal = (sessionId: string, domain: string) => invoke<Journal>('ai_alert_state', { sessionId, domain })
const history = (sessionId: string, domain: string) => invoke('ai_history', { sessionId, domain }).then(parseHistory)

export function symptomFor(key: string): Symptom {
  if (key === 'days') return 'tls_warning'
  if (key === 'http502') return 'http502'
  if (key.startsWith('service/')) return 'service_failure'
  return 'slow_host'
}

export function resourceStatus(data: Snapshot | null | undefined) {
  if (data === undefined) return 'common.loading'
  const r = data?.resources
  if (!r) return 'ai.failed'
  if (r.alerts.length) return 'fleet.high'
  if (incompleteResources(data)) return 'inspection.incomplete'
  return 'fleet.below'
}

function Health({ data }: { data: Snapshot | null | undefined }) {
  const { t, i18n } = useTranslation()
  const labels = useMeterLabels()
  const r = data?.resources
  const status = resourceStatus(data)
  return <section className="wb-card wb-health">
    <div className="wb-line" aria-live="polite">
      <h3>{t('workbench.resources')}</h3>
      <span className="wb-status" data-good={status === 'fleet.below'} data-warn={!!r?.alerts.length}>
        {t(status)}{r?.alerts.length ? ' · ' + r.alerts.map(k => labels[k]).join(' / ') : ''}
      </span>
      {data?.captured && <small>{new Date(data.captured * 1000).toLocaleString(i18n.language)}</small>}
    </div>
    <div className="wb-meters">
      {meters.map(k => {
        const value = r?.[`${k}_pct`]
        const disabled = k === 'swap' && r?.swap_disabled
        const limit = data?.limits[k]
        return <div key={k} data-warn={r?.alerts.includes(k)}>
          <span>{labels[k]}</span>
          <b>{disabled ? t('common.disabled') : value == null ? '—' : value + '%'}</b>
          <div className="wb-track" aria-hidden="true">
            {value != null && <i style={{ width: value + '%' }} />}
            {!disabled && limit != null && <em style={{ insetInlineStart: limit + '%' }} />}
          </div>
          <small>{!disabled && limit != null && t('alerts.rules') + ' ≥ ' + limit + '%'}</small>
        </div>
      })}
    </div>
    <div className="wb-line">
      <small data-warn={r?.alerts.includes('load')}>{labels.load} · <bdi>{r?.load?.join(' / ') ?? '—'}</bdi>
        {r?.cores != null && ' · ' + r.cores + ' ' + t('dashboard.cores')}</small>
      <small>{t(data?.alerts === null ? 'fleet.defaultLimits' : 'workbench.sample')}</small>
    </div>
  </section>
}

type Launch = { view: (view: AlertView) => void; guide: (symptom: Symptom) => void }

function Pending({ data, view, guide }: Launch & { data: Journal | null | undefined }) {
  const { t } = useTranslation()
  const { stamp, label, format } = useAlertDisplay()
  const active = Object.values(data?.active ?? {}).sort((a, b) => b.at - a.at)
  return <section className="wb-card">
    <div className="wb-line">
      <h3>{t('workbench.pending')}</h3>
      <b className="wb-count" data-warn={active.length > 0}>{data && (data.captured || active.length) ? active.length : '—'}</b>
    </div>
    {data == null ? <small role="status">{t(data === null ? 'alerts.error' : 'common.loading')}</small> : <>
      <small>{data.captured ? t('alerts.last') + ' · ' + stamp(data.captured) : t('alerts.notChecked')}</small>
      {data.incomplete && <small>{t('alerts.incomplete')}</small>}
      {!data.incomplete && !active.length && data.captured != null && <p>{t('workbench.noPending')}</p>}
      {active.map(event => <article key={event.key} className="wb-item">
        <div className="wb-line"><strong>{label(event.key)}</strong>
          <bdi>{t('alerts.readings')} · {format(event.key, data.readings[event.key])}</bdi></div>
        <small>{t('alerts.fired')} · {stamp(event.at)} · {format(event.key, event.value)}</small>
        <div className="wb-links">
          <button onClick={() => view({ event, review: false })}>{t('alertAI.title')} ›</button>
          <button onClick={() => guide(symptomFor(event.key))}>{t('guide.title')} ›</button>
        </div>
      </article>)}
    </>}
  </section>
}

const kinds = ['fired', 'recovered', 'adjusted'] as const

function Events({ data, view }: Pick<Launch, 'view'> & { data: Journal | null | undefined }) {
  const { t } = useTranslation()
  const { stamp, label, format } = useAlertDisplay()
  const [filter, setFilter] = useState('all')
  const [expanded, setExpanded] = useState(false)
  const events = (data?.events ?? []).filter(e => filter === 'all' || e.kind === filter)
  return <section className="wb-card wb-events">
    <div className="wb-line">
      <h3>{t('alerts.events')}{data && ' · ' + events.length}</h3>
      <select aria-label={t('alerts.events')} value={filter} onChange={e => { setFilter(e.target.value); setExpanded(false) }}>
        <option value="all">{t('alerts.all')}</option>
        {kinds.map(k => <option key={k} value={k}>{t('alerts.' + k)}</option>)}
      </select>
    </div>
    {data == null ? <small>{t(data === null ? 'alerts.error' : 'common.loading')}</small> :
      !events.length ? <small>{t('common.noData')}</small> : <>
        {events.slice(0, expanded ? events.length : 5).map((event, i) => <div className="wb-event" key={i}>
          <span className="wb-kind" data-kind={event.kind}>{t('alerts.' + event.kind)}</span>
          <strong>{label(event.key)}</strong>
          <bdi>{format(event.key, event.value)}</bdi>
          <small>{stamp(event.at)}</small>
          <button className="wb-link" onClick={() => view({ event, review: true })}>{t('incident.title')} ›</button>
        </div>)}
        {events.length > 5 && <button className="wb-button" onClick={() => setExpanded(!expanded)}>
          {t(expanded ? 'common.back' : 'alerts.all')}
        </button>}
      </>}
  </section>
}

const areas: Record<keyof InspectionData, string> = {
  resources: 'health.title', services: 'inspection.services', site: 'ai.title', certificate: 'certAI.title',
}

export function LatestInspection({ rows }: { rows: Report[] | null | undefined }) {
  const { t, i18n } = useTranslation()
  if (!rows?.length) return <small role="status">
    {t(rows === undefined ? 'common.loading' : rows === null ? 'historyAI.error' : 'historyAI.empty')}
  </small>
  const { captured, evidence } = rows[0]
  return <>
    <small>{new Date(captured * 1000).toLocaleString(i18n.language)} · {t('daily.samples')} {rows.length}</small>
    {(Object.keys(areas) as (keyof InspectionData)[]).map(k => <div key={k} className="wb-line wb-area">
      <span>{t(areas[k])}</span>
      <strong data-good={evidence[k].state === 'normal'} data-warn={evidence[k].state === 'attention'}>
        {t('inspection.' + evidence[k].state)}
      </strong>
    </div>)}
  </>
}

function Records({ sessionId, name, domain, revision, alertRevision, onView, guide }: Omit<Props, 'onChat'> & {
  domain: string; revision: number; guide: Launch['guide']
}) {
  const { t } = useTranslation()
  const [saved, setSaved] = useState(0)
  const data = useRead(journal, sessionId, domain, revision + alertRevision)
  const rows = useRead(history, sessionId, domain, revision + saved)
  const view = (target: AlertView) => onView(domain, target)
  const inspection = { sessionId, domain, name: domain ? name + ' · ' + domain : name, onHistoryChange: () => setSaved(n => n + 1) }
  return <>
    <div className="wb-line wb-actions">
      <h3>{domain ? t('daily.site') + ' · ' + domain : t('daily.host')}</h3>
      <Inspection {...inspection} />
      <button className="wb-button" onClick={() => view('daily')}>{t('reports.title')}</button>
      <button className="wb-button" onClick={() => view('knowledge')}>{t('knowledge.title')}</button>
    </div>
    <div className="wb-grid">
      <Pending data={data} view={view} guide={guide} />
      <section className="wb-card wb-inspection">
        <div className="wb-line">
          <h3>{t('workbench.latest')}</h3>
          <Inspection {...inspection} startInHistory />
        </div>
        <LatestInspection rows={rows} />
      </section>
    </div>
    <Events data={data} view={view} />
  </>
}

export default function Workbench({ onChat, ...props }: Props) {
  const { t } = useTranslation()
  const [revision, setRevision] = useState(0)
  const [draft, setDraft] = useState('')
  const [domain, setDomain] = useState('')
  const [invalid, setInvalid] = useState(false)
  const [symptom, setSymptom] = useState<Symptom | null>(null)
  const data = useRead(sample, props.sessionId, '', revision)
  const site = draft.trim().toLowerCase()
  return <div className="ops-workbench">
    <div className="wb-line wb-heading">
      <div><h2>{t('workbench.title')}</h2><small><bdi>{props.name}</bdi></small></div>
      <button className="wb-button" disabled={data === undefined} onClick={() => setRevision(n => n + 1)}>
        ↻ {t(data === undefined ? 'common.refreshing' : 'common.refresh')}
      </button>
      <button className="wb-button" onClick={onChat}>✦ {t('chat.title')}</button>
      <button className="wb-button wb-primary" onClick={() => setSymptom(domain ? 'site_down' : 'slow_host')}>{t('guide.title')}</button>
    </div>
    <Health data={data} />
    <form className="wb-scope" autoComplete="off" onSubmit={e => {
      e.preventDefault()
      if (site && (!/^[a-z0-9_-][a-z0-9._-]*$/.test(site) || site.endsWith('.') || site.length > 253)) {
        setInvalid(true)
        return
      }
      setDomain(site)
      setDraft(site)
      setInvalid(false)
    }}>
      <label>{t('workbench.scope')}
        <input dir="ltr" value={draft} placeholder="example.com" maxLength={253} onChange={e => {
          setDraft(e.target.value)
          setInvalid(false)
        }} />
      </label>
      <button type="submit" className="wb-button" disabled={site === domain}>{t('alerts.load')}</button>
      {domain && <button type="button" className="wb-link" onClick={() => {
        setDraft(''); setDomain(''); setInvalid(false)
      }}>{t('daily.host')}</button>}
      {invalid && <small role="alert">{t('chat.unsupported')}</small>}
    </form>
    <Records key={domain} {...props} domain={domain} revision={revision} guide={setSymptom} />
    {symptom && <GuideDrawer sessionId={props.sessionId} name={props.name} initial={symptom} siteName={domain} close={() => setSymptom(null)} />}
  </div>
}
