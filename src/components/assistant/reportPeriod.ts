export type Period = 'day' | 'week' | 'month'

export function localDate(value = new Date()) {
  return [value.getFullYear(), String(value.getMonth() + 1).padStart(2, '0'), String(value.getDate()).padStart(2, '0')].join('-')
}

export function dayWindow(date: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
  const [year, month, day] = date.split('-').map(Number)
  const start = new Date(year, month - 1, day)
  if (localDate(start) !== date || year < 1970 || year >= 2100) return null
  const end = new Date(year, month - 1, day + 1)
  return { start: start.getTime() / 1000, end: end.getTime() / 1000 }
}

// Construct each midnight from its calendar date so a DST change does not
// move the following dates. The selected date identifies its containing period.
export function periodWindow(date: string, period: Period, today = localDate()) {
  if (!dayWindow(date) || date > today || date < '1970-01-02') return null
  const [year, month, day] = date.split('-').map(Number)
  const at = (d: number) => new Date(year, month - 1, d)
  const monday = day - (at(day).getDay() + 6) % 7
  const first = period === 'month' ? 1 : period === 'week' ? monday : day
  const length = period === 'month' ? new Date(year, month, 0).getDate() : period === 'week' ? 7 : 1
  const dates: string[] = []
  const midnights: number[] = []
  for (let i = 0; i < length; i++) {
    const start = at(first + i)
    if (localDate(start) > today) break
    dates.push(localDate(start))
    midnights.push(start.getTime() / 1000)
  }
  const start = midnights[0]
  const end = at(first + dates.length).getTime() / 1000
  if (start < 0 || end > 4_102_444_800) return null
  midnights.push(end)
  const previous = localDate(at(first - 1))
  const next = localDate(at(first + length))
  return {
    dates,
    previous: previous >= '1970-01-02' ? previous : null,
    next: next <= today ? next : null,
    args: { start, end, calendar: period === 'day' ? null : { period, midnights } },
  }
}
