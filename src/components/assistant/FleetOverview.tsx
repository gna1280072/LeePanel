import { useEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { invoke } from '@tauri-apps/api/core'
import {
  comparableHosts, createSampler, fleetRow, visibleRows, meters,
  type Host, type Result, type Snapshot, type FleetRow, type Filter, type Sort,
} from './fleet'
import './FleetOverview.css'
import FleetRisk, { useMeterLabels } from './FleetRisk'

type Props = {
  hosts: Host[]
  onOpen: (host: Host) => void
  onClose: () => void
}

export function ServerRow({ row, onOpen }: { row: FleetRow; onOpen: Props['onOpen'] }) {
  const { t, i18n } = useTranslation()
  const { host, data, online, loading, attention, incomplete, open, high } = row
  const r = data?.resources
  const labels = useMeterLabels()
  const stamp = (ts: number) => new Date(ts * 1000).toLocaleString(i18n.language)
  const describe = (key: string) => key.startsWith('service/') ? key.slice(8) : labels[key]
  const status = loading ? 'common.loading' : !r ? 'ai.failed' : attention ? 'inspection.attention' :
    incomplete ? 'inspection.incomplete' : 'fleet.below'
  return <article className="fleet-row" data-attention={attention}>
    <div className="fleet-identity">
      <div className="fleet-server">
        <strong><bdi>{host.name}</bdi></strong>
        <span className="fleet-state" data-status={host.status}>{t('fleet.' + host.status)}</span>
      </div>
      <bdi>{host.address}</bdi>
      {online && <small className="fleet-sample">
        {t(status)} {data?.captured && ' · ' + stamp(data.captured)}
      </small>}
    </div>
    {online && <div className="fleet-observations">
      <div className="fleet-meters">
        {meters.map(key => {
          const value = r?.[`${key}_pct`]
          const disabled = key === 'swap' && r?.swap_disabled
          const limit = data?.limits[key]
          return <div key={key} className="fleet-meter" data-high={high.includes(key)}
            title={limit != null ? t('alerts.rules') + ' ≥ ' + limit + '%' : undefined}>
            <span>{labels[key]}</span>
            <b>{high.includes(key) && '▲ '}{disabled ? t('common.disabled') : value == null ? '—' : value + '%'}</b>
            <div aria-hidden="true">{value != null && <i style={{ width: value + '%' }} />}</div>
          </div>
        })}
      </div>
      {!loading && <div className="fleet-notes">
        {r && <span data-high={high.includes('load')}>{labels.load} · <bdi>{r.load?.join(' / ') ?? '—'}</bdi>
          {r.cores != null && ' · ' + r.cores + ' ' + t('dashboard.cores')}</span>}
        {!!high.length && <span data-high="true">{t('fleet.high')} · {high.map(describe).join(', ')}</span>}
        {data?.alerts === null ? <span>{t('fleet.defaultLimits')}</span>
          : incomplete && <span>{t('inspection.incomplete')}</span>}
      </div>}
    </div>}
    {online && <div className="fleet-alerts">
      <small>{t('alerts.active')}</small>
      <b data-open={!!open.length}>{loading ? '…' : !data?.alerts ? t('ai.unknown') :
        data.alerts.captured == null && !open.length ? t('alerts.notChecked') : open.length}</b>
      {open.length > 0 && <span>{open.map(describe).join(', ')}</span>}
      {data?.alerts?.captured && <small>{stamp(data.alerts.captured)}</small>}
      {data?.alerts?.incomplete && <small>{t('fleet.partialCheck')}</small>}
    </div>}
    {(online || host.status === 'offline') && <button className="fleet-open" onClick={() => onOpen(host)}>
      {t(online ? 'fleet.switch' : 'common.connect')}
    </button>}
  </article>
}

export default function FleetOverview({ hosts, onOpen, onClose }: Props) {
  const { t } = useTranslation()
  const dialog = useRef<HTMLDialogElement>(null)
  const [results, setResults] = useState(new Map<string, Result>())
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [sort, setSort] = useState<Sort>('risk')
  const [comparing, setComparing] = useState(false)
  const sampler = useMemo(() => createSampler(
    sessionId => invoke<Snapshot>('ai_server_overview', { sessionId }),
    (id, result) => setResults(old => {
      const next = new Map(old)
      if (result) next.set(id, result)
      else next.delete(id)
      return next
    }),
  ), [])

  useEffect(() => {
    const el = dialog.current!
    el.showModal()
    return () => { sampler.close(); el.close() }
  }, [sampler])
  useEffect(() => { sampler.sync(hosts) }, [sampler, hosts])

  const rows = hosts.map(h => fleetRow(h, results.get(h.id)))
  const shown = visibleRows(rows, filter, sort, query)
  const counts: Record<Filter, number> = {
    all: rows.length,
    connected: rows.filter(r => r.online).length,
    attention: rows.filter(r => r.attention).length,
    incomplete: rows.filter(r => r.incomplete).length,
    offline: rows.filter(r => r.host.status === 'offline').length,
  }
  const progress = rows.filter(r => r.loading).length
  const labels: Record<Filter, string> = {
    all: t('sidebar.servers'), connected: t('fleet.connected'), offline: t('fleet.offline'),
    attention: t('inspection.attention'), incomplete: t('inspection.incomplete'),
  }
  return <dialog className="fleet" ref={dialog} onCancel={onClose} aria-label={t('fleet.title')}>
    <div className="fleet-body">
      <header>
        <h2>{t(comparing ? 'fleetAI.title' : 'fleet.title')}</h2>
        {comparing ? <button className="fleet-back" onClick={() => setComparing(false)}>{t('common.back')}</button> : <>
          <button className="fleet-compare" disabled={!!progress} onClick={() => setComparing(true)}>{t('fleetAI.title')}</button>
          <button className="fleet-refresh" disabled={!!progress || !counts.connected} onClick={() => sampler.sync(hosts, true)}>
            ↻ {progress ? t('common.refreshing') + ' ' + (counts.connected - progress) + '/' + counts.connected : t('common.refresh')}
          </button>
        </>}
        <button className="fleet-close" aria-label={t('common.close')} onClick={onClose}>×</button>
      </header>
      {comparing ? <FleetRisk rows={comparableHosts(shown)} /> : <>
        <p>{t('fleet.hint')}</p>
        <div className="fleet-stats" aria-live="polite">
          {(Object.keys(counts) as Filter[]).map(key =>
            <button key={key} data-filter={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>
              <span>{labels[key]}</span><b>{counts[key]}</b>
            </button>)}
        </div>
        <div className="fleet-tools">
          <input type="search" placeholder={t('fleet.search')} aria-label={t('fleet.search')}
            autoComplete="off" value={query} onChange={e => setQuery(e.target.value)} />
          <select value={sort} aria-label={t('fleet.sort')} onChange={e => setSort(e.target.value as Sort)}>
            <option value="risk">{t('fleet.risk')}</option>
            <option value="name">{t('sidebar.serverName')} ↑</option>
            <option value="cpu">{t('monitor.cpu')} ↓</option>
            <option value="memory">{t('monitor.memory')} ↓</option>
            <option value="root">{t('dashboard.disk')} / ↓</option>
          </select>
        </div>
        {sort === 'risk' && <small>{t('fleet.order')}</small>}
        <div className="fleet-list">
          {!shown.length && <p>{t(hosts.length ? 'fleet.none' : 'sidebar.clickToAdd')}</p>}
          {shown.map(row => <ServerRow key={row.host.id} row={row} onOpen={onOpen} />)}
        </div>
      </>}
    </div>
  </dialog>
}
