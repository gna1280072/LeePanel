import { useTranslation } from 'react-i18next'
import DiagnosisDrawer, { type Report } from './DiagnosisDrawer'
import type { Resources } from './ResourceDiagnosis'
import type { SiteEvidence } from './SiteDiagnosis'
import type { Certificate } from './CertificateDiagnosis'
import InspectionHistory from './InspectionHistory'
import './Inspection.css'

const states = ['attention', 'incomplete', 'normal', 'skipped'] as const
type State = typeof states[number]
type Finding<T> = { state: State; data: T | null }
export type InspectionData = {
  resources: Finding<Resources>
  services: Finding<Record<string, 'active' | 'inactive' | 'failed' | 'unknown'>>
  site: Finding<SiteEvidence>
  certificate: Finding<Certificate>
}
type Props = { sessionId: string; name: string; domain?: string; onHistoryChange?: () => void; startInHistory?: boolean }

export default function Inspection({ sessionId, name, domain = '', onHistoryChange, startInHistory }: Props) {
  const { t } = useTranslation()
  return <DiagnosisDrawer<InspectionData> sessionId={sessionId} target={{ kind: 'inspection', domain }}
    onHistoryChange={onHistoryChange} startInHistory={startInHistory}
    history={(site, onClear) => <InspectionHistory sessionId={sessionId} domain={site} onClear={onClear}>
      {(report, previous) => <InspectionResults report={report} previous={previous} />}
    </InspectionHistory>}
    title={t('inspection.title')} scope={t('inspection.scope')} subtitle={name}>
    {(report, previous) => <InspectionResults report={report} previous={previous} />}
  </DiagnosisDrawer>
}

export type Snapshot = Pick<Report<InspectionData>, 'captured' | 'evidence'>

export function InspectionResults({ report, previous, only }: {
  report: Snapshot; previous: Snapshot | null; only?: keyof InspectionData
}) {
  const { t, i18n } = useTranslation()
  const time = (value: number) => new Date(value * 1000).toLocaleString(i18n.language)
  const current = report.evidence
  const before = previous?.evidence
  const host = current.resources.data
  const units = current.services.data
  const unitNames = new Set([...Object.keys(units ?? {}), ...Object.keys(before?.services.data ?? {})])
  const site = current.site.data
  const cert = current.certificate.data
  const labels = {
    cpu: t('monitor.cpu'), memory: t('monitor.memory'), root: t('dashboard.disk') + ' /',
    inode: 'Inode /', swap: t('monitor.swap'), load: t('monitor.loadAverage'),
  }
  const titles = { resources: 'health.title', services: 'inspection.services', site: 'ai.title', certificate: 'certAI.title' }
  const sources = { resources: 'E1', services: 'E2', site: 'E3', certificate: 'E3' }
  const keys = Object.keys(titles) as (keyof InspectionData)[]
  const included = keys.filter(k => (!only || only === k) && current[k].state !== 'skipped')
  included.sort((a, b) => states.indexOf(current[a].state) - states.indexOf(current[b].state))

  function metric(r: Resources, key: keyof typeof labels) {
    if (key === 'load') return r.load?.join(' / ') ?? t('ai.unknown')
    if (key === 'swap' && r.swap_disabled) return t('common.disabled')
    const value = r[`${key}_pct`]
    return value == null ? t('ai.unknown') : value + '%'
  }
  function service(state: string) {
    return t(state === 'failed' ? 'inspection.failed' : 'ai.' + state)
  }
  function ratio(e: SiteEvidence) {
    return e.access.recent ? e.http_502 + ' / ' + e.access.recent : t('ai.unknown')
  }
  const content = {
    resources: host && <>
      {(['cpu', 'load', 'memory', 'swap', 'root', 'inode'] as const).map(key =>
        <div key={key} className={host.alerts.includes(key) ? 'high' : ''}>
          <span>{labels[key]}{key === 'load' && host.cores && ' · ' + host.cores + ' ' + t('dashboard.cores')}</span>
          <b dir="auto">{before?.resources.data && <small>{metric(before.resources.data, key)} → </small>}{metric(host, key)}</b>
        </div>)}
      {host.alerts.map(key => <p key={key}>{t('health.' + key)}</p>)}
      <small>{t('health.scope')}</small>
    </>,
    services: units && <>
      {Array.from(unitNames, name => {
        const status = units[name] ?? 'unknown'
        const old = before?.services.data?.[name]
        return <div key={name} className={['inactive', 'failed'].includes(status) ? 'high' : ''}>
          <bdi>{name}</bdi><b>{old && old !== status && <small>{service(old)} → </small>}{service(status)}</b>
        </div>
      })}
      <small>{t('inspection.unitHint')}</small>
    </>,
    site: site && <>
      <div>HTTP 502 <b dir="auto">{before?.site.data && <small>{ratio(before.site.data)} → </small>}{ratio(site)}</b></div>
      {site.access.state !== 'ok' && <p>{t('ai.' + site.access.state)}</p>}
      {!!site.access.unknown && <small>{t('ai.skipped')} · {site.access.unknown}</small>}
      {site.access.truncated && <small>{t('ai.partial')}</small>}
      {site.http_502 > 0 ? <>
        {site.error.state === 'ok'
          ? <small>{t('ai.refused')} {site.refused} · {t('ai.timedOut')} {site.timed_out} · {t('ai.missingSocket')} {site.missing_socket}</small>
          : <small>{t('logs.error')} · {t('ai.' + site.error.state)}</small>}
        {site.error.truncated && <small>{t('logs.error')} · {t('ai.partial')}</small>}
        {!!site.error.unknown && <small>{t('logs.error')} · {t('ai.skipped')} {site.error.unknown}</small>}
        <p>{t('ai.caution')}</p>
      </> : <p>{t(site.access.recent ? 'ai.no502' : 'ai.insufficient')}</p>}
      <small>{t('ai.scope')}</small>
    </>,
    certificate: cert && <>
      <div>{t('ssl.expiresOn')}<b>{cert.expires ? time(cert.expires) : t('ai.unknown')}</b></div>
      {cert.days_left != null && <small>{t('ssl.daysLeft', { days: cert.days_left })}</small>}
      <div>DNS SAN <b>{cert.covers == null ? t('ai.unknown') : t(cert.covers ? 'common.yes' : 'common.no')}</b></div>
      {(cert.validity !== 'valid' || cert.covers === true) && <p>{t('certAI.' + cert.validity)}</p>}
      {cert.covers === false && <p>{t('certAI.mismatch')}</p>}
      {cert.validity === 'valid' && cert.covers == null && <p>{t('certAI.unknown')}</p>}
      <small>{t('certAI.scope')}</small>
    </>,
  }
  return <>
    {!only && <section className="inspection-summary">
      <small>{t('ai.local')} · {time(report.captured)}</small>
      <div className="inspection-counts">
        {states.map(state => {
          const count = keys.filter(k => current[k].state === state).length
          return count > 0 && <span key={state} data-state={state}><b>{count}</b> {t('inspection.' + state)}</span>
        })}
      </div>
      {current.site.state === 'skipped' && <small>{t('ai.title')} · {t('certAI.title')} · {t('inspection.skipped')}</small>}
      {previous && <small>{t('ai.previous')} · {time(previous.captured)} → {t('health.current')}</small>}
    </section>}
    {included.map(key => <section key={key} className="diag-evidence inspection-card" data-state={current[key].state}>
      <div>
        <strong>{sources[key]} · {t(titles[key])}</strong>
        <b data-state={current[key].state}>
          {before && before[key].state !== current[key].state && <small>{t('inspection.' + before[key].state)} → </small>}
          {t('inspection.' + current[key].state)}
        </b>
      </div>
      {content[key] || <p>{t(key === 'services' ? 'inspection.noUnits' : 'inspection.unavailable')}</p>}
    </section>)}
  </>
}
