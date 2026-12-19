import { beforeAll, describe, expect, it } from 'vitest'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { renderToStaticMarkup } from 'react-dom/server'
import { comparableHosts, fleetRow } from '../src/components/assistant/fleet'
import FleetRisk from '../src/components/assistant/FleetRisk'
import zh from '../src/i18n/zh-CN.json'

const i18n = createInstance()
beforeAll(async () => {
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zh } } })
})

function host(id: string, cpu: number, limit: number, open: string[] | null = [], incomplete = false) {
  return fleetRow({ id, sessionId: id, name: id, address: 'ops@' + id, status: 'connected' }, {
    sessionId: id,
    data: {
      snapshot_id: 'private-' + id, captured: 100,
      resources: {
        cpu_pct: cpu, memory_pct: 10, root_pct: 20, inode_pct: 0, load: [1, 0, 0],
        cores: 2, swap_disabled: true, swap_pct: null, alerts: cpu >= limit ? ['cpu'] : [],
      },
      limits: { cpu: limit, memory: 90, root: 90, inode: 90, swap: 90 },
      alerts: open && { captured: 80, keys: open, incomplete },
    },
  })
}

function render(...rows: ReturnType<typeof host>[]) {
  return renderToStaticMarkup(<I18nextProvider i18n={i18n}>
    <FleetRisk rows={comparableHosts(rows)} />
  </I18nextProvider>)
}

describe('fleet risk comparison', () => {
  it('requires multiple samples and distinguishes missing history from a clean check', () => {
    const single = render(host('first', 0, 90))
    expect(single).toContain(zh.fleetAI.empty)
    expect(single).not.toContain('<table')
    const incomplete = render(host('first', 0, 90, null), host('second', 0, 90))
    expect(incomplete).toContain(zh.ai.unknown)
    expect(incomplete).toContain(zh.fleet.defaultLimits)
    expect(incomplete).toContain(zh.inspection.incomplete)
    expect(incomplete).not.toContain(zh.fleet.below)
    const partial = render(host('first', 0, 90, [], true), host('second', 0, 90))
    expect(partial).toContain(zh.fleet.partialCheck)
    expect(partial).not.toContain(zh.fleet.below)
  })

  it('shows per-host thresholds, groups local advice and defaults to the top three', () => {
    const html = render(host('one', 80, 75), host('two', 80, 95, ['service/nginx']),
      host('three', 95, 95), host('four', 0, 90))
    expect(html.match(/checked=""/g)).toHaveLength(3)
    expect(html).toContain('▲ 80% / 75%')
    expect(html).toContain('80% / 95%')
    expect(html).toContain('E2 / E3')
    expect(html).toContain(zh.alertAI.service)
    expect(html.split(zh.health.cpu)).toHaveLength(2)
    expect(html).not.toContain('private-')
    expect(html).not.toContain('<form')
  })
})
