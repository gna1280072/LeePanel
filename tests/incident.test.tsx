import { beforeAll, describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import zh from '../src/i18n/zh-CN.json'
import { IncidentView, resourceChanges, timeline, type Review } from '../src/components/assistant/IncidentReview'

const i18n = createInstance()
beforeAll(async () => {
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zh } } })
})
const trigger = { at: 5000, key: 'cpu', value: 96, limit: 90, kind: 'fired' as const }
const data: Review = {
  event: { ...trigger, kind: 'adjusted', at: 5600, limit: 97 },
  pair: trigger,
  start: 1400, end: 9200, active: false, history_unavailable: false,
  changes: [{ ...trigger, key: 'memory', at: 5100 }],
  samples: [
    { at: 4900, check: false, readings: { cpu: 30, root: 20 }, attention: [] },
    { at: 5200, check: false, readings: { cpu: 99 }, attention: ['resources'] },
    { at: 6000, check: true, readings: { cpu: 0 }, attention: [] },
  ],
}
const render = (review: Review) => renderToStaticMarkup(
  <I18nextProvider i18n={i18n}>
    <IncidentView data={review} label={k => k} format={(_, n) => n + '%'} />
  </I18nextProvider>,
)

describe('incident review', () => {
  it('merges all sources and preserves trigger before closure even within one second', () => {
    expect(timeline(data).map(x => x.source)).toEqual(['E3', 'E1', 'E2', 'E3', 'E1', 'E3'])
    const tied = { ...data, event: { ...data.event, at: trigger.at } }
    expect(timeline(tied).filter(x => x.source === 'E1').map(x => x.row)).toEqual([trigger, tied.event])
  })

  it('computes peak and endpoints per metric, retaining zero and skipping gaps', () => {
    expect(resourceChanges(data.samples)).toEqual([
      { key: 'cpu', first: 30, last: 0, peak: 99, count: 3 },
      { key: 'root', first: 20, last: 20, peak: 20, count: 1 },
    ])
    const html = render(data)
    expect(html).toContain('30% → 0%')
    expect(html).toContain(zh.alertAI.adjusted)
    expect(html).not.toContain(zh.alertAI.recovered)
    expect(html).not.toContain(zh.incident.repeated)
  })

  it('marks repeated firings and keeps open alerts distinct from missing records', () => {
    const open = render({ ...data, event: trigger, active: true, pair: null,
      changes: [{ ...trigger, at: 4000 }], history_unavailable: true, samples: [] })
    expect(open).toContain(zh.incident.repeated)
    expect(open).toContain(zh.alerts.active)
    expect(open).toContain(zh.historyAI.error)
    expect(open).toContain(zh.incident.baseline)
    expect(open).not.toContain(zh.incident.unpaired)
    const lost = render({ ...data, pair: null, changes: [], samples: [] })
    expect(lost).toContain(zh.incident.unpaired)
    expect(lost).toContain(zh.incident.noMetrics)
  })
})
