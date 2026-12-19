import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { useTranslation } from 'react-i18next'
import './SiteDiagnosis.css'

type KeyStatus = 'checking' | 'saved' | 'empty' | 'keyring'
type Action = 'save' | 'delete' | 'test'

export const providers = {
  qwen: { name: 'Qwen Plus', host: 'dashscope.aliyuncs.com' },
  deepseek: { name: 'DeepSeek Flash', host: 'api.deepseek.com' },
}
export type Provider = keyof typeof providers
const preference = 'leePanel.ai.provider'
let current: Provider = 'qwen'
try {
  if (localStorage.getItem(preference) === 'deepseek') current = 'deepseek'
} catch { /* Use a session-only preference when storage is unavailable. */ }
export function activeProvider() { return current }

function useKeyStatus(provider: Provider) {
  const [status, setStatus] = useState<KeyStatus>('checking')
  useEffect(() => {
    let active = true
    invoke<boolean>('ai_key_status', { provider }).then(hasKey => {
      if (active) setStatus(hasKey ? 'saved' : 'empty')
    }).catch(() => {
      if (active) setStatus('keyring')
    })
    return () => { active = false }
  }, [provider])
  return [status, setStatus] as const
}

export type KeyChoice = { useSaved: true; apiKey: null } | { useSaved: false; apiKey: string }

// Match the backend's validation before consuming a single-use approval.
export function validApiKey(value: string) {
  return /^sk-[!-~]{1,253}$/.test(value.trim())
}

export function previewSeconds(deadline: number | null, now = Date.now()) {
  return deadline && Number.isFinite(deadline) ? Math.max(0, Math.ceil((deadline - now) / 1000)) : 0
}

type PreviewProps = {
  body: string
  provider: Provider
  expiresAt: number | null
  onExpire: () => void
  onSend: (choice: KeyChoice) => void
}

// A diagnosis starts the clock when the sample is ready, even if the user
// reads the local findings before opening the preview.
export function AiPreview({ collapsed = false, ...props }: PreviewProps & { collapsed?: boolean }) {
  const { expiresAt, onExpire } = props
  const [remaining, setRemaining] = useState(() => previewSeconds(expiresAt))
  const expired = useEffectEvent(onExpire)
  useEffect(() => {
    let timer: number
    const tick = () => {
      window.clearTimeout(timer)
      const ms = (expiresAt ?? 0) - Date.now()
      if (ms <= 0 || !Number.isFinite(ms)) {
        setRemaining(0)
        expired()
        return
      }
      if (!collapsed) setRemaining(previewSeconds(expiresAt))
      timer = window.setTimeout(tick, collapsed ? ms : Math.min(ms, 1000))
    }
    tick()
    document.addEventListener('visibilitychange', tick)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', tick)
    }
  }, [expiresAt, collapsed])

  return collapsed || !remaining || !previewSeconds(expiresAt) ? null : <PreviewForm {...props} remaining={remaining} />
}

// Only an opened preview checks the keyring. Passwords never enter React state.
function PreviewForm({ body, provider, expiresAt, onExpire, onSend, remaining }: PreviewProps & { remaining: number }) {
  const { t } = useTranslation()
  const [status] = useKeyStatus(provider)
  const [override, setOverride] = useState(false)
  const [invalid, setInvalid] = useState(false)
  const useSaved = status === 'saved' && !override
  const input = useRef<HTMLInputElement>(null)
  const { request, content } = useMemo(() => {
    const data = JSON.parse(body)
    const facts = data.messages?.[1]?.content
    return { request: JSON.stringify(data, null, 2), content: facts && JSON.stringify(JSON.parse(facts), null, 2) }
  }, [body])

  function submit(event: React.FormEvent) {
    event.preventDefault()
    if (!previewSeconds(expiresAt)) return onExpire()
    if (status === 'checking') return
    if (useSaved) return onSend({ useSaved: true, apiKey: null })
    if (!input.current) return
    const apiKey = input.current.value.trim()
    if (!validApiKey(apiKey)) {
      setInvalid(true)
      input.current.focus()
      return
    }
    input.current.value = ''
    onSend({ useSaved: false, apiKey })
  }

  return <form onSubmit={submit} autoComplete="off">
    <strong>{providers[provider].name} · {providers[provider].host}</strong>
    <p>{t('ai.notice')}</p>
    {content && <pre dir="ltr">{content}</pre>}
    <details>
      <summary>{t('chat.full')}</summary>
      <pre dir="ltr">{request}</pre>
    </details>
    {status === 'checking' && <small>{t('common.loading')}</small>}
    {status === 'keyring' && <small>{t('aiSettings.keyring')}</small>}
    {status === 'saved' && <label className="ai-key-choice">
      <input type="checkbox" checked={useSaved} onChange={e => { setInvalid(false); setOverride(!e.target.checked) }} />
      {t('aiSettings.useSaved')}
    </label>}
    {!useSaved && status !== 'checking' && <label>{t('aiSettings.once')}
      <input ref={input} type="password" required autoComplete="off" maxLength={256} dir="ltr" placeholder="sk-…"
        aria-invalid={invalid} onInput={() => setInvalid(false)} />
      {invalid && <small role="alert">{t('ai.keyFormat')}</small>}
    </label>}
    <small className="ai-countdown" role="timer" aria-live="off" data-urgent={remaining <= 15}>
      {t('ai.remaining', { seconds: remaining })}
    </small>
    <button type="submit" disabled={status === 'checking'} className="primary">{t('ai.send', { model: providers[provider].name })}</button>
  </form>
}

export default function AiSettings({ onClose }: { onClose: () => void }) {
  const [provider, setProvider] = useState(activeProvider)
  function select(next: Provider) {
    current = next
    try { localStorage.setItem(preference, next) } catch { /* session only */ }
    setProvider(next)
  }
  return <Profile key={provider} provider={provider} select={select} onClose={onClose} />
}

function Profile({ provider, select, onClose }: { provider: Provider; select: (p: Provider) => void; onClose: () => void }) {
  const { t } = useTranslation()
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const [status, setStatus] = useKeyStatus(provider)
  const [busy, setBusy] = useState<Action | null>(null)
  const [confirm, setConfirm] = useState<'save' | 'delete' | null>(null)
  const [hasInput, setHasInput] = useState(false)
  const [problem, setProblem] = useState('')
  const [result, setResult] = useState('')
  const saved = status === 'saved'
  const locked = !!busy || status === 'checking'

  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => el.close()
  }, [])

  async function run(action: Action) {
    if (locked || !input.current) return
    setResult('')
    setProblem('')
    if (action !== 'delete' && (action === 'save' || hasInput) && !validApiKey(input.current.value)) {
      setProblem('ai.keyFormat')
      input.current.focus()
      return
    }
    if (saved && action !== 'test' && confirm !== action) {
      setConfirm(action)
      return
    }
    setConfirm(null)
    setBusy(action)
    try {
      if (action === 'test') {
        const apiKey = input.current.value.trim()
        await invoke('ai_key_test', { provider, useSaved: saved && !apiKey, apiKey: apiKey || null })
        setResult('tested')
      } else {
        if (action === 'delete') {
          await invoke('ai_key_delete', { provider })
          setStatus('empty')
          setResult('deleted')
        } else {
          await invoke('ai_key_save', { provider, apiKey: input.current.value.trim() })
          setStatus('saved')
          setResult('stored')
        }
        if (input.current) input.current.value = ''
        setHasInput(false)
      }
    } catch (err) {
      const code = String(err)
      if (code === 'missingKey') setStatus('empty')
      if (code === 'keyring') setStatus('keyring')
      if (code === 'auth' || code === 'limit') setProblem('ai.' + code)
      else if (code === 'missingKey' || code === 'keyring') setProblem('aiSettings.' + code)
      else setProblem(action === 'test' ? 'aiSettings.testFailed' : 'aiSettings.keyring')
    } finally {
      setBusy(null)
    }
  }

  return <dialog className="site-diagnosis ai-settings" ref={dialog} aria-label={t('aiSettings.title')} onCancel={onClose}>
    <header>
      <h2>{t('aiSettings.title')}</h2>
      <button onClick={onClose} aria-label={t('common.close')}>×</button>
    </header>
    <main>
      <section>
        <div className="ai-profile"><strong>{t('certAI.model')}</strong>
          <small className={saved ? 'has-key' : ''}>{status === 'checking' ? t('common.loading') : t('aiSettings.' + status)}</small>
        </div>
        <select className="site-logs-select" aria-label={t('certAI.model')} disabled={locked || !!confirm}
          value={provider} onChange={e => select(e.target.value as Provider)}>
          <option value="qwen">Qwen Plus · {t('aiSettings.beijing')}</option>
          <option value="deepseek">DeepSeek Flash</option>
        </select>
        <bdi>{providers[provider].host}</bdi>
        <p>{t('aiSettings.privacy')}</p>
      </section>
      <label>{saved ? t('aiSettings.replace') : 'API Key'}
        <input type="password" ref={input} dir="ltr" autoComplete="off" maxLength={256} placeholder="sk-…"
          disabled={locked || !!confirm} onInput={e => {
            setHasInput(!!e.currentTarget.value.trim())
            setProblem('')
            setResult('')
          }} />
      </label>
      {confirm ? <section className="diag-summary">
        <strong>{t(confirm === 'delete' ? 'aiSettings.removePrompt' : 'aiSettings.replacePrompt')}</strong>
        <div className="ai-key-actions">
          <button onClick={() => setConfirm(null)}>{t('common.cancel')}</button>
          <button className={confirm === 'delete' ? 'ai-danger' : 'primary'} onClick={() => run(confirm)}>{t('common.confirm')}</button>
        </div>
      </section> : <>
        <div className="ai-key-actions">
          <button disabled={locked || !hasInput} className="primary" onClick={() => run('save')}>{t('common.save')}</button>
          {saved && <button disabled={locked} className="ai-danger" onClick={() => run('delete')}>{t('common.delete')}</button>}
        </div>
        <hr />
        <p>{t('aiSettings.testHint')}</p>
        <button disabled={locked || (!hasInput && !saved)} onClick={() => run('test')}>
          {t(saved && !hasInput ? 'aiSettings.testSaved' : 'aiSettings.test')}
        </button>
      </>}
      <div aria-live="polite">
        {busy && <small>{t('common.loading')}</small>}
        {result && <p className="has-key">{t('aiSettings.' + result)}</p>}
        {problem && <p role="alert">{t(problem)}</p>}
      </div>
    </main>
  </dialog>
}
