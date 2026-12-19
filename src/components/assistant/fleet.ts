import type { Resources } from './ResourceDiagnosis'

type SavedHost = { id: string; name: string; host: string; username: string; port: number }
export type FleetSession = { id: string; name: string; address: string; sessionId: string; reconnecting: boolean }
export type Host = {
  id: string
  name: string
  address: string
  status: 'connected' | 'connecting' | 'reconnecting' | 'offline'
  sessionId?: string
}
export const meters = ['cpu', 'memory', 'root', 'inode', 'swap'] as const
export type Meter = typeof meters[number]
export type Snapshot = {
  snapshot_id: string | null
  captured: number | null
  resources: Resources | null
  limits: Record<Meter, number>
  alerts: { captured: number | null; keys: string[]; incomplete: boolean } | null
}
export type Result = { sessionId: string; data: Snapshot | null }
export type Filter = 'all' | 'connected' | 'attention' | 'incomplete' | 'offline'
export type Sort = 'risk' | 'name' | 'cpu' | 'memory' | 'root'

export function fleetHosts(saved: SavedHost[], sessions: FleetSession[], connected: Set<string>, connecting?: string | null) {
  // Project only display fields, including when the original list carries credentials.
  const hosts = new Map<string, Host>()
  for (const c of saved) {
    hosts.set(c.id, {
      id: c.id, name: c.name || c.host, address: c.username + '@' + c.host + ':' + c.port,
      status: connecting === c.id ? 'connecting' : 'offline',
    })
  }
  for (const s of sessions) {
    if (!connected.has(s.id) && !s.reconnecting) continue
    const host: Host = { id: s.id, name: s.name, address: s.address, status: s.reconnecting ? 'reconnecting' : 'connected' }
    if (host.status === 'connected') host.sessionId = s.sessionId
    hosts.set(s.id, host)
  }
  return [...hosts.values()]
}

export function incompleteResources(data: Snapshot) {
  const r = data.resources
  return !r || !data.alerts || !r.load || !r.cores ||
    meters.some(m => r[`${m}_pct`] == null && !(m === 'swap' && r.swap_disabled))
}

export function fleetRow(host: Host, result?: Result) {
  const online = host.status === 'connected'
  const current = online && result && result.sessionId === host.sessionId ? result : undefined
  const loading = online && !current
  const data = current?.data
  const r = data?.resources
  const high = r?.alerts ?? []
  const open = data?.alerts?.keys ?? []
  const incomplete = online && !loading && (!data || incompleteResources(data) || !!data.alerts?.incomplete)
  const attention = high.length > 0 || open.length > 0
  const peak = Math.max(-1, ...meters.map(m => r?.[`${m}_pct`] ?? -1))
  return { host, online, loading, data, high, open, attention, incomplete, peak }
}
export type FleetRow = ReturnType<typeof fleetRow>

export type Comparable = FleetRow & {
  host: Host & { sessionId: string }
  data: Snapshot & { snapshot_id: string; resources: Resources }
}

export function comparableHosts(shown: FleetRow[]) {
  const seen = new Set<string>()
  return visibleRows(shown, 'connected', 'risk', '').filter((row): row is Comparable => {
    const id = row.host.sessionId
    if (!id || seen.has(id) || !row.data?.snapshot_id || !row.data.resources) return false
    seen.add(id)
    return true
  })
}

// Preserve the same host order as the AI evidence. An open event from the
// last check must never count as another breach in the current sample.
export function riskFindings(rows: Comparable[]) {
  const issues = new Map<string, { key: string; high: string[]; open: string[] }>()
  rows.forEach((row, i) => {
    for (const field of ['high', 'open'] as const) {
      for (const key of new Set<string>(row[field])) {
        const issue = issues.get(key) ?? { key, high: [], open: [] }
        issue[field].push('E' + (i + 1))
        issues.set(key, issue)
      }
    }
  })
  return [...issues.values()].sort((a, b) => b.high.length - a.high.length || b.open.length - a.open.length)
}

export function visibleRows(rows: FleetRow[], filter: Filter, sort: Sort, search: string) {
  const query = search.trim().toLowerCase()
  return rows.filter(row => {
    if (filter === 'offline' ? row.host.status !== 'offline' : filter === 'connected' ? !row.online :
      filter !== 'all' && !row[filter]) return false
    return (row.host.name + ' ' + row.host.address).toLowerCase().includes(query)
  }).sort((a, b) => {
    const name = a.host.name.localeCompare(b.host.name, undefined, { numeric: true })
    if (sort === 'name') return name
    if (sort !== 'risk') return (b.data?.resources?.[`${sort}_pct`] ?? -1) - (a.data?.resources?.[`${sort}_pct`] ?? -1) || name
    return Number(b.online) - Number(a.online) || b.open.length - a.open.length ||
      b.high.length - a.high.length || Number(b.incomplete) - Number(a.incomplete) || b.peak - a.peak || name
  })
}

// One queue per open dialog. Removing a host invalidates its job by identity,
// including when a reconnect later reuses the same backend session ID.
export function createSampler(read: (sessionId: string) => Promise<Snapshot>, publish: (id: string, result?: Result) => void) {
  type Job = { id: string; sessionId: string }
  const jobs = new Map<string, Job>()
  const queue: Job[] = []
  let running = 0
  function pump() {
    while (running < 3 && queue.length) {
      const job = queue.shift()!
      if (jobs.get(job.id) !== job) continue
      running++
      void read(job.sessionId).catch(() => null).then(data => {
        if (jobs.get(job.id) === job) publish(job.id, { sessionId: job.sessionId, data })
      }).finally(() => { running--; pump() })
    }
  }
  function sync(hosts: Host[], refresh = false) {
    const online = new Map(hosts.filter(h => h.status === 'connected' && h.sessionId).map(h => [h.id, h.sessionId!]))
    for (const [id, job] of jobs) {
      if (refresh || online.get(id) !== job.sessionId) {
        jobs.delete(id)
        publish(id)
      }
    }
    for (const [id, sessionId] of online) {
      if (jobs.has(id)) continue
      const job = { id, sessionId }
      jobs.set(id, job)
      queue.push(job)
    }
    // Let StrictMode dispose its first mount before starting remote work.
    queueMicrotask(pump)
  }
  return { sync, close() { jobs.clear(); queue.length = 0 } }
}
