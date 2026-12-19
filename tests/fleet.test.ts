import { describe, expect, it, vi } from 'vitest'
import { comparableHosts, createSampler, fleetHosts, fleetRow, riskFindings, visibleRows, type Host, type Snapshot } from '../src/components/assistant/fleet'

const host = (id: string): Host => ({ id, name: id, status: 'connected', sessionId: id, address: 'ops@' + id })
const snapshot = (cpu: number, keys: string[] = []): Snapshot => ({
  snapshot_id: 'snap-' + cpu,
  resources: {
    cpu_pct: cpu, memory_pct: 22, root_pct: 51, inode_pct: 3, swap_pct: null, swap_disabled: true,
    load: [1, 0, 0], cores: 2, alerts: cpu >= 90 ? ['cpu'] : [],
  },
  captured: 100, limits: { cpu: 90, memory: 90, root: 90, inode: 90, swap: 90 },
  alerts: { captured: 80, keys, incomplete: false },
})
const row = (id: string, data: Snapshot | null) => fleetRow(host(id), { sessionId: id, data })
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

describe('fleet overview', () => {
  it('compares only current, distinct sessions with usable samples in risk order', () => {
    const candidates = comparableHosts([
      row('idle', snapshot(0)), row('no', null), row('no-id', { ...snapshot(75), snapshot_id: null }),
      row('high', snapshot(99)), row('idle', snapshot(0)), row('open', snapshot(10, ['memory'])),
      row('no-data', { ...snapshot(2), resources: null }),
    ])
    expect(candidates.map(r => r.host.id)).toEqual(['open', 'high', 'idle'])
  })

  it('combines shared breaches without counting saved alerts as current readings', () => {
    const rows = comparableHosts([row('a', snapshot(95, ['service/nginx', 'cpu'])),
      row('b', snapshot(92)), row('c', snapshot(0, ['cpu']))])
    expect(riskFindings(rows)).toEqual([
      { key: 'cpu', high: ['E1', 'E3'], open: ['E1', 'E2'] },
      { key: 'service/nginx', high: [], open: ['E1'] },
    ])
    expect(riskFindings(comparableHosts([row('a', snapshot(0)), row('b', snapshot(1))]))).toEqual([])
  })

  it('projects only display fields, gives reconnects precedence and keeps unsaved sessions', () => {
    const saved = ['a', 'b', 'c'].map(id => ({ id, name: id, host: id, username: 'ops', port: 22, password: 'secret' }))
    const rows = fleetHosts(saved, [
      { id: 'a', name: 'old', address: 'root@a', sessionId: 'sid1', reconnecting: true },
      { id: 'tmp', name: 'tmp', address: 'root@tmp', sessionId: 'sid2', reconnecting: false },
    ], new Set(['a', 'tmp']), 'b')
    expect(rows.map(r => r.status)).toEqual(['reconnecting', 'connecting', 'offline', 'connected'])
    expect(rows[0].sessionId).toBeUndefined()
    expect(rows[3].sessionId).toBe('sid2')
    expect(JSON.stringify(rows)).not.toContain('secret')
  })

  it('ranks alerts then threshold breaches, distinguishing gaps, disabled swap and zeros', () => {
    const rows = [row('zero', snapshot(0)), row('high', snapshot(95)), row('gap', null),
      row('open', snapshot(12, ['memory'])), fleetRow({ ...host('off'), status: 'offline' })]
    const ids = visibleRows(rows, 'all', 'risk', '').map(r => r.host.id)
    expect(ids).toEqual(['open', 'high', 'gap', 'zero', 'off'])
    expect(visibleRows(rows, 'incomplete', 'risk', '').map(r => r.host.id)).toEqual(['gap'])
    expect(visibleRows(rows, 'attention', 'cpu', '').map(r => r.host.id)).toEqual(['high', 'open'])
    expect(visibleRows(rows, 'connected', 'name', 'OPS@ZE')).toEqual([rows[0]])
    expect(visibleRows(rows, 'offline', 'name', '')).toEqual([rows[4]])
  })

  it('filters partial prior checks even if the fresh resource sample looks normal', () => {
    const data = snapshot(1)
    const partial = row('partial', { ...data, alerts: { ...data.alerts!, incomplete: true } })
    expect(partial).toMatchObject({ incomplete: true, attention: false, high: [], open: [] })
    expect(visibleRows([row('ok', data), partial], 'incomplete', 'risk', '')).toEqual([partial])
  })

  it('retains alerts on failed measurements and never reuses another session’s reading', () => {
    const data = { ...snapshot(91, ['service/nginx']), resources: null, captured: null }
    expect(row('a', data)).toMatchObject({ attention: true, incomplete: true, open: ['service/nginx'] })
    expect(fleetRow(host('a'), { sessionId: 'old', data })).toMatchObject({ loading: true, attention: false })
    expect(row('b', { ...snapshot(1), alerts: null }).incomplete).toBe(true)
  })

  it('bounds concurrent samples and continues after an error without sampling disconnected hosts', async () => {
    const pending: ((data: Snapshot) => void)[] = []
    const read = vi.fn((id: string) => id === 'd' ? Promise.reject('failed') : new Promise<Snapshot>(resolve => pending.push(resolve)))
    const publish = vi.fn()
    const sampler = createSampler(read, publish)
    const hosts: Host[] = ['a', 'b', 'c', 'd', 'e'].map(host)
    hosts.push({ ...host('f'), status: 'offline' }, { ...host('g'), status: 'reconnecting' })
    sampler.sync(hosts)
    sampler.sync(hosts)
    await settle()
    expect(read).toHaveBeenCalledTimes(3)
    pending[0](snapshot(5))
    await settle()
    expect(read.mock.calls.flat()).toEqual(['a', 'b', 'c', 'd', 'e'])
    expect(publish).toHaveBeenCalledWith('d', { sessionId: 'd', data: null })
    sampler.close()
    pending.slice(1).forEach(resolve => resolve(snapshot(99)))
    await settle()
    expect(publish).toHaveBeenCalledTimes(2)
  })

  it('drops late replies after reconnect even when the session ID is reused', async () => {
    const pending: ((data: Snapshot) => void)[] = []
    const publish = vi.fn()
    const sampler = createSampler(() => new Promise(resolve => pending.push(resolve)), publish)
    sampler.sync([host('a')])
    await settle()
    sampler.sync([{ ...host('a'), status: 'reconnecting' }])
    sampler.sync([host('a')])
    await settle()
    pending[1](snapshot(4))
    pending[0](snapshot(97))
    await settle()
    expect(publish.mock.calls).toEqual([['a'], ['a', { sessionId: 'a', data: snapshot(4) }]])
    sampler.sync([host('a')], true)
    await settle()
    expect(pending.length).toBe(3)
    sampler.close()
  })
})
