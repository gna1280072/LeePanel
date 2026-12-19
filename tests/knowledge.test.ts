import { describe, expect, it } from 'vitest'
import { relatedCases, searchCases, type Case } from '../src/components/assistant/Knowledge'

const event = { key: 'cpu', value: 96, at: 1000, kind: 'fired' as const, limit: 90 }
function item(at: number, value = 96, key = 'cpu', limit = 90): Case {
  return {
    event: { ...event, at, value, key, limit },
    revision: String(at), title: 'Batch job', solution: 'Compare the task schedule',
  }
}

describe('operations knowledge', () => {
  it('prefers the same threshold, closer readings and recent ties without changing the library', () => {
    const entries = [item(90, 96, 'cpu', 80), item(3, 92), item(4, 92), item(1), item(5, 91)]
    expect(relatedCases(entries, event).map(i => i.revision)).toEqual(['1', '4', '3'])
    expect(entries.map(i => i.revision)).toEqual(['90', '3', '4', '1', '5'])
  })

  it('never recommends future or current incidents, unrelated metrics or different services', () => {
    const rows = [item(1000), item(1001), item(1, 96, 'memory'), item(2, 1, 'service/nginx'), item(3, 1, 'service/mysql')]
    expect(relatedCases(rows, event)).toEqual([])
    expect(relatedCases(rows, { ...event, key: 'service/nginx', value: 1, limit: 1 })).toEqual([rows[3]])
  })

  it('searches the title, body, raw key and localized metric with all terms required', () => {
    const entries = [item(1), item(2, 90, 'memory')]
    const label = (key: string) => key === 'memory' ? '内存' : 'CPU'
    expect(searchCases(entries, '  内存 BATCH   schedule ', label)).toEqual([entries[1]])
    expect(searchCases(entries, 'memORY', label)).toEqual([entries[1]])
    expect(searchCases(entries, 'missing job', label)).toEqual([])
    expect(searchCases(entries, '', label)).toEqual(entries)
  })
})
