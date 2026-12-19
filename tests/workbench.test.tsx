import { beforeAll, describe, expect, it } from 'vitest'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { renderToStaticMarkup } from 'react-dom/server'
import { LatestInspection, resourceStatus, symptomFor } from '../src/components/assistant/Workbench'
import type { Snapshot as Report } from '../src/components/assistant/Inspection'
import type { Snapshot } from '../src/components/assistant/fleet'
import zh from '../src/i18n/zh-CN.json'

const i18n = createInstance()
beforeAll(async () => {
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zh } } })
})
const sample: Snapshot = {
  snapshot_id: null, captured: 123, limits: { cpu: 80, memory: 90, root: 90, swap: 95, inode: 80 },
  resources: {
    cpu_pct: 0, memory_pct: 4, root_pct: 50, inode_pct: 2, swap_pct: null,
    swap_disabled: true, load: [1, 0, 0], cores: 2, alerts: [],
  },
  alerts: { captured: 19, keys: ['cpu'], incomplete: false },
}
function saved(rows: Report[] | null | undefined) {
  return renderToStaticMarkup(<I18nextProvider i18n={i18n}><LatestInspection rows={rows} /></I18nextProvider>)
}
describe('operations workbench', () => {
  it('keeps fresh host readings distinct from past alerts and preserves missing samples', () => {
    expect(resourceStatus(undefined)).toBe('common.loading')
    expect(resourceStatus(null)).toBe('ai.failed')
    expect(resourceStatus({ ...sample, resources: null })).toBe('ai.failed')
    expect(resourceStatus(sample)).toBe('fleet.below')
    expect(resourceStatus({ ...sample, alerts: null })).toBe('inspection.incomplete')
    expect(resourceStatus({ ...sample, alerts: { ...sample.alerts!, incomplete: true } })).toBe('fleet.below')
    expect(resourceStatus({ ...sample, resources: { ...sample.resources!, swap_disabled: false } })).toBe('inspection.incomplete')
    expect(resourceStatus({ ...sample, resources: { ...sample.resources!, cpu_pct: 80, alerts: ['cpu'] } })).toBe('fleet.high')
  })
  it('prefills relevant diagnostics for site and host alerts', () => {
    expect(symptomFor('service/nginx')).toBe('service_failure')
    expect(symptomFor('days')).toBe('tls_warning')
    expect(symptomFor('http502')).toBe('http502')
    expect(symptomFor('memory')).toBe('slow_host')
  })
  it('shows distinct loading, unreadable and empty history states', () => {
    expect(saved(undefined)).toContain(zh.common.loading)
    expect(saved(null)).toContain(zh.historyAI.error)
    expect(saved([])).toContain(zh.historyAI.empty)
  })
  it('uses save order despite clock skew and displays skipped checks explicitly', () => {
    const latest: Report = { captured: 100, evidence: {
      resources: { state: 'incomplete', data: null }, services: { state: 'attention', data: { nginx: 'failed' } },
      site: { state: 'skipped', data: null }, certificate: { state: 'skipped', data: null },
    } }
    const html = saved([latest, { captured: 200, evidence: { ...latest.evidence, services: { state: 'normal', data: { nginx: 'active' } } } }])
    expect(html).toContain(zh.inspection.attention)
    expect(html).toContain(zh.inspection.skipped)
    expect(html).toContain(zh.inspection.incomplete)
    expect(html).not.toContain(zh.inspection.normal)
  })
})
