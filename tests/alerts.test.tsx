import { beforeAll, describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import zh from '../src/i18n/zh-CN.json'
import { validLimits } from '../src/components/assistant/AlertCenter'
import { AlertEvidence, adviceKey, type Change } from '../src/components/assistant/AlertAnalysis'

const defaults = { cpu: 90, memory: 90, root: 90, inode: 90, swap: 90, http502: 1, days: 30 }

const i18n = createInstance()
beforeAll(async () => {
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zh } } })
})

describe('alert evidence', () => {
  const event: Change = { key: 'cpu', kind: 'fired', at: 1700000000, limit: 90, value: 96 }
  const data = { event, previous: [], samples: [], latest: null, history_unavailable: false }
  const render = (context: React.ComponentProps<typeof AlertEvidence>['data']) => renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <AlertEvidence data={context} label="CPU" format={n => n + '%'} />
    </I18nextProvider>,
  )

  it('separates the triggering observation from the earlier range and current zero', () => {
    const html = render({
      ...data, samples: [{ at: event.at - 40, value: 53 }, { at: event.at - 60, value: 25 }],
      previous: [{ ...event, at: event.at - 120, kind: 'recovered', value: 27 }],
      latest: { at: event.at + 10, value: 0 },
    })
    expect(html).toContain('96%')
    expect(html).toContain('25% – 53%')
    expect(html).toContain(zh.alerts.recovered)
    expect(html).toContain('>0%<')
    expect(html).not.toContain(zh.alertAI.empty)
  })

  it('keeps the alert readable when history is missing or unreadable', () => {
    const html = render(data)
    expect(html).toContain(zh.health.cpu)
    expect(html).toContain(zh.alertAI.empty)
    expect(html).toContain(zh.ai.unknown)
    expect(html).not.toContain('>0%<')
    const damaged = render({ ...data, history_unavailable: true })
    expect(damaged).toContain(zh.historyAI.error)
    expect(damaged).not.toContain(zh.alertAI.empty)
  })

  it('distinguishes rule changes from recoveries and offers metric-specific checks', () => {
    expect(adviceKey({ ...event, kind: 'adjusted' })).toBe('alertAI.adjusted')
    expect(adviceKey({ ...event, kind: 'recovered' })).toBe('alertAI.recovered')
    expect(adviceKey({ ...event, key: 'days' })).toBe('alertAI.certificate')
    expect(adviceKey({ ...event, key: 'http502' })).toBe('ai.unmapped')
    expect(adviceKey({ ...event, key: 'service/nginx' })).toBe('alertAI.service')
  })
})

describe('alert threshold input', () => {
  it('accepts inclusive limits', () => {
    expect(validLimits(defaults)).toBe(true)
    expect(validLimits({ ...defaults, cpu: 100, memory: 1, http502: 200, days: 365 })).toBe(true)
  })

  it('requires positive whole numbers for every rule', () => {
    for (const key of Object.keys(defaults)) {
      for (const value of [0, -1, 2.5, NaN, Infinity]) {
        expect(validLimits({ ...defaults, [key]: value })).toBe(false)
      }
    }
  })

  it('bounds the HTTP rule by the collector sample cap', () => {
    expect(validLimits({ ...defaults, http502: 201 })).toBe(false)
    expect(validLimits({ ...defaults, days: 366 })).toBe(false)
    expect(validLimits({ ...defaults, inode: 101 })).toBe(false)
  })
})
