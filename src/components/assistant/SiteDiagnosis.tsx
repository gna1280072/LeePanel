import { useTranslation } from 'react-i18next'
import DiagnosisDrawer, { type Report } from './DiagnosisDrawer'

type Sample = { state: 'ok' | 'unverified' | 'unavailable'; recent: number; unknown: number; truncated: boolean }
export type SiteEvidence = {
  access: Sample; error: Sample; nginx: string
  http_502: number; refused: number; timed_out: number; missing_socket: number
}
type Props = { sessionId: string; domain: string }

export default function SiteDiagnosis({ sessionId, domain }: Props) {
  const { t, i18n } = useTranslation()
  function coverage(s: Sample) {
    if (s.state !== 'ok') return t('ai.' + s.state)
    return [s.recent + ' ' + t('ai.rows'), s.unknown ? t('ai.skipped') + ' ' + s.unknown : '', s.truncated ? t('ai.partial') : ''].filter(Boolean).join(' · ')
  }
  const time = (r: Report<SiteEvidence>) => new Date(r.captured * 1000).toLocaleString(i18n.language)
  return <DiagnosisDrawer<SiteEvidence> sessionId={sessionId} target={{ kind: 'site', domain }}
    title={t('ai.title')} subtitle={domain} scope={t('ai.scope')}>
    {(report, previous) => {
      const ev = report.evidence
      const before = previous?.evidence
      return <>
        <section className="diag-summary">
          <small>{time(report)} · {t('ai.local')}</small>
          <h3>{t('ai.' + report.diagnosis)}</h3>
          {ev.http_502 > 0 && <p>{t('ai.caution')}</p>}
        </section>
        <section className="diag-evidence">
          <div><strong>E1 · {t('logs.access')}</strong><small>{coverage(ev.access)}</small></div>
          {ev.access.recent > 0 && <div>HTTP 502 <b>{ev.http_502} / {ev.access.recent}</b></div>}
          {before && previous && before.access.recent > 0 && <small>{t('ai.previous')} · {time(previous)} · HTTP 502 {before.http_502} / {before.access.recent}</small>}
          <hr />
          <div><strong>E2 · {t('logs.error')}</strong><small>{coverage(ev.error)}</small></div>
          {ev.error.recent > 0 && <>
            <div>{t('ai.refused')}<b>{ev.refused}</b></div>
            <div>{t('ai.timedOut')}<b>{ev.timed_out}</b></div>
            <div>{t('ai.missingSocket')}<b>{ev.missing_socket}</b></div>
          </>}
          <hr />
          <div><strong>E3 · Nginx</strong><b>{t('ai.' + ev.nginx)}</b></div>
        </section>
      </>
    }}
  </DiagnosisDrawer>
}
