import { beforeAll, describe, expect, it } from 'vitest'
import { createInstance } from 'i18next'
import { I18nextProvider } from 'react-i18next'
import { renderToStaticMarkup } from 'react-dom/server'
import { guidance, needsDomain, Plan, type Progress } from '../src/components/assistant/Troubleshoot'
import zh from '../src/i18n/zh-CN.json'

const i18n = createInstance()
beforeAll(async () => {
  await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: zh } } })
})

function sample(): Progress {
  const log = { recent: 9, truncated: false, state: 'ok' as const, unknown: 0 }
  return {
    revision: 'private-revision', steps: ['site', 'services', 'resources'], captured: { site: 123 },
    evidence: {
      site: { state: 'attention', data: { access: log, error: log, http_502: 2, refused: 1,
        timed_out: 1, missing_socket: 0, nginx: 'active' } },
      services: { state: 'skipped', data: null },
      resources: { state: 'skipped', data: null },
      certificate: { state: 'skipped', data: null },
    },
  }
}
function render(progress: Progress) {
  return renderToStaticMarkup(<I18nextProvider i18n={i18n}>
    <Plan progress={progress} busy={null} run={() => {}} />
  </I18nextProvider>)
}

describe('guided troubleshooting', () => {
  it('asks for a domain only for site checks', () => {
    expect(needsDomain('slow_host')).toBe(false)
    expect(needsDomain('service_failure')).toBe(false)
    expect(needsDomain('http502')).toBe(true)
    expect(needsDomain('site_down')).toBe(true)
    expect(needsDomain('tls_warning')).toBe(true)
  })

  it('keeps all observed signals without claiming they caused a particular response', () => {
    const p = sample()
    const result = guidance(p)
    expect(result.next).toBe('services')
    expect(result.tips).toEqual(['ai.refusal', 'ai.timeout', 'ai.caution'])
    const html = render(p)
    expect(html).toContain('2 / 9')
    expect(html).not.toContain('private-revision')
    expect(html).not.toContain(zh.certAI.title)
    expect(html.match(/class="diag-evidence inspection-card"/g)).toHaveLength(1)
  })

  it('distinguishes missing readings from pending steps even after out-of-order checks', () => {
    const p = sample()
    p.captured = { resources: null, services: 124 }
    p.evidence.resources = { state: 'incomplete', data: null }
    p.evidence.services = { state: 'attention', data: { nginx: 'inactive' } }
    expect(guidance(p)).toEqual({
      tried: ['services', 'resources'], next: 'site', tips: ['inspection.unitHint', 'guide.incomplete'],
    })
    expect(render(p)).toContain(zh.ai.failed)
    p.evidence.services.data!.nginx = 'failed'
    expect(guidance(p).tips).toContain('alertAI.service')
  })

  it('keeps both certificate warnings and suggests resampling after a clean plan', () => {
    const p = sample()
    p.steps = ['certificate', 'services']
    p.captured = { certificate: 123, services: 124 }
    p.evidence.certificate = { state: 'attention', data: {
      validity: 'expired', covers: false, source: 'custom', days_left: 0, expires: 100, count: 1,
    } }
    p.evidence.services = { state: 'normal', data: { nginx: 'active' } }
    expect(guidance(p).tips).toEqual(['certAI.mismatch', 'certAI.expired'])
    p.evidence.certificate.state = 'normal'
    expect(guidance(p).tips).toEqual(['guide.reproduce'])
  })
})
