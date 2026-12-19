import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { meters, riskFindings, type Comparable } from './fleet'
import StoredAnalysis from './StoredAnalysis'

export function useMeterLabels(): Record<string, string> {
  const { t } = useTranslation()
  return {
    cpu: t('monitor.cpu'), memory: t('monitor.memory'), root: t('dashboard.disk') + ' /',
    inode: 'Inode /', swap: t('monitor.swap'), load: t('monitor.loadAverage'),
  }
}

export default function FleetRisk({ rows }: { rows: Comparable[] }) {
  const { t } = useTranslation()
  const [ids, setIds] = useState(() => rows.slice(0, 3).map(r => r.data.snapshot_id))
  const selected = rows.filter(r => ids.includes(r.data.snapshot_id))
  const toggle = (id: string) => {
    const current = selected.map(r => r.data.snapshot_id)
    setIds(current.includes(id) ? current.filter(x => x !== id) : [...current, id].slice(0, 3))
  }

  return <div className="fleet-risk">
    <p>{t('fleetAI.choose')}</p>
    {rows.length < 2 ? <p role="status">{t('fleetAI.empty')}</p> : <>
      <div className="fleet-options">
        {rows.map(row => {
          const { host, data, attention } = row
          const index = selected.indexOf(row)
          const checked = index !== -1
          return <label key={data.snapshot_id} data-selected={checked}>
            <input type="checkbox" checked={checked} disabled={!checked && selected.length >= 3}
              onChange={() => toggle(data.snapshot_id)} />
            <span>{checked && <b>E{index + 1} · </b>}<bdi>{host.name}</bdi> {attention && <small>{t('inspection.attention')}</small>}
              <small><bdi>{host.address}</bdi></small></span>
          </label>
        })}
      </div>
      {selected.length >= 2 && <Comparison key={JSON.stringify(selected.map(r => r.data.snapshot_id))} rows={selected} />}
    </>}
  </div>
}

// Remount on any change in the ordered snapshot IDs. This also discards an
// outstanding preview, in-flight request, or answer for a previous selection.
function Comparison({ rows }: { rows: Comparable[] }) {
  const { t, i18n } = useTranslation()
  const labels = useMeterLabels()
  const findings = riskFindings(rows)
  const [source] = useState(() => ({
    command: 'ai_fleet_analysis' as const,
    args: { targets: rows.map(r => ({ sessionId: r.host.sessionId, snapshotId: r.data.snapshot_id })) },
  }))
  const stamp = (ts: number | null) => ts ? new Date(ts * 1000).toLocaleString(i18n.language) : ''

  return <>
    <p>{t('fleet.order')} {t('fleetAI.legend')}</p>
    <table>
      <thead><tr>
        <th scope="col">{t('fleet.risk')}</th>
        {rows.map(({ host, data, incomplete }, i) => <th scope="col" key={host.id}>
          <b>E{i + 1}</b> <bdi>{host.name}</bdi>
          <small>{stamp(data.captured)}</small>
          {data.alerts === null ? <small>{t('fleet.defaultLimits')}</small>
            : incomplete && <small>{t('inspection.incomplete')}</small>}
        </th>)}
      </tr></thead>
      <tbody>
        {([...meters, 'load'] as const).map(m => <tr key={m}>
          <th scope="row">{labels[m]}</th>
          {rows.map(({ host, data, high }) => {
            const r = data.resources
            const load = m === 'load'
            const value = load ? r.load?.[0] : r[`${m}_pct`]
            const limit = load ? r.cores : data.limits[m]
            const unit = load ? '' : '%'
            return <td key={host.id} data-high={high.includes(m)}>
              {m === 'swap' && r.swap_disabled ? t('common.disabled') : value == null ? '—' :
                <bdi>{high.includes(m) && '▲ '}{value}{unit} / {limit == null ? '—' : limit + unit}</bdi>}
            </td>
          })}
        </tr>)}
        <tr><th scope="row">{t('alerts.active')}</th>
          {rows.map(({ host, open, data: { alerts } }) => <td key={host.id} data-open={!!open.length}>
            {!alerts ? t('ai.unknown') : !alerts.captured && !open.length ? t('alerts.notChecked') : open.length}
            {alerts?.captured && <small>{stamp(alerts.captured)}</small>}
            {alerts?.incomplete && <small>{t('fleet.partialCheck')}</small>}
          </td>)}
        </tr>
      </tbody>
    </table>
    <h3>{t('fleetAI.checks')}</h3>
    {findings.length === 0 && <p>{t(rows.some(r => r.incomplete) ? 'inspection.incomplete' : 'fleet.below')}</p>}
    {findings.map(({ key, high, open }) => <article className="fleet-finding" key={key}>
      <div>
        <strong>{labels[key] ?? key.slice(8)}</strong>
        {!!high.length && <span>{t('fleet.high')} · <bdi>{high.join(' / ')}</bdi></span>}
        {!!open.length && <span>{t('alerts.active')} · <bdi>{open.join(' / ')}</bdi></span>}
      </div>
      <p>{t(key.startsWith('service/') ? 'alertAI.service' : 'health.' + key)}</p>
    </article>)}
    <p>{t('fleetAI.privacy')}</p>
    <StoredAnalysis sessionId={rows[0].host.sessionId} domain="" source={source}>
      {(_, answer) => answer && <strong>{rows.map(({ host }, i) =>
        <bdi key={host.id}>E{i + 1} · {host.name}　</bdi>)}</strong>}
    </StoredAnalysis>
  </>
}
