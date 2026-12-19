import { useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { useTranslation } from 'react-i18next'
import { activeProvider, providers, AiPreview, previewSeconds, type KeyChoice } from './AiSettings'
import OpsChat, { commands, type Target } from './OpsChat'
import './SiteDiagnosis.css'

export type Report<T> = {
  token: string
  preview: string | null
  expires_at_ms: number | null
  captured: number
  diagnosis: string
  evidence: T
  saved?: boolean | null
}
type Explanation = { hypothesis: string; missing: string; check: string; sources: string[] }
type Props<T> = {
  sessionId: string
  target: Target
  title: string
  subtitle: string
  scope: string
  history?: (domain: string, onClear: () => void) => React.ReactNode
  onHistoryChange?: () => void
  startInHistory?: boolean
  children: (report: Report<T>, previous: Report<T> | null) => React.ReactNode
}

function release(sessionId: string, token: string) {
  void invoke('ai_cancel', { sessionId, token }).catch(() => {})
}

export default function DiagnosisDrawer<T>({ sessionId, target, title, subtitle, scope, history, onHistoryChange, startInHistory, children }: Props<T>) {
  const { t, i18n } = useTranslation()
  const [open, setOpen] = useState(false)
  const [chat, setChat] = useState(false)
  const inspection = target.kind === 'inspection'
  const [domain, setDomain] = useState('')
  const [saveHistory, setSaveHistory] = useState(false)
  const [showHistory, setShowHistory] = useState(false)
  const selectedTarget = inspection && !target.domain ? { ...target, domain: domain.trim() } : target
  const [provider, setProvider] = useState(activeProvider)
  const [busy, setBusy] = useState<'local' | 'cloud' | null>(null)
  const [report, setReport] = useState<Report<T> | null>(null)
  const [previous, setPrevious] = useState<Report<T> | null>(null)
  const [explanation, setExplanation] = useState<Explanation | null>(null)
  const [problem, setProblem] = useState('')
  const [preview, setPreview] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const sequence = useRef(0)
  const token = useRef('')

  useEffect(() => {
    if (!open) return
    const el = dialog.current!
    el.showModal()
    const unsub = listen<{ sessionId: string }>('ssh-disconnected', event => {
      if (event.payload.sessionId === sessionId) setOpen(false)
    })
    return () => {
      sequence.current++
      if (token.current) release(sessionId, token.current)
      token.current = ''
      el.close()
      void unsub.then(fn => fn())
    }
  }, [open, sessionId])

  async function collect(first = false) {
    const id = ++sequence.current
    if (token.current) release(sessionId, token.current)
    token.current = ''
    setBusy('local')
    setProblem('')
    setPreview(false)
    setExplanation(null)
    if (first) {
      setPrevious(null)
      setReport(null)
    }
    try {
      const selected = activeProvider()
      setProvider(selected)
      const params = { sessionId, language: i18n.language, provider: selected }
      const result = await invoke<Report<T>>(commands[selectedTarget.kind], {
        ...params, ...('domain' in selectedTarget ? { domain: selectedTarget.domain } : {}),
        ...(inspection ? { saveHistory } : {}),
      })
      if (result.saved) onHistoryChange?.()
      if (id !== sequence.current) return release(sessionId, result.token)
      token.current = result.token
      setPrevious(first ? null : report)
      setReport(result)
    } catch (err) {
      if (id === sequence.current) setProblem(['unsupported', 'busy', 'expired'].includes(String(err)) ? String(err) : 'failed')
    } finally {
      if (id === sequence.current) setBusy(null)
    }
  }

  function expire() {
    if (!report || token.current !== report.token || busy) return
    release(sessionId, token.current)
    token.current = ''
    setPreview(false)
    setReport({ ...report, preview: null })
    if (preview) setProblem('expired')
  }

  async function analyze(choice: KeyChoice) {
    if (!token.current || busy) return
    const id = ++sequence.current
    setPreview(false)
    setBusy('cloud')
    try {
      const answer = await invoke<Explanation>('ai_analyze', { sessionId, token: token.current, ...choice })
      if (id === sequence.current) setExplanation(answer)
    } catch (err) {
      if (id === sequence.current) setProblem(['expired', 'auth', 'limit', 'invalid', 'keyring', 'missingKey'].includes(String(err)) ? String(err) : 'network')
    } finally {
      if (id === sequence.current) {
        token.current = ''
        setBusy(null)
      }
    }
  }

  function resetReport() {
    setShowHistory(false)
    setSaveHistory(false)
    if (token.current) release(sessionId, token.current)
    token.current = ''
    setReport(null)
    setPrevious(null)
    setProblem('')
    setExplanation(null)
    setPreview(false)
    setBusy(null)
  }

  return <>
    <button className="diag-trigger" onClick={() => {
      setOpen(true)
      if (inspection) { resetReport(); setDomain(''); setShowHistory(!!startInHistory) }
      else void collect(true)
    }}>{startInHistory ? t('historyAI.title') + ' ›' : '✦ ' + title}</button>
    {chat && <OpsChat sessionId={sessionId} initial={selectedTarget} name={subtitle} onClose={() => setChat(false)} />}
    {open && <dialog ref={dialog} className="site-diagnosis" aria-label={title} onCancel={() => setOpen(false)}>
      <header>
        <div><h2>{title}</h2><bdi>{subtitle}</bdi></div>
        <button type="button" aria-label={t('common.close')} onClick={() => setOpen(false)}>×</button>
      </header>
      <main aria-live="polite">
        {history && <div className="inspection-tabs">
          <button aria-pressed={!showHistory} onClick={() => setShowHistory(false)}>{title}</button>
          <button aria-pressed={showHistory} disabled={!!busy || preview} onClick={() => setShowHistory(true)}>{t('historyAI.title')}</button>
        </div>}
        {!showHistory && <p>{scope}</p>}
        {inspection && !target.domain && <label>{t('inspection.domain')}
          <input dir="ltr" value={domain} placeholder="example.com" autoComplete="off" maxLength={253}
            disabled={!!busy || preview || showHistory} onChange={e => { resetReport(); setDomain(e.target.value) }} />
        </label>}
        {showHistory && history && selectedTarget.kind === 'inspection'
          ? history(selectedTarget.domain, () => {
              onHistoryChange?.()
              setSaveHistory(false)
              setReport(old => old && { ...old, saved: null })
            })
          : <>
        {inspection && <label className="ai-key-choice">
          <input type="checkbox" checked={saveHistory} disabled={!!busy || preview}
            onChange={e => setSaveHistory(e.target.checked)} />
          {t('historyAI.save')}
        </label>}
        {busy === 'local' && <p role="status">{t('common.loading')}</p>}
        {report?.saved != null && busy !== 'local' && <small role="status">
          {t(report.saved ? 'historyAI.saved' : 'historyAI.saveError')}
        </small>}
        {problem && <p role="alert">{t((['unsupported', 'busy'].includes(problem) ? 'chat.' : ['keyring','missingKey'].includes(problem) ? 'aiSettings.' : 'ai.') + problem)}</p>}
        {report && (problem === 'failed' || problem === 'busy') && <strong>{t('ai.previous')}</strong>}
        {report && busy !== 'local' && children(report, previous)}
        {report?.expires_at_ms != null && !report.preview && !busy && !problem && <small>{t('ai.expired')}</small>}
        {!busy && (inspection && !report
          ? <button className="primary" onClick={() => collect(true)}>{t('inspection.start')}</button>
          : <button onClick={() => collect()}>↻ {t('ai.recheck')}</button>)}
        {report && !busy && !preview && <button onClick={() => { setOpen(false); setChat(true) }}>✦ {t('chat.title')}</button>}
        {report?.preview && !busy && !problem && !explanation && <>
          <button className="primary" onClick={() => previewSeconds(report.expires_at_ms) ? setPreview(!preview) : expire()}>
            {preview ? t('common.cancel') : t('ai.explain')}
          </button>
          <AiPreview collapsed={!preview} provider={provider} body={report.preview} expiresAt={report.expires_at_ms}
            onExpire={expire} onSend={analyze} />
        </>}
        {busy === 'cloud' && <p>{t('common.loading')} <button onClick={() => setOpen(false)}>{t('common.cancel')}</button></p>}
        {explanation && <section className="diag-summary">
          <small>{providers[provider].name} · {explanation.sources.join(' / ')}</small>
          <h3>{explanation.hypothesis}</h3>
          <p>{explanation.missing}</p>
          <strong>{t('ai.next')}</strong>
          <p>{explanation.check}</p>
        </section>}
        </>}
      </main>
    </dialog>}
  </>
}
