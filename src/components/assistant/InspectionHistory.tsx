import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { useTranslation } from 'react-i18next'
import type { Snapshot } from './Inspection'
import { metrics, parseHistory, repeated, series, type Metric } from './inspectionTrends'

type Props = {
  sessionId: string
  domain: string
  onClear: () => void
  children: (snapshot: Snapshot, previous: Snapshot | null) => React.ReactNode
}

export default function InspectionHistory({ sessionId, domain, onClear, children }: Props) {
  const { t, i18n } = useTranslation()
  const [rows, setRows] = useState<Snapshot[]>([])
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [metric, setMetric] = useState<Metric>('cpu')
  const [selected, setSelected] = useState(0)
  const [baseline, setBaseline] = useState(1)
  const [attempt, setAttempt] = useState(0)

  useEffect(() => {
    let active = true
    setBusy(true)
    setConfirm(false)
    setError('')
    setRows([])
    invoke<unknown>('ai_history', { sessionId, domain }).then(parseHistory).then(data => {
      if (!active) return
      setRows(data)
      setSelected(0)
      setBaseline(1)
    }).catch(e => {
      if (active) setError(e === 'unsupported' ? 'chat.unsupported' : 'historyAI.error')
    }).finally(() => { if (active) setBusy(false) })
    return () => { active = false }
  }, [sessionId, domain, attempt])

  async function clear() {
    if (busy || !confirm) return
    setBusy(true)
    setConfirm(false)
    try {
      await invoke('ai_clear_history', { sessionId, domain })
      setRows([])
      setError('')
      onClear()
    } catch {
      setError('historyAI.error')
    } finally {
      setBusy(false)
    }
  }

  if (busy) return <p role="status">{t('common.loading')}</p>
  const labels: Record<string, string> = {
    cpu: t('monitor.cpu'), memory: t('monitor.memory'), root: t('dashboard.disk') + ' /',
    load: t('monitor.loadAverage'), inode: 'Inode /', swap: t('monitor.swap'),
  }
  const stamp = (index: number) => '#' + (rows.length - index) + ' · ' +
    new Date(rows[index].captured * 1000).toLocaleString(i18n.language)
  const options = rows.map((_, i) => <option key={i} value={i}>{stamp(i)}</option>)
  function select(i: number) {
    setSelected(i)
    setBaseline(i + 1)
  }
  function describe(key: string) {
    const [type, name] = key.split('/')
    if (type === 'resource') return labels[name]
    if (type === 'site') return 'HTTP 502'
    if (type === 'cert') return t('certAI.' + name)
    return name + ' · ' + t(type === 'failed' ? 'inspection.failed' : 'ai.inactive')
  }
  const format = (value: number | null) => value == null ? '—' : value + '%'
  const values = series(rows, metric)
  const issues = repeated(rows)
  const active = rows[selected]
  const earlier = rows[baseline] ?? null
  return <>
    <small>{t('historyAI.scope')}</small>
    {error && <>
      <p role="alert">{t(error)}</p>
      <button onClick={() => setAttempt(x => x + 1)}>{t('common.retry')}</button>
    </>}
    {!rows.length && !error && <p>{t('historyAI.empty')}</p>}
    {(rows.length > 0 || error === 'historyAI.error') && <div className="history-actions">
      {confirm ? <>
        <p>{t('historyAI.confirm')}</p>
        <button onClick={() => setConfirm(false)}>{t('common.cancel')}</button>
        <button className="ai-danger" onClick={clear}>{t('common.confirm')}</button>
      </> : <button onClick={() => setConfirm(true)}>{t('historyAI.clear')}</button>}
    </div>}
    {active && <>
      <section className="history-view">
        <div className="history-heading">
          <strong>{t('historyAI.trend')}</strong>
          <select className="site-logs-select" value={metric} aria-label={t('historyAI.trend')}
            onChange={e => setMetric(e.target.value as Metric)}>
            {metrics.map(key => <option key={key} value={key}>{labels[key]}</option>)}
          </select>
        </div>
        <div className="history-bars" dir="ltr">
          {values.map((value, i) => {
            const index = rows.length - 1 - i
            const title = stamp(index) + ' · ' + format(value)
            return <button key={index} title={title} aria-label={title} aria-pressed={index === selected}
              data-compare={index === baseline} onClick={() => select(index)}>
              {value == null ? '–' : <span style={{ height: value + '%' }} />}
            </button>
          })}
        </div>
        <small>{t('historyAI.order')}</small>
        <strong>{labels[metric]} · <bdi>{earlier && format(values[rows.length - 1 - baseline]) + ' → '}{format(values[rows.length - 1 - selected])}</bdi></strong>
        <label>{t('historyAI.report')}
          <select className="site-logs-select" value={selected} onChange={e => select(Number(e.target.value))}>{options}</select>
        </label>
        {selected < rows.length - 1 && <label>{t('historyAI.compare')}
          <select className="site-logs-select" value={baseline} onChange={e => setBaseline(Number(e.target.value))}>
            <option value={rows.length}>{t('common.disabled')}</option>
            {options.slice(selected + 1)}
          </select>
        </label>}
      </section>
      {issues.length > 0 && <section className="history-view">
        <strong>{t('historyAI.repeated')}</strong>
        {issues.map(([key, n]) => <div className="history-issue" key={key}>
          <span>{describe(key)}</span><b dir="ltr">{n} / {rows.length}</b>
        </div>)}
        <small>{t('historyAI.frequency')}</small>
      </section>}
      {children(active, earlier)}
    </>}
  </>
}
