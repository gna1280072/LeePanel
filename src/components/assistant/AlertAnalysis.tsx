import { useEffect, useMemo, useRef } from 'react'
import { useTranslation } from 'react-i18next'
import StoredAnalysis from './StoredAnalysis'
import { CaseMatches } from './Knowledge'

type Point = { at: number; value: number }
export type Change = Point & { key: string; limit: number; kind: 'fired' | 'recovered' | 'adjusted' }
type Context = {
  event: Change
  samples: Point[]
  previous: Change[]
  latest: Point | null
  history_unavailable: boolean
}
type Props = {
  sessionId: string
  domain: string
  event: Change
  label: string
  format: (value: number) => string
  onBack: () => void
}


export function adviceKey(event: Pick<Change, 'kind' | 'key'>) {
  if (event.kind === 'adjusted') return 'alertAI.adjusted'
  if (event.kind === 'recovered') return 'alertAI.recovered'
  if (event.key.startsWith('service/')) return 'alertAI.service'
  if (event.key === 'days') return 'alertAI.certificate'
  if (event.key === 'http502') return 'ai.unmapped'
  return 'health.' + event.key
}


type EvidenceProps = Pick<Props, 'label' | 'format'> & { data: Context }

export function AlertEvidence({ label, format, data }: EvidenceProps) {
  const { t, i18n } = useTranslation()
  const stamp = (at: number) => new Date(at * 1000).toLocaleString(i18n.language)
  const { event, samples, previous, latest } = data
  const readings = samples.map(p => p.value)
  function threshold(e: Change) {
    if (e.key.startsWith('service/')) return ''
    return ' · ' + t('alerts.rules') + (e.key === 'days' ? ' ≤ ' : ' ≥ ') + format(e.limit)
  }
  return <>
    <section className="diag-summary">
      <div className="alert-line"><strong>E1 · {label}</strong><b>{t('alerts.' + event.kind)}</b></div>
      <div className="alert-line"><h2>{format(event.value)}</h2><small>{stamp(event.at)}{threshold(event)}</small></div>
      <strong>{t('ai.next')}</strong>
      <p>{t(adviceKey(event))}</p>
    </section>
    <section>
      <strong>E2 · {t('alertAI.prior')}</strong>
      <small>{t('alertAI.window')}</small>
      {data.history_unavailable && <p role="alert">{t('historyAI.error')}</p>}
      {!samples.length && !previous.length && !data.history_unavailable && <p>{t('alertAI.empty')}</p>}
      {!!samples.length && <>
        <strong>{t('historyAI.title')}</strong>
        {samples.length >= 2 && !event.key.startsWith('service/') && <div className="alert-line">
          <span>{t('alertAI.range')}</span>
          <bdi>{format(Math.min(...readings))} – {format(Math.max(...readings))}</bdi>
        </div>}
        {samples.map((p, i) => <div className="alert-line" key={i}>
          <small>{stamp(p.at)}</small><b>{format(p.value)}</b>
        </div>)}
      </>}
      {!!previous.length && <>
        <strong>{t('alerts.events')}</strong>
        {previous.map((e, i) => <div key={i} className="alert-event" data-kind={e.kind}>
          <div><b>{t('alerts.' + e.kind)}</b><span>{format(e.value)}</span></div>
          <small>{stamp(e.at)}{threshold(e)}</small>
        </div>)}
      </>}
    </section>
    <section>
      <div className="alert-line">
        <strong>E3 · {t('alerts.last')}</strong>
        <b>{latest ? format(latest.value) : t('ai.unknown')}</b>
      </div>
      {latest && <small>{stamp(latest.at)}</small>}
      <small>{t('alertAI.local')}</small>
    </section>
  </>
}

export default function AlertAnalysis({ sessionId, domain, event, label, format, onBack }: Props) {
  const { t } = useTranslation()
  const main = useRef<HTMLElement>(null)
  const source = useMemo(() => ({ command: 'ai_alert_analysis' as const, args: { event } }), [event])
  useEffect(() => { main.current?.closest('dialog')?.scrollTo(0, 0) }, [])
  return <main ref={main} className="alert-analysis">
    <div className="alert-line">
      <button onClick={onBack}>‹ {t('common.back')}</button>
      <strong>{t('alertAI.title')}</strong>
    </div>
    <StoredAnalysis<Context> sessionId={sessionId} domain={domain} source={source}>
      {data => <>
        <AlertEvidence label={label} format={format} data={data} />
        <CaseMatches sessionId={sessionId} domain={domain} event={data.event} label={() => label} format={(_, v) => format(v)} />
      </>}
    </StoredAnalysis>
  </main>
}
