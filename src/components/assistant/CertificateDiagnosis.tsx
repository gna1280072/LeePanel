import { useTranslation } from 'react-i18next'
import DiagnosisDrawer from './DiagnosisDrawer'

export type Certificate = {
  validity: 'unknown' | 'expired' | 'future' | 'soon' | 'valid'
  days_left: number | null
  expires: number | null
  covers: boolean | null
  source: 'letsencrypt' | 'custom' | 'other' | 'unknown'
  count: number | null
}

export default function CertificateDiagnosis({ sessionId, domain }: { sessionId: string; domain: string }) {
  const { t, i18n } = useTranslation()
  const time = (epoch: number) => new Date(epoch * 1000).toLocaleString(i18n.language)
  const source = { letsencrypt: 'ssl.sourceLetsEncrypt', custom: 'ssl.sourceCustom', other: 'ssl.sourceOther', unknown: 'ai.unknown' }
  return <DiagnosisDrawer<Certificate> sessionId={sessionId} target={{ kind: 'certificate', domain }}
    title={t('certAI.title')} subtitle={domain} scope={t('certAI.scope')}>
    {({ captured, diagnosis, evidence: e }, previous) => <>
      <section className="diag-summary">
        <small>{time(captured)} · {t('ai.local')}</small>
        <h3>{t('certAI.' + diagnosis)}</h3>
        {e.covers === false && diagnosis !== 'mismatch' && <p>{t('certAI.mismatch')}</p>}
        {previous && <small>{t('ai.previous')} · {time(previous.captured)} · {t('certAI.' + previous.diagnosis)}</small>}
      </section>
      <section className="diag-evidence">
        <strong>E1 · {t('ssl.certValidity')}</strong>
        <div>{t('ssl.expiresOn')}<b>{e.expires ? time(e.expires) : t('ai.unknown')}</b></div>
        {e.days_left != null && <small>{t('ssl.daysLeft', { days: e.days_left })}</small>}
        {diagnosis === 'mismatch' && e.validity !== 'valid' && <p>{t('certAI.' + e.validity)}</p>}
        <hr />
        <div><strong>E2 · DNS SAN</strong><b>{e.covers == null ? t('ai.unknown') : t(e.covers ? 'common.yes' : 'common.no')}</b></div>
        <bdi>{domain}</bdi>
        <hr />
        <strong>E3 · {t('ssl.certChain')}</strong>
        <div>{t('ssl.source')}<b>{t(source[e.source])}</b></div>
        <div>PEM<b>{e.count == null ? t('ai.unknown') : t('ssl.certChainValue', { count: e.count })}</b></div>
      </section>
    </>}
  </DiagnosisDrawer>
}
