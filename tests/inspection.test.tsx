import { beforeAll, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import zh from '../src/i18n/zh-CN.json'
import { InspectionResults, type InspectionData } from '../src/components/assistant/Inspection'
import type { Report } from '../src/components/assistant/DiagnosisDrawer'
import { parseHistory, repeated, series } from '../src/components/assistant/inspectionTrends'

const i18n = createInstance()
beforeAll(async () => {
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zh } } })
})

function snapshot(overrides: Partial<InspectionData> = {}): Report<InspectionData> {
  return {
    captured: 1735689600, token: 'test', diagnosis: 'incomplete', preview: null, expires_at_ms: null,
    evidence: {
      resources: { state: 'incomplete', data: null },
      services: { state: 'normal', data: { nginx: 'active' } },
      site: { state: 'skipped', data: null },
      certificate: { state: 'skipped', data: null },
      ...overrides,
    },
  }
}

function render(report: Report<InspectionData>, previous: Report<InspectionData> | null = null) {
  return renderToStaticMarkup(<I18nextProvider i18n={i18n}>
    <InspectionResults report={report} previous={previous} />
  </I18nextProvider>)
}

it('graphs in save order, preserving zero values and gaps', () => {
  const host = (cpu: number) => snapshot({
    resources: { state: 'incomplete', data: {
      cpu_pct: cpu, load: null, cores: 2, swap_disabled: true, alerts: [],
      swap_pct: null, inode_pct: null, memory_pct: 70, root_pct: null,
    } },
  })
  const rows = parseHistory([host(0), snapshot(), host(20)])
  expect(series(rows, 'cpu')).toEqual([20, null, 0])
  expect(series(rows, 'swap')).toEqual([null, null, null])
  expect(rows[0].evidence.resources.data?.cpu_pct).toBe(0)
  expect(() => parseHistory([host(101)])).toThrow()
})

it('counts affected reports, keeping service names and failure modes distinct', () => {
  const partial = snapshot({
    services: { state: 'attention', data: { nginx: 'inactive', redis: 'failed' } },
    certificate: { state: 'attention', data: {
      validity: 'soon', days_left: 3, expires: 1735862400, covers: false, source: 'other', count: 1,
    } },
  })
  const failed = snapshot({ services: { state: 'attention', data: { nginx: 'failed', redis: 'failed' } } })
  expect(repeated([partial, failed, snapshot()])).toEqual([['failed/redis', 2]])
  expect(repeated([partial, partial, failed])).toEqual([
    ['failed/redis', 3], ['inactive/nginx', 2], ['cert/mismatch', 2], ['cert/soon', 2],
  ])
})

it('rejects malformed history instead of rendering false results', () => {
  expect(() => parseHistory([{ captured: 99, evidence: {} }])).toThrow()
  expect(() => parseHistory([snapshot({ services: { state: 'unknown' as never, data: null } })])).toThrow()
  expect(() => parseHistory(Array(31).fill(snapshot()))).toThrow()
  expect(parseHistory([])).toEqual([])
})

it('distinguishes host-only inspection from missing site evidence', () => {
  const host = render(snapshot())
  expect(host).toContain(zh.inspection.skipped)
  expect(host).not.toContain('E3 ·')
  const partial = render(snapshot({
    site: { state: 'incomplete', data: null },
    certificate: { state: 'incomplete', data: null },
  }))
  expect(partial).not.toContain(zh.inspection.skipped)
  expect(partial).toContain('E3 ·')
  expect(partial).toContain(zh.inspection.unavailable)
})

it('does not report zero 502s when there was no traffic', () => {
  const sample = { state: 'ok' as const, recent: 0, unknown: 0, truncated: false }
  const html = render(snapshot({
    site: { state: 'incomplete', data: {
      access: sample, error: sample, nginx: 'active', http_502: 0, refused: 0, timed_out: 0, missing_socket: 0,
    } },
  }))
  expect(html).toContain(zh.ai.insufficient)
  expect(html).not.toContain(zh.ai.no502)
  expect(html).not.toContain('0 / 0')
})

it('prioritizes alerts and never assumes an unknown SAN matches', () => {
  const html = render(snapshot({
    certificate: { state: 'attention', data: {
      validity: 'soon', days_left: 2, expires: 1735862400, covers: null, source: 'unknown', count: 1,
    } },
  }))
  expect(html.indexOf(zh.certAI.soon)).toBeLessThan(html.indexOf(zh.inspection.services))
  expect(html).toContain(zh.certAI.soon)
  expect(html).not.toContain(zh.certAI.valid)
  expect(html).not.toContain(zh.certAI.mismatch)
})

it('keeps a previously visible service as unknown when missing on recheck', () => {
  const html = render(snapshot(), snapshot({
    services: { state: 'attention', data: { nginx: 'failed', 'php8.3-fpm': 'active' } },
  }))
  expect(html).toContain(zh.inspection.failed)
  expect(html).toContain('php8.3-fpm')
  expect(html).toContain(zh.ai.unknown)
  expect(html).toContain(zh.ai.previous)
})
