import { useEffect, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { useTranslation } from 'react-i18next'
import { activeProvider, providers, AiPreview, type KeyChoice } from './AiSettings'
import './OpsChat.css'

export type Target = { kind: 'site' | 'certificate' | 'inspection'; domain: string } | { kind: 'resources' }
type Scope = Target['kind'] | 'none'
type Props = { sessionId: string; name: string; initial?: Target; onClose: () => void }
type Preview = { token: string; preview: string; expires_at_ms: number; epoch: string; captured?: number }
type Answer = { hypothesis: string; missing: string; check: string; sources: string[] }
type Turn = { id: number; question: string; answer: Answer; scope: Scope; domain: string; captured?: number; evidence: string }
export const commands = { resources: 'ai_resources', site: 'ai_collect', certificate: 'ai_certificate', inspection: 'ai_inspect' }
const labels = { none: 'chat.none', resources: 'health.title', site: 'ai.title', certificate: 'certAI.title', inspection: 'inspection.title' }

function cancel(sessionId: string, token: string) {
  if (token) void invoke('ai_cancel', { sessionId, token }).catch(() => {})
}

function message(code: unknown) {
  const key = String(code)
  if (['sensitive', 'noData', 'busy', 'unsupported', 'network', 'invalid'].includes(key)) return 'chat.' + key
  if (key === 'missingKey' || key === 'keyring') return 'aiSettings.' + key
  if (['expired', 'auth', 'limit', 'failed'].includes(key)) return 'ai.' + key
  return 'ai.failed'
}

function evidenceText(body: string) {
  const facts = JSON.parse(JSON.parse(body).messages[1].content)
  return JSON.stringify({ E1: facts.E1, E2: facts.E2, E3: facts.E3 }, null, 2)
}

export default function OpsChat({ sessionId, name, initial, onClose }: Props) {
  const { t, i18n } = useTranslation()
  const [provider] = useState(activeProvider)
  const [scope, setScope] = useState<Scope>(initial?.kind ?? 'none')
  const [domain, setDomain] = useState(initial && 'domain' in initial ? initial.domain : '')
  const [question, setQuestion] = useState('')
  const [turns, setTurns] = useState<Turn[]>([])
  const [includeLast, setIncludeLast] = useState(false)
  const [preview, setPreview] = useState<Preview | null>(null)
  const [busy, setBusy] = useState<'local' | 'cloud' | null>(null)
  const [error, setError] = useState('')
  const dialog = useRef<HTMLDialogElement>(null)
  const composer = useRef<HTMLDivElement>(null)
  const token = useRef('')
  const epoch = useRef<string | null>(null)
  const sequence = useRef(0)
  const close = useRef(onClose)
  close.current = onClose
  const needsDomain = scope === 'site' || scope === 'certificate'
  const acceptsDomain = needsDomain || scope === 'inspection'
  const last = turns.at(-1)

  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    const unsub = listen<{ sessionId: string }>('ssh-disconnected', e => {
      if (e.payload.sessionId === sessionId) close.current()
    })
    return () => {
      sequence.current++
      cancel(sessionId, token.current)
      token.current = ''
      el.close()
      void unsub.then(fn => fn())
    }
  }, [sessionId])

  useEffect(() => {
    if (preview || error) composer.current?.scrollIntoView({ block: 'start' })
    else if (turns.length) dialog.current?.querySelector('article:last-of-type')?.scrollIntoView({ block: 'start' })
  }, [preview, turns, error])

  function discard() {
    sequence.current++
    cancel(sessionId, token.current)
    token.current = ''
    setBusy(null)
    setPreview(null)
    setError('')
  }

  function clearHistory() {
    discard()
    setTurns([])
    setIncludeLast(false)
    setQuestion('')
    setDomain('')
    setScope('none')
    epoch.current = null
  }

  async function prepare() {
    if (busy || preview || !question.trim()) return
    const id = ++sequence.current
    setError('')
    setBusy('local')
    const params = { provider, language: i18n.language }
    try {
      type Snapshot = { token: string; captured: number; preview: string | null }
      let snapshot: Snapshot | undefined
      if (scope !== 'none') {
        snapshot = await invoke<Snapshot>(commands[scope], { ...params, sessionId, ...(acceptsDomain ? { domain: domain.trim() } : {}) })
        if (id !== sequence.current) return cancel(sessionId, snapshot.token)
        if (!snapshot?.preview) throw new Error('noData')
        token.current = snapshot.token
      }
      const previous = includeLast && last ? {
        question: last.question,
        answer: [last.answer.hypothesis, last.answer.missing, last.answer.check].join('\n'),
      } : null
      const result = await invoke<Preview>('ai_chat_preview', {
        sessionId, input: { ...params, question: question.trim(), snapshotToken: snapshot?.token ?? null, previous, epoch: epoch.current },
      })
      if (id !== sequence.current) return cancel(sessionId, result.token)
      epoch.current = result.epoch
      token.current = result.token
      setPreview({ ...result, captured: snapshot?.captured })
    } catch (e) {
      if (id !== sequence.current) return
      cancel(sessionId, token.current)
      token.current = ''
      setError(message(e instanceof Error ? e.message : e))
    } finally {
      if (id === sequence.current) setBusy(null)
    }
  }

  async function send(choice: KeyChoice) {
    if (!preview || busy || !token.current) return
    const id = ++sequence.current
    setBusy('cloud')
    setPreview(null)
    try {
      const answer = await invoke<Answer>('ai_analyze', { sessionId, token: preview.token, ...choice })
      if (id !== sequence.current) return
      setTurns(old => [...old.slice(-7), {
        id, question: question.trim(), answer, scope, domain: acceptsDomain ? domain.trim() : '',
        captured: preview.captured, evidence: answer.sources.length ? evidenceText(preview.preview) : '',
      }])
      setQuestion('')
      setScope('none')
      setIncludeLast(false)
    } catch (e) {
      if (id === sequence.current) setError(message(e))
    } finally {
      if (id === sequence.current) {
        token.current = ''
        setBusy(null)
      }
    }
  }

  const timestamp = (n: number) => new Date(n * 1000).toLocaleString(i18n.language)
  return <dialog ref={dialog} className="site-diagnosis ops-chat" onCancel={onClose} aria-label={t('chat.title')}>
    <header>
      <div><h2>✦ {t('chat.title')}</h2><bdi>{name} · {providers[provider].name}</bdi></div>
      <button onClick={onClose} aria-label={t('common.close')}>×</button>
    </header>
    <main>
      <p className="chat-hint">{t('chat.hint')}</p>
      {!turns.length && !preview && !busy && <div className="chat-suggestions">
        {(['none', 'resources', 'site', 'certificate', 'inspection'] as const).map(key =>
          <button key={key} onClick={() => { setQuestion(t('chat.ask_' + key)); setScope(key); setError('') }}>
            {t('chat.ask_' + key)}
          </button>)}
      </div>}
      {turns.map(turn => <article key={turn.id}>
        <p className="chat-question">{turn.question}</p>
        <section>
          <small>{t(labels[turn.scope])} {turn.domain} {turn.captured && ' · ' + timestamp(turn.captured)}</small>
          <p>{turn.answer.hypothesis}</p>
          <p className="chat-hint">{turn.answer.missing}</p>
          <p><strong>{t('ai.next')} · </strong>{turn.answer.check}</p>
          {!!turn.answer.sources.length && <details>
            <summary>{t('chat.evidence')} · {turn.answer.sources.join(' / ')}</summary>
            <pre dir="ltr">{turn.evidence}</pre>
          </details>}
        </section>
      </article>)}
      <div className="chat-compose" ref={composer}>
        {error && <p role="alert">{t(error)}</p>}
        {busy && <p role="status">{t('common.loading')}</p>}
        {busy || preview ? <>
          <p className="chat-question">{question}</p>
          <small>{t(labels[scope])} {acceptsDomain && domain} {preview?.captured && ' · ' + timestamp(preview.captured)}</small>
          <button onClick={discard}>{t('common.cancel')}</button>
          {preview && <AiPreview provider={provider} body={preview.preview} expiresAt={preview.expires_at_ms}
            onExpire={() => { discard(); setError('ai.previewExpired') }} onSend={send} />}
        </> : <>
          <label>{t('chat.context')}
            <select className="site-logs-select" value={scope} onChange={e => { setScope(e.target.value as Scope); setError('') }}>
              {Object.entries(labels).map(([key, label]) => <option key={key} value={key}>{t(label)}</option>)}
            </select>
          </label>
          {acceptsDomain && <label>{t(scope === 'inspection' ? 'inspection.domain' : 'chat.domain')}
            <input dir="ltr" value={domain} placeholder="example.com" onChange={e => setDomain(e.target.value)} maxLength={253} autoComplete="off" />
          </label>}
          <textarea aria-label={t('chat.title')} value={question} maxLength={600} rows={3} placeholder={t('chat.placeholder')}
            onChange={e => { setQuestion(e.target.value); setError('') }} spellCheck={false} />
          {last && <label className="ai-key-choice"><input type="checkbox" checked={includeLast} onChange={e => setIncludeLast(e.target.checked)} />{t('chat.previous')}</label>}
          <div className="chat-controls">
            <small>{question.length} / 600</small>
            {last && <button onClick={clearHistory}>{t('chat.clear')}</button>}
            <button className="primary" disabled={!question.trim() || (needsDomain && !domain.trim())} onClick={prepare}>{t('chat.preview')}</button>
          </div>
        </>}
      </div>
    </main>
  </dialog>
}
