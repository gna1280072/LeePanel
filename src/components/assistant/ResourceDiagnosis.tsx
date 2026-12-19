import { useTranslation } from 'react-i18next'
import DiagnosisDrawer, { type Report } from './DiagnosisDrawer'

type Metric = 'cpu' | 'memory' | 'swap' | 'root' | 'inode'
export type Resources = Record<`${Metric}_pct`, number | null> & {
  cores: number | null
  load: [number, number, number] | null
  swap_disabled: boolean
  alerts: (Metric | 'load')[]
}

export default function ResourceDiagnosis({ sessionId, name }: { sessionId: string; name: string }) {
  const { t } = useTranslation()
  return <DiagnosisDrawer<Resources> sessionId={sessionId} target={{ kind: 'resources' }}
    title={t('health.title')} scope={t('health.scope')} subtitle={name}>
    {(report, previous) => <Snapshot report={report} previous={previous} />}
  </DiagnosisDrawer>
}

function Snapshot({ report, previous }: { report: Report<Resources>; previous: Report<Resources> | null }) {
  const { t, i18n } = useTranslation()
  const current = report.evidence
  const before = previous?.evidence
  const time = (epoch: number) => new Date(epoch * 1000).toLocaleString(i18n.language)
  const label = {
    cpu: t('monitor.cpu'), memory: t('monitor.memory'), swap: t('monitor.swap'),
    root: t('dashboard.disk') + ' /', inode: 'Inode /', load: t('monitor.loadAverage'),
  }
  function percent(key: Metric, r: Resources) {
    if (key === 'swap' && r.swap_disabled) return t('common.disabled')
    const value = r[`${key}_pct`]
    return value == null ? t('ai.unknown') : value + '%'
  }
  function metric(key: Metric) {
    const value = current[`${key}_pct`]
    const high = current.alerts.includes(key)
    return <div className={high ? 'resource-row high' : 'resource-row'}>
      <div>
        <span>{label[key]}</span>
        <span dir="auto">
          {before && <small>{percent(key, before)} → </small>}
          <b>{high && '⚠ '}{percent(key, current)}</b>
        </span>
      </div>
      {value != null && <progress aria-label={label[key]} value={value} max={100} />}
    </div>
  }
  return <>
    <section className="diag-summary">
      <small>{time(report.captured)} · {t('ai.local')}</small>
      <h3>{t('health.' + report.diagnosis)}</h3>
      {current.alerts.length > 0 && <ul className="resource-advice">
        {current.alerts.map(key => <li key={key}><strong>{label[key]} · </strong>{t('health.' + key)}</li>)}
      </ul>}
      {previous && <small>{t('ai.previous')} · {time(previous.captured)} → {t('health.current')}</small>}
    </section>
    <section className="diag-evidence">
      <div><strong>E1 · CPU</strong><small>{current.cores != null && current.cores + ' ' + t('dashboard.cores')}</small></div>
      {metric('cpu')}
      <div className={current.alerts.includes('load') ? 'high' : ''}>
        <span>{label.load}</span>
        <b dir="ltr">{current.alerts.includes('load') && '⚠ '}{current.load?.join(' / ') ?? t('ai.unknown')}</b>
      </div>
      <small>1 / 5 / 15 min {before?.load && ' · ' + t('ai.previous') + ' ' + before.load.join(' / ')}</small>
      <hr />
      <strong>E2 · {label.memory}</strong>
      {metric('memory')}
      {metric('swap')}
      <hr />
      <strong>E3 · {t('dashboard.disk')}</strong>
      {metric('root')}
      {metric('inode')}
    </section>
  </>
}
