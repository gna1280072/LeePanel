import { useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { useTranslation } from 'react-i18next'
import { InspectionResults, type InspectionData } from './Inspection'
import StoredAnalysis from './StoredAnalysis'
import './Troubleshoot.css'

const symptoms = ['slow_host', 'service_failure', 'http502', 'tls_warning', 'site_down'] as const
export type Symptom = typeof symptoms[number]
type Step = keyof InspectionData
type Props = { sessionId: string; name: string }
export type Progress = {
  revision: string
  steps: Step[]
  captured: Partial<Record<Step, number | null>>
  evidence: InspectionData
}
const titles = { resources: 'health.title', services: 'inspection.services', site: 'ai.title', certificate: 'certAI.title' }

export function needsDomain(symptom: Symptom) {
  return symptom === 'http502' || symptom === 'site_down' || symptom === 'tls_warning'
}

export function guidance({ evidence, steps, captured }: Progress) {
  const tried = steps.filter(k => Object.hasOwn(captured, k))
  const next = steps.find(k => !Object.hasOwn(captured, k))
  const tips = new Set<string>()
  for (const k of tried) {
    const { state } = evidence[k]
    if (state === 'incomplete') tips.add('guide.incomplete')
    if (state !== 'attention') continue
    if (k === 'resources') {
      evidence.resources.data?.alerts.forEach(key => tips.add('health.' + key))
    } else if (k === 'services') {
      const failed = Object.values(evidence.services.data ?? {}).includes('failed')
      tips.add(failed ? 'alertAI.service' : 'inspection.unitHint')
    } else if (k === 'certificate') {
      const cert = evidence.certificate.data
      if (cert?.covers === false) tips.add('certAI.mismatch')
      if (cert && cert.validity !== 'valid' && cert.validity !== 'unknown') tips.add('certAI.' + cert.validity)
    } else {
      const site = evidence.site.data
      const signals = [site?.refused, site?.timed_out, site?.missing_socket]
      const causes = ['ai.refusal', 'ai.timeout', 'ai.socket']
      signals.forEach((count, i) => { if (count) tips.add(causes[i]) })
      if (!signals.some(Boolean)) tips.add('ai.unmapped')
      tips.add('ai.caution')
    }
  }
  if (!next && !tips.size) tips.add('guide.reproduce')
  return { tried, next, tips: [...tips] }
}

export function Plan({ progress, busy, run }: {
  progress: Progress; busy: Step | 'start' | null; run: (step: Step) => void
}) {
  const { t, i18n } = useTranslation()
  const { steps, captured, evidence } = progress
  const { tried, next, tips } = guidance(progress)
  return <>
    <div className="guide-progress" aria-live="polite">
      <strong>{t('guide.plan')}</strong>
      <progress aria-label={t('guide.plan')} max={steps.length} value={tried.length} />
      <bdi>{tried.length} / {steps.length}</bdi>
    </div>
    {steps.map((step, i) => {
      const attempted = tried.includes(step)
      const at = captured[step]
      const pending = busy === step
      const title = t(titles[step])
      const action = t(pending ? 'common.loading' : attempted ? 'ai.recheck' : 'guide.run')
      return <section className="guide-step" key={step} data-next={next === step} aria-busy={pending}>
        <div className="guide-row">
          <b>{i + 1}</b>
          <div>
            <strong>{title}</strong>
            <small data-state={attempted ? evidence[step].state : undefined}>
              {pending ? t('common.loading') : attempted ? t('inspection.' + evidence[step].state) :
                t(next === step ? 'ai.next' : 'inspection.skipped')}
            </small>
          </div>
          <button className={next === step ? 'primary' : ''} disabled={!!busy}
            onClick={() => run(step)} aria-label={action + ' · ' + title}>{action}</button>
        </div>
        {!attempted && <small>{t('guide.' + step)}</small>}
        {attempted && !pending && (at == null ? <p role="alert">{t('ai.failed')}</p> :
          <details>
            <summary>{t('chat.evidence')} · {new Date(at * 1000).toLocaleString(i18n.language)}</summary>
            <InspectionResults report={{ captured: at, evidence }} previous={null} only={step} />
          </details>)}
      </section>
    })}
    {!!tips.length && <section className="diag-summary" aria-live="polite">
      <strong>{t('fleetAI.checks')}</strong>
      <ul className="resource-advice">{tips.map(key => <li key={key}>{t(key)}</li>)}</ul>
    </section>}
  </>
}

function GuideAnalysis({ sessionId, revision }: { sessionId: string; revision: string }) {
  const { t } = useTranslation()
  const [source] = useState(() => ({ command: 'ai_guide_analysis' as const, args: { revision } }))
  return <StoredAnalysis<boolean> sessionId={sessionId} source={source} domain="" canExplain={available => available}>
    {available => <small>{t(available ? 'guide.preview' : 'guide.incomplete')}</small>}
  </StoredAnalysis>
}

export function GuideDrawer({ sessionId, name, close, initial = 'slow_host', siteName = '' }: Props & {
  close: () => void; initial?: Symptom; siteName?: string
}) {
  const { t } = useTranslation()
  const [symptom, setSymptom] = useState<Symptom>(initial)
  const [domain, setDomain] = useState(siteName)
  const [progress, setProgress] = useState<Progress | null>(null)
  const [busy, setBusy] = useState<Step | 'start' | null>(null)
  const [error, setError] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  const generation = useRef(0)
  const revision = useRef<string | null>(null)
  const site = needsDomain(symptom) ? domain.trim() : ''

  function release(value: string | null) {
    if (value) void invoke('ai_guide', { sessionId, action: { kind: 'clear', revision: value } }).catch(() => {})
  }
  function invalidate() {
    generation.current++
    release(revision.current)
    revision.current = null
  }
  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    const unsubscribe = listen<{ sessionId: string }>('ssh-disconnected', event => {
      if (event.payload.sessionId === sessionId) close()
    })
    return () => {
      invalidate()
      el.close()
      void unsubscribe.then(fn => fn())
    }
  }, [sessionId])

  function reset() {
    invalidate()
    setProgress(null)
    setError('')
    setBusy(null)
    dialog.current?.scrollTo(0, 0)
  }

  async function collect(step?: Step) {
    if (busy) return
    const id = ++generation.current
    setError('')
    setBusy(step ?? 'start')
    try {
      const action = step ? { kind: 'check', revision: revision.current, step } : { kind: 'start', symptom, domain: site }
      const result = await invoke<Progress>('ai_guide', { sessionId, action })
      if (id !== generation.current) return release(result.revision)
      revision.current = result.revision
      setProgress(result)
    } catch (e) {
      if (id === generation.current) setError(e === 'expired' ? 'guide.expired' : e === 'unsupported' ? 'chat.unsupported' : 'ai.failed')
    } finally {
      if (id === generation.current) setBusy(null)
    }
  }

  return <dialog ref={dialog} className="site-diagnosis guide" aria-label={t('guide.title')} onCancel={close}>
    <header>
      <div><h2>{t('guide.title')}</h2><bdi>{name}{progress && site ? ' · ' + site : ''}</bdi></div>
      <button onClick={close} aria-label={t('common.close')}>×</button>
    </header>
    <main>
      {error && <p role="alert">{t(error)}</p>}
      {!progress ? <form onSubmit={e => { e.preventDefault(); void collect() }} autoComplete="off">
        <strong>{t('guide.symptom')}</strong>
        <div className="guide-options">
          {symptoms.map(key => <button type="button" key={key} aria-pressed={key === symptom} disabled={!!busy}
            onClick={() => { setSymptom(key); setError('') }}>{t('guide.' + key)}</button>)}
        </div>
        {needsDomain(symptom) && <label>{t('chat.domain')}
          <input required maxLength={253} dir="ltr" placeholder="example.com" value={domain} disabled={!!busy}
            onChange={e => { setDomain(e.target.value); setError('') }} />
        </label>}
        <small>{t('guide.hint')}</small>
        <button type="submit" className="primary" disabled={!!busy || (needsDomain(symptom) && !site)}>
          {t(busy ? 'common.loading' : 'guide.start')}
        </button>
      </form> : <>
        <div className="guide-heading">
          <h3>{t('guide.' + symptom)}</h3><button onClick={reset}>{t('guide.restart')}</button>
        </div>
        <small>{t('guide.hint')}</small>
        <Plan progress={progress} busy={busy} run={step => void collect(step)} />
        {!busy && !error && Object.keys(progress.captured).length > 0 &&
          <GuideAnalysis key={progress.revision} sessionId={sessionId} revision={progress.revision} />}
      </>}
    </main>
  </dialog>
}

export default function Troubleshoot(props: Props) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  return <>
    <button className="sp-nav-item guide-entry" onClick={() => setOpen(true)}>
      <span className="sp-nav-icon">◎</span><span className="sp-nav-label">{t('guide.title')}</span>
    </button>
    {open && <GuideDrawer {...props} close={() => setOpen(false)} />}
  </>
}
