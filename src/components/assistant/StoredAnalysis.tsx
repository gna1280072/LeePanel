import { useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { useTranslation } from 'react-i18next'
import { activeProvider, AiPreview, providers, type KeyChoice } from './AiSettings'

type Analysis<T> = { context: T; token: string | null; preview: string | null; expires_at_ms: number | null }
export type Explanation = { hypothesis: string; missing: string; check: string; sources: string[] }
function cancel(sessionId: string, token: string | null) {
  if (token) void invoke('ai_cancel', { sessionId, token }).catch(() => {})
}

function problem(reason: unknown) {
  const code = String(reason)
  if (code === 'keyring' || code === 'missingKey') return 'aiSettings.' + code
  if (code === 'busy') return 'chat.busy'
  if (code === 'caseChanged' || code === 'sensitive') return 'knowledge.' + code
  if (['expired', 'invalid', 'auth', 'limit', 'network'].includes(code)) return 'ai.' + code
  return 'alerts.error'
}

type Props<T> = {
  sessionId: string
  domain: string
  source: { command: 'ai_alert_analysis' | 'ai_daily_report' | 'ai_fleet_analysis' | 'ai_incident_review' | 'ai_guide_analysis'; args: Record<string, unknown> }
  canExplain?: (context: T) => boolean
  caseRevision?: string | null
  children: (context: T, answer: Explanation | null, provider: string, locked: boolean) => React.ReactNode
}

// Reading stored evidence does not reserve an approval. Only an explicit
// preview creates a single-use token, which is released on navigation.
export default function StoredAnalysis<T>({ sessionId, domain, source, canExplain, caseRevision, children }: Props<T>) {
  const { t, i18n } = useTranslation()
  const [provider] = useState(activeProvider)
  const [data, setData] = useState<Analysis<T> | null>(null)
  const [answer, setAnswer] = useState<Explanation | null>(null)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(true)
  const sequence = useRef(0)
  const token = useRef<string | null>(null)
  const output = useRef<HTMLDivElement>(null)
  function describeError(e: unknown) {
    if (e === 'expired' && source.command === 'ai_fleet_analysis') return 'fleetAI.expired'
    if (e === 'expired' && source.command === 'ai_guide_analysis') return 'guide.expired'
    return problem(e)
  }

  function discard() {
    sequence.current++
    cancel(sessionId, token.current)
    token.current = null
    setData(old => old && { ...old, token: null, preview: null, expires_at_ms: null })
    setBusy(false)
    setError('')
  }

  async function load(preview: boolean) {
    const id = ++sequence.current
    setBusy(true)
    setError('')
    try {
      const result = await invoke<Analysis<T>>(source.command, {
        sessionId, domain, ...source.args, provider: preview ? provider : null, language: i18n.language,
        ...(preview && caseRevision && source.command === 'ai_incident_review' ? { caseRevision } : {}),
      })
      if (id !== sequence.current) return cancel(sessionId, result.token)
      token.current = result.token
      setData(result)
    } catch (e) {
      const eventSource = source.command === 'ai_alert_analysis' || source.command === 'ai_incident_review'
      if (id === sequence.current) setError(e === 'expired' && eventSource ? 'alertAI.stale' : describeError(e))
    } finally {
      if (id === sequence.current) setBusy(false)
    }
  }

  useEffect(() => {
    setData(null)
    setAnswer(null)
    void load(false)
    return () => {
      sequence.current++
      cancel(sessionId, token.current)
      token.current = null
    }
  }, [sessionId, domain, source])

  useEffect(() => {
    if (data?.preview || answer || error) output.current?.scrollIntoView({ block: 'start' })
  }, [data?.preview, answer, error])

  async function send(choice: KeyChoice) {
    if (!token.current || busy) return
    const id = ++sequence.current
    setBusy(true)
    setData(old => old && { ...old, token: null, preview: null, expires_at_ms: null })
    try {
      const result = await invoke<Explanation>('ai_analyze', { sessionId, token: token.current, ...choice })
      if (id === sequence.current) setAnswer(result)
    } catch (e) {
      if (id === sequence.current) setError(describeError(e))
    } finally {
      if (id === sequence.current) {
        token.current = null
        setBusy(false)
      }
    }
  }

  return <>
    {data && children(data.context, answer, providers[provider].name, busy || !!data.preview || !!answer)}
    <div className="alert-analysis-result" ref={output} aria-live="polite">
      {error && <p role="alert">{t(error)}</p>}
      {busy && <p role="status">{t('common.loading')}</p>}
      {busy || data?.preview
        ? <button onClick={discard}>{t('common.cancel')}</button>
        : !answer && (!data || !canExplain || canExplain(data.context)) && <button className="primary" onClick={() => void load(!!data)}>
          {t(data ? 'ai.explain' : 'common.retry')}
        </button>}
      {data?.preview && <AiPreview provider={provider} body={data.preview} expiresAt={data.expires_at_ms}
        onExpire={() => { discard(); setError('ai.previewExpired') }} onSend={send} />}
      {answer && <section className="diag-summary">
        <small>{providers[provider].name} · {answer.sources.join(' / ')}</small>
        <h3>{answer.hypothesis}</h3>
        <p>{answer.missing}</p>
        <strong>{t('ai.next')}</strong>
        <p>{answer.check}</p>
      </section>}
    </div>
  </>
}
