import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { invoke } from '@tauri-apps/api/core'
import type { Change } from './AlertAnalysis'
import './Knowledge.css'

type Scope = { sessionId: string; domain: string }
type Text = { title: string; solution: string }
export type Case = Text & { revision: string; event: Change }
type Operation =
  | { kind: 'list' }
  | ({ kind: 'create'; event: Change } & Text)
  | ({ kind: 'edit'; revision: string } & Text)
  | { kind: 'delete'; revision: string }

function useKnowledge({ sessionId, domain }: Scope) {
  const [items, setItems] = useState<Case[]>([])
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const sequence = useRef(0)
  async function run(operation: Operation) {
    const id = ++sequence.current
    setBusy(true)
    setError('')
    try {
      const cases = await invoke<Case[]>('ai_knowledge', { sessionId, domain, operation })
      if (sequence.current !== id) return false
      setItems(cases)
      return true
    } catch (reason) {
      if (sequence.current === id) {
        const key = String(reason)
        setError(key === 'expired' ? 'alertAI.stale' :
          ['sensitive', 'caseChanged', 'full'].includes(key) ? 'knowledge.' + key : 'knowledge.error')
      }
      return false
    } finally {
      if (sequence.current === id) setBusy(false)
    }
  }
  useEffect(() => {
    setItems([])
    void run({ kind: 'list' })
    return () => { sequence.current++ }
  }, [sessionId, domain])
  return { items, busy, error, run, clearError: () => setError('') }
}

export function searchCases(items: Case[], query: string, label: (key: string) => string) {
  const terms = query.trim().toLowerCase().split(/\s+/)
  return items.filter(({ title, solution, event }) => {
    const text = [title, solution, event.key, label(event.key)].join(' ').toLowerCase()
    return terms.every(term => text.includes(term))
  })
}

export function relatedCases(items: Case[], target: Change) {
  // Values are comparable only within the same metric or exact service.
  const distance = (item: Case) => Math.abs(item.event.value - target.value)
  return items.filter(({ event }) => event.key === target.key && event.at < target.at)
    .sort((a, b) => Number(b.event.kind === target.kind) - Number(a.event.kind === target.kind) ||
      Number(b.event.limit === target.limit) - Number(a.event.limit === target.limit) ||
      distance(a) - distance(b) || b.event.at - a.event.at).slice(0, 3)
}

function sameEvent(a: Change, b: Change) {
  return a.key === b.key && a.kind === b.kind && a.at === b.at && a.limit === b.limit && a.value === b.value
}

type Display = { label: (key: string) => string; format: (key: string, value: number) => string }
function Description({ item, label, format }: Display & { item: Case }) {
  const { t, i18n } = useTranslation()
  const { event } = item
  return <>
    <strong><bdi>{item.title}</bdi></strong>
    <small>{label(event.key)} · {t('alerts.' + event.kind)} · {format(event.key, event.value)}
      {' · ' + new Date(event.at * 1000).toLocaleString(i18n.language)}</small>
    <p className="case-note" dir="auto">{item.solution}</p>
  </>
}

type EditorProps = {
  item?: Case
  busy: boolean
  cancel: () => void
  save: (text: Text) => void
}

function Editor({ item, busy, cancel, save }: EditorProps) {
  const { t } = useTranslation()
  const [title, setTitle] = useState(item?.title ?? '')
  const [solution, setSolution] = useState(item?.solution ?? '')
  return <form className="case-editor" autoComplete="off" onSubmit={e => {
    e.preventDefault()
    if (!busy && title.trim() && solution.trim()) save({ title: title.trim(), solution: solution.trim() })
  }}>
    <label>{t('knowledge.name')}
      <input required maxLength={80} disabled={busy} value={title} onChange={e => setTitle(e.target.value)} />
    </label>
    <label>{t('knowledge.solution')}
      <textarea required rows={5} maxLength={1200} disabled={busy} value={solution} onChange={e => setSolution(e.target.value)} />
    </label>
    <small>{t('knowledge.privacy')} · {solution.length}/1200</small>
    <div className="alert-actions">
      <button type="button" disabled={busy} onClick={cancel}>{t('common.cancel')}</button>
      <button type="submit" className="primary" disabled={busy || !title.trim() || !solution.trim()}>{t('common.save')}</button>
    </div>
  </form>
}

type MatchesProps = Scope & Display & {
  event: Change
  review?: {
    anchor: Change
    selected: string | null
    choose: (revision: string | null) => void
    locked: boolean
  }
}

export function CaseMatches({ event, review, label, format, ...scope }: MatchesProps) {
  const { t } = useTranslation()
  const { items, busy, error, run, clearError } = useKnowledge(scope)
  const [editing, setEditing] = useState(false)
  const anchor = review?.anchor ?? event
  const own = items.find(item => sameEvent(item.event, anchor))
  const matches = relatedCases(items, anchor)
  if (!review && !matches.length && !own && !error) return null
  const edit = (text: Text) => {
    const operation: Operation = own ? { kind: 'edit', revision: own.revision, ...text } : { kind: 'create', event, ...text }
    void run(operation).then(ok => { if (ok) setEditing(false) })
  }
  return <section className="case-matches">
    <strong>{t('knowledge.title')}</strong>
    {busy && <small role="status">{t('common.loading')}</small>}
    {error && <p role="alert">{t(error)}</p>}
    {own && !editing && <div className="case-card"><Description item={own} label={label} format={format} /></div>}
    {review && (editing
      ? <Editor item={own} busy={busy} save={edit} cancel={() => { clearError(); setEditing(false) }} />
      : <button className="case-add" disabled={busy} onClick={() => setEditing(true)}>
        {t(own ? 'common.edit' : 'knowledge.add')}
      </button>)}
    {!!matches.length && <>
      <strong>{t('knowledge.related')}</strong>
      {review && <small>{t('knowledge.attachHint')}</small>}
      {matches.map(item => <article className="case-card" key={item.revision}>
        <Description item={item} label={label} format={format} />
        {review && <label className="case-select">
          <input type="checkbox" checked={review.selected === item.revision} disabled={review.locked || busy}
            onChange={e => review.choose(e.target.checked ? item.revision : null)} />
          {t('knowledge.attach')}
        </label>}
      </article>)}
    </>}
  </section>
}

export default function Knowledge({ onBack, label, format, ...scope }: Scope & Display & { onBack: () => void }) {
  const { t } = useTranslation()
  const { items, busy, error, run, clearError } = useKnowledge(scope)
  const [query, setQuery] = useState('')
  const [action, setAction] = useState<{ kind: 'edit' | 'delete'; item: Case } | null>(null)
  const main = useRef<HTMLElement>(null)
  const shown = searchCases(items, query, label)
  useEffect(() => { main.current?.closest('dialog')?.scrollTo(0, 0) }, [action])
  const cancel = () => { clearError(); setAction(null) }
  const commit = (op: Operation) => {
    void run(op).then(ok => { if (ok) { setAction(null); setQuery('') } })
  }
  return <main ref={main} className="knowledge">
    <div className="alert-line">
      <button disabled={!!action && busy} onClick={action ? cancel : onBack}>‹ {t('common.back')}</button>
      <h2>{t('knowledge.title')}</h2>
      {!action && <button disabled={busy} onClick={() => void run({ kind: 'list' })}>{t('common.refresh')}</button>}
    </div>
    <small>{t('knowledge.scope')}</small>
    {busy && <small role="status">{t('common.loading')}</small>}
    {error && <p role="alert">{t(error)}</p>}
    {action ? <section>
      {action.kind === 'edit' ? <Editor busy={busy} item={action.item} cancel={cancel}
        save={text => commit({ kind: 'edit', revision: action.item.revision, ...text })} /> : <>
        <Description item={action.item} label={label} format={format} />
        <strong>{t('knowledge.remove')}</strong>
        <div className="alert-actions">
          <button disabled={busy} onClick={cancel}>{t('common.cancel')}</button>
          <button disabled={busy} className="ai-danger" onClick={() => commit({ kind: 'delete', revision: action.item.revision })}>{t('common.delete')}</button>
        </div>
      </>}
    </section> : <>
      <input type="search" aria-label={t('common.search')} placeholder={t('knowledge.search')} value={query}
        autoComplete="off" onChange={e => setQuery(e.target.value)} />
      {!busy && !error && !shown.length && <p>{t(items.length ? 'common.noData' : 'knowledge.empty')}</p>}
      {shown.map(item => <section key={item.revision}>
        <Description item={item} label={label} format={format} />
        <div className="alert-actions">
          <button onClick={() => setAction({ item, kind: 'edit' })}>{t('common.edit')}</button>
          <button onClick={() => setAction({ item, kind: 'delete' })}>{t('common.delete')}</button>
        </div>
      </section>)}
    </>}
  </main>
}
