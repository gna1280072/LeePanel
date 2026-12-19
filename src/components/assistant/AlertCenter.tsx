import { useEffect, useImperativeHandle, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { useTranslation } from 'react-i18next'
import AlertAnalysis, { type Change } from './AlertAnalysis'
import DailyReport from './DailyReport'
import IncidentReview from './IncidentReview'
import Knowledge from './Knowledge'
import './SiteDiagnosis.css'
import './AlertCenter.css'

export type AlertView = 'daily' | 'knowledge' | { event: Change; review: boolean }
export type AlertHandle = { show: (domain: string, view: AlertView) => void }
type Props = {
  sessionId: string; name: string; current: boolean; notify?: (message: string) => void
  ref?: React.Ref<AlertHandle>
  onChecked?: () => void
}
export type Journal = {
  captured: number | null
  limits: Limits
  events: Change[]
  active: Record<string, Change>
  readings: Record<string, number>
  incomplete: boolean
}
const maximum = { cpu: 100, memory: 100, root: 100, inode: 100, swap: 100, http502: 200, days: 365 }
type Metric = keyof typeof maximum
type Limits = Record<Metric, number>
const metrics = Object.keys(maximum) as Metric[]

export function validLimits(limits: Limits) {
  return metrics.every(m => Number.isInteger(limits[m]) && limits[m] >= 1 && limits[m] <= maximum[m])
}

export function useAlertDisplay() {
  const { t, i18n } = useTranslation()
  const labels = {
    cpu: t('monitor.cpu'), memory: t('monitor.memory'), swap: t('monitor.swap'),
    root: t('dashboard.disk') + ' /', inode: 'Inode /', http502: 'HTTP 502', days: t('certAI.title'),
  }
  const label = (key: string) => key.startsWith('service/') ? key.slice(8) : labels[key as Metric]
  const stamp = (at: number) => new Date(at * 1000).toLocaleString(i18n.language)
  const unit = (key: string) => key === 'days' ? t('alerts.days') : key === 'http502' ? '' : '%'
  const format = (key: string, value?: number) => {
    if (value == null) return t('ai.unknown')
    if (key.startsWith('service/')) return t(value ? 'inspection.failed' : 'ai.active')
    return value + unit(key)
  }
  return { label, stamp, unit, format }
}

export default function AlertCenter({ sessionId, name, current, notify, ref, onChecked }: Props) {
  const { t, i18n } = useTranslation()
  const [open, setOpen] = useState(false)
  const [domain, setDomain] = useState('')
  const [draft, setDraft] = useState('')
  const [journal, setJournal] = useState<Journal | null>(null)
  const [limits, setLimits] = useState<Limits | null>(null)
  const [minutes, setMinutes] = useState(5)
  const [running, setRunning] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [due, setDue] = useState<number | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [view, setView] = useState<AlertView | null>(null)
  const [directDomain, setDirectDomain] = useState<string | null>(null)
  const viewDomain = directDomain ?? domain
  const dialog = useRef<HTMLDialogElement>(null)
  const sequence = useRef(0)
  const visible = useRef(current)
  visible.current = current
  const inFlight = useRef(false)
  const lastFailure = useRef('')
  const changed = draft.trim() !== domain
  const active = Object.values(journal?.active ?? {})
  const { label, stamp, unit, format } = useAlertDisplay()
  // Opening a report from the workbench must leave the scheduler's scope,
  // unsaved thresholds and next check unchanged.
  useImperativeHandle(ref, () => ({
    show(site, target) {
      if (!current) return
      setDirectDomain(site)
      setView(target)
      setOpen(true)
    },
  }), [current])
  const back = () => directDomain === null ? setView(null) : setOpen(false)

  useEffect(() => {
    const unlisten = listen<{ sessionId: string }>('ssh-disconnected', event => {
      if (event.payload.sessionId !== sessionId) return
      sequence.current++
      inFlight.current = false
      setRunning(false)
      setBusy(false)
      setOpen(false)
      setJournal(null)
      setError('')
      setDue(null)
      setDraft('')
      setDomain('')
    })
    return () => {
      sequence.current++
      void unlisten.then(fn => fn())
    }
  }, [sessionId])

  useEffect(() => {
    if (!current) setOpen(false)
    if (!open || !current) { setView(null); setDirectDomain(null); return }
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [open, current])

  async function load(site: string) {
    if (inFlight.current || !current) return
    const id = ++sequence.current
    inFlight.current = true
    setBusy(true)
    setDomain(site)
    setDraft(site)
    setJournal(null)
    setLimits(null)
    setExpanded(false)
    setError('')
    lastFailure.current = ''
    try {
      const data = await invoke<Journal>('ai_alert_state', { sessionId, domain: site })
      if (sequence.current !== id) return
      setJournal(data)
      setLimits(data.limits)
    } catch (reason) {
      if (sequence.current === id) setError(reason === 'unsupported' ? 'chat.unsupported' : 'alerts.error')
    } finally {
      if (sequence.current === id) { inFlight.current = false; setBusy(false) }
    }
  }

  async function check() {
    if (!visible.current || inFlight.current || !limits || changed || !validLimits(limits)) return
    const id = ++sequence.current
    inFlight.current = true
    setBusy(true)
    setError('')
    try {
      const result = await invoke<{ state: Journal; changes: number }>('ai_alert_check', { sessionId, domain, limits })
      if (sequence.current !== id) return
      setJournal(result.state)
      onChecked?.()
      lastFailure.current = ''
      if (result.changes && visible.current) {
        const events = result.state.events.slice(0, result.changes)
        const text = events.slice(0, 3).map(e => t('alerts.' + e.kind) + ' · ' + label(e.key)).join(' / ')
        notify?.(name + ' · ' + text + (events.length > 3 ? ' +' + (events.length - 3) : ''))
      }
    } catch (reason) {
      if (sequence.current !== id) return
      const key = reason === 'expired' ? 'common.connectionLost' : reason === 'failed' ? 'ai.failed' : 'alerts.error'
      setError(key)
      if (key !== lastFailure.current && visible.current) notify?.(name + ' · ' + t(key))
      lastFailure.current = key
      if (reason === 'expired') setRunning(false)
    } finally {
      if (sequence.current === id) {
        inFlight.current = false
        setBusy(false)
        setDue(Date.now() + minutes * 60000)
      }
    }
  }

  // Schedule only after a check settles. No catch-up loop after a suspended tab.
  const latest = useRef(check)
  latest.current = check
  useEffect(() => {
    if (!current || !running || busy || !due) return
    const timer = window.setTimeout(() => void latest.current(), Math.max(0, due - Date.now()))
    return () => window.clearTimeout(timer)
  }, [current, running, busy, due])

  function row(event: Change, live: boolean) {
    const { key, at, value, limit, kind } = event
    const reading = live ? journal?.readings[key] : value
    return <div className="alert-event" data-kind={kind}>
      <div><strong>{label(key)}</strong><b>{live ? format(key, reading) : t('alerts.' + kind)}</b></div>
      <small>{stamp(at)} · {format(key, value)}
        {!key.startsWith('service/') && ' · ' + t('alerts.rules') + (key === 'days' ? ' ≤ ' : ' ≥ ') + format(key, limit)}
      </small>
      <div className="alert-links">
        <button className="alert-analyze" onClick={() => setView({ event, review: false })}
          aria-label={t('alertAI.title') + ' · ' + label(key) + ' · ' + stamp(at)}>{t('alertAI.title')} ›</button>
        <button className="alert-analyze incident-entry" onClick={() => setView({ event, review: true })}
          aria-label={t('incident.title') + ' · ' + label(key) + ' · ' + stamp(at)}>{t('incident.title')} ›</button>
      </div>
    </div>
  }

  return <>
    <button className="sp-nav-item alert-entry" onClick={() => {
      if (!current) return
      setOpen(true)
      if (!journal) void load(domain)
    }}>
      <span className="sp-nav-icon">🔔</span><span className="sp-nav-label">{t('alerts.title')}</span>
      {(error || active.length > 0 || running) && <b data-warning={!!error || !!active.length}>{error ? '!' : active.length || '●'}</b>}
    </button>
    {open && current && <dialog className="site-diagnosis alert-center" ref={dialog} onCancel={() => setOpen(false)} aria-label={t('alerts.title')}>
      <header>
        <div><h2>{t('alerts.title')}</h2><bdi>{name}{viewDomain && ' · ' + viewDomain}</bdi></div>
        <button aria-label={t('common.close')} onClick={() => setOpen(false)}>×</button>
      </header>
      {view === 'knowledge' ? <Knowledge sessionId={sessionId} domain={viewDomain} label={label} format={format} onBack={back} /> :
        view === 'daily' ? <DailyReport sessionId={sessionId} domain={viewDomain} onBack={back} /> :
        view?.review ? <IncidentReview sessionId={sessionId} domain={viewDomain} event={view.event}
          label={label} format={format} onBack={back} /> :
        view ? <AlertAnalysis sessionId={sessionId} domain={viewDomain} event={view.event}
          label={label(view.event.key)} format={v => format(view.event.key, v)} onBack={back} /> : <main>
        <p>{t('alerts.hint')}</p>
        <div className="alert-target">
          <label>{t('inspection.domain')}
            <input dir="ltr" value={draft} autoComplete="off" placeholder="example.com" maxLength={253}
              disabled={busy || running} onChange={e => setDraft(e.target.value)} />
          </label>
          {(changed || !journal) && <button disabled={busy} onClick={() => load(draft.trim())}>{t('alerts.load')}</button>}
        </div>
        {!changed && journal && <div className="alert-actions">
          <button className="daily-entry" onClick={() => setView('daily')}>▤ {t('reports.title')} ›</button>
          <button className="knowledge-entry" onClick={() => setView('knowledge')}>{t('knowledge.title')} ›</button>
        </div>}
        {error && <p role="alert">{t(error)}</p>}
        {busy && <small role="status">{t('common.loading')}</small>}
        {!changed && journal && limits && <>
          <section className="diag-summary">
            <div className="alert-line"><strong>{t('alerts.active')} · {active.length}</strong>
              <small>{running ? t('alerts.running') : t('alerts.off')}</small>
            </div>
            <small>{journal.captured ? t('alerts.last') + ' · ' + stamp(journal.captured) : t('alerts.notChecked')}</small>
            {running && !busy && due && <small>{t('alerts.next')} · {new Date(due).toLocaleTimeString(i18n.language)}</small>}
            {journal.incomplete && <p>{t('alerts.incomplete')}</p>}
            {active.map(e => <div key={e.key}>{row(e, true)}</div>)}
            {journal.captured && <details>
              <summary>{t('alerts.readings')}</summary>
              {metrics.filter(key => domain || !['http502', 'days'].includes(key)).map(key =>
                <div className="alert-line" key={key}>
                  <span>{label(key)}</span><b>{format(key, journal.readings[key])}</b>
                </div>)}
              {Object.entries(journal.readings).filter(([key]) => key.startsWith('service/')).map(([key, value]) =>
                <div className="alert-line" key={key}><span>{label(key)}</span><b>{format(key, value)}</b></div>)}
            </details>}
          </section>
          <section>
            <strong>{t('alerts.rules')}</strong>
            <div className="alert-rules">
              {metrics.filter(key => domain || !['days', 'http502'].includes(key)).map(key =>
                <label key={key}>{label(key)} {key === 'days' ? '≤' : '≥'} {unit(key)}
                  <input type="number" min={1} max={maximum[key]} step={1} disabled={busy || running}
                    value={limits[key] || ''} onChange={e => setLimits({ ...limits, [key]: Number(e.target.value) })} />
                </label>)}
            </div>
            <small>{t('alerts.services')}</small>
            {!validLimits(limits) && <p role="alert">{t('alerts.invalid')}</p>}
            <label className="alert-line">{t('alerts.interval')}
              <select className="site-logs-select" value={minutes} disabled={busy || running} onChange={e => setMinutes(Number(e.target.value))}>
                {[1, 5, 15, 30, 60].map(n => <option key={n} value={n}>{n} min</option>)}
              </select>
            </label>
            <div className="alert-actions">
              <button disabled={busy || !validLimits(limits)} onClick={() => void check()}>{t('alerts.check')}</button>
              {running ? <button className="ai-danger" onClick={() => setRunning(false)}>{t('alerts.stop')}</button> :
                <button className="primary" disabled={busy || !validLimits(limits)} onClick={() => { setRunning(true); void check() }}>{t('alerts.start')}</button>}
            </div>
          </section>
          <section>
            <strong>{t('alerts.events')} · {journal.events.length}</strong>
            {!journal.events.length && <small>{t('common.noData')}</small>}
            {journal.events.slice(0, expanded ? 100 : 6).map((e, index) => <div key={index}>{row(e, false)}</div>)}
            {journal.events.length > 6 && <button onClick={() => setExpanded(!expanded)}>{expanded ? t('common.back') : t('alerts.all')}</button>}
          </section>
        </>}
      </main>}
    </dialog>}
  </>
}
