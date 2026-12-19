import type { Snapshot } from './Inspection'

const resources = ['cpu', 'memory', 'load', 'root', 'inode', 'swap'] as const
export const metrics = ['cpu', 'memory', 'root', 'inode', 'swap'] as const
export type Metric = typeof metrics[number]
const states = ['normal', 'attention', 'incomplete', 'skipped']
const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)
const count = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0

function sample(x: unknown) {
  return record(x) && ['ok', 'unavailable', 'unverified'].includes(String(x.state))
    && typeof x.truncated === 'boolean' && count(x.recent) && count(x.unknown)
}

// SQLite may contain records from another version. Reject incompatible shapes
// before rendering them or interpreting unavailable measurements as zero.
function valid(row: Snapshot) {
  if (!record(row) || !count(row.captured) || !record(row.evidence)) return false
  const { resources: host, services, site, certificate } = row.evidence
  if (![host, services, site, certificate].every(f => record(f) && states.includes(f.state)
    && (f.data === null || record(f.data)))) return false
  const r = host.data
  if (r && (!Array.isArray(r.alerts) || !r.alerts.every(a => resources.includes(a))
    || !(r.cores === null || count(r.cores)) || typeof r.swap_disabled !== 'boolean'
    || !(r.load === null || (Array.isArray(r.load) && r.load.length === 3 && r.load.every(Number.isFinite)))
    || !metrics.every(m => {
      const v = r[`${m}_pct`]
      return v === null || (count(v) && v <= 100)
    }))) return false
  if (services.data && !Object.values(services.data).every(s => ['active', 'inactive', 'failed', 'unknown'].includes(s))) return false
  const log = site.data
  if (log && (!sample(log.access) || !sample(log.error)
    || ![log.http_502, log.refused, log.timed_out, log.missing_socket].every(count))) return false
  const c = certificate.data
  return !c || (['unknown', 'valid', 'soon', 'future', 'expired'].includes(c.validity)
    && (c.expires === null || count(c.expires)) && (c.days_left === null || Number.isSafeInteger(c.days_left))
    && (c.covers === null || typeof c.covers === 'boolean'))
}

export function parseHistory(rows: unknown): Snapshot[] {
  if (!Array.isArray(rows) || rows.length > 30 || !rows.every(valid)) throw new Error('storage')
  return rows
}

export function series(rows: Snapshot[], metric: Metric) {
  // IPC returns newest first. Display bars in insertion order, gaps included.
  return rows.map(r => r.evidence.resources.data?.[`${metric}_pct`] ?? null).reverse()
}

export function repeated(rows: Snapshot[]) {
  const counts = new Map<string, number>()
  for (const { evidence: e } of rows) {
    const keys = new Set<string>()
    for (const name of e.resources.data?.alerts ?? []) keys.add('resource/' + name)
    for (const [name, state] of Object.entries(e.services.data ?? {})) {
      if (state === 'inactive' || state === 'failed') keys.add(state + '/' + name)
    }
    if (e.site.data?.http_502) keys.add('site/502')
    const cert = e.certificate.data
    if (cert?.covers === false) keys.add('cert/mismatch')
    if (cert && ['expired', 'future', 'soon'].includes(cert.validity)) keys.add('cert/' + cert.validity)
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return [...counts].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1])
}
