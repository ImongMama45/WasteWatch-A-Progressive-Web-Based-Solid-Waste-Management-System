export const horizons = [
  { label: '7 days', short: '7d', days: 7 },
  { label: '1 month', short: '1mo', months: 1 },
  { label: '3 months', short: '3mo', months: 3 },
  { label: '6 months', short: '6mo', months: 6, scenario: true },
  { label: '1 year', short: '1y', months: 12, scenario: true },
  { label: '2 years', short: '2y', months: 24, scenario: true },
]

const DAY = 86400000
const dateLabel = new Intl.DateTimeFormat('en-PH', { dateStyle: 'medium', timeZone: 'UTC' })
const sum = values => values.reduce((total, value) => total + value, 0)

export const dateAt = (period, days) => dateLabel.format(period.origin + days * DAY)

export function forecastPeriod(asOf, horizon) {
  const manilaDay = new Date(Date.parse(asOf) + 8 * 3600000)
  const year = manilaDay.getUTCFullYear()
  const month = manilaDay.getUTCMonth()
  const day = manilaDay.getUTCDate()
  const origin = Date.UTC(year, month, day)
  const monthLength = offset => new Date(Date.UTC(year, month + offset + 1, 0)).getUTCDate()
  const end = horizon.days != null ? origin + horizon.days * DAY
    : Date.UTC(year, month + horizon.months, Math.min(day, monthLength(horizon.months)))
  return {
    ...horizon,
    origin,
    days: (end - origin) / DAY,
    endLabel: dateLabel.format(end),
    dates: dateLabel.formatRange(Math.min(origin + DAY, end), end),
    previousLength: monthLength(-13),
    lengths: Array.from({ length: 12 }, (_, i) => monthLength(i - 12)),
  }
}

const predictors = [
  ['visits', 'Truck visits'],
  ['dispatches', 'Sanitation dispatches'],
  ['rain', 'City rainfall'],
  ['events', 'Local event days'],
]
const average = values => sum(values) / values.length

// The historical daily rate already includes holidays. Recover the ordinary
// rate before applying the fitted shift on each distinct holiday.
function holidayAdjustment(row, days, rate, start, exposure) {
  if (!row.holidayDays) return null
  const { holiday: shared, holidayMix } = row.factors
  const mix = holidayMix ? sum(holidayMix.slice(start)) / exposure : (shared?.frequency ?? 0) * (shared?.shift ?? 0)
  const ordinaryRate = rate / (1 + mix)
  const dates = row.holidayDays.filter(d => d <= days)
  const ordinary = ordinaryRate - rate
  const change = days * ordinary + ordinaryRate * sum(dates.map(d => row.holidayModels.get(d).shift))
  return { dates, ordinary, ordinaryRate, change }
}

export function holidayImpact(row, period) {
  if (!row) return { reason: 'Select a barangay for its holiday estimate.' }
  if (!period.days) return { reason: 'The forecast starts tomorrow.' }
  if (row.status !== 'projected') return { reason: 'No eligible forecast in this view.' }
  if (row.holidayOverlaps?.has(period.days)) {
    return { reason: 'A local event overlaps this date. Its effect cannot be separated from the holiday.' }
  }
  const model = row.holidayModels?.get(period.days)
  if (!model) return { reason: 'Neither a holiday-specific nor a shared pattern is supported here.' }
  return { ...model, delta: row.holiday.ordinaryRate * model.shift }
}

// Joint ridge fit on standardized rates. Shrink correlated inputs together.
function slopes(columns, outcomes, first, end) {
  const y = outcomes.slice(first, end)
  const mean = average(y)
  const residual = y.map(v => v - mean)
  const features = columns.map(({ rates }) => {
    const values = rates.slice(first, end)
    const center = average(values)
    const scale = Math.sqrt(average(values.map(v => (v - center) ** 2))) || 1
    return { x: values.map(v => (v - center) / scale), scale, beta: 0 }
  })
  for (let pass = 0; pass < 60; pass++) {
    for (const feature of features) {
      const { x, beta } = feature
      const change = (sum(x.map((v, i) => v * residual[i])) - 2 * beta) / (y.length + 2)
      feature.beta += change
      x.forEach((v, i) => { residual[i] -= change * v })
    }
  }
  return features.map(({ beta, scale }) => beta / scale)
}

function factorAdjustments(row, period, first, fit, window, fitted) {
  const { days, lengths, previousLength } = period
  const covered = Math.min(28, days)
  const factors = row.factors ?? {}
  const effects = predictors.map(([key, label]) => {
    const values = factors[key]
    const event = key === 'events'
    if (first > 3) return { label, reason: 'Needs 9 months' }
    if (values?.length !== (event ? 12 : 13) || !values.every(v => Number.isFinite(v) && v >= 0)) {
      return { label, reason: values === null && ['visits', 'dispatches'].includes(key) ? 'Private' : 'Unavailable' }
    }
    const training = values.slice(first, 9)
    if (training.filter(n => n > 0).length < 3 || new Set(training).size < 2) {
      return { label, reason: 'Limited variation or history' }
    }
    const exposure = event ? lengths : [previousLength, ...lengths]
    const rates = values.map((n, i) => n * 30 / exposure[i])
    const current = event ? factors.upcoming.filter(day => day <= covered).length : values[12]
    const inputDays = event ? covered : lengths[11]
    const unit = key === 'rain' ? ' mm' : ''
    return {
      label, rates, inputDays, unit, next: current * 30 / inputDays,
      input: current + unit + (event ? ' in next ' + covered + ' days' : ' last month'),
    }
  })
  const columns = effects.filter(e => e.rates)
  if (!columns.length) return effects
  const outcomes = row.months.map((v, i) => 30 * v / lengths[i])

  function predict(end, duration) {
    const { rate, start } = fit(end, window)
    const weights = fitted[end] ??= slopes(columns, outcomes, first, end)
    const changes = columns.map((column, i) => {
      const usual = average(column.rates.slice(start, end))
      const input = end === 12 ? column.next : column.rates[end]
      if (end === 12) column.usual = (usual * column.inputDays / 30).toFixed(1) + column.unit
      return weights[i] * (input - usual) * duration / 30
    })
    // Limit extrapolation from short histories and keep estimates nonnegative.
    const size = sum(changes.map(Math.abs))
    const scale = size ? Math.min(1, 0.4 * rate * duration / size) : 1
    return changes.map(change => change * scale)
  }

  let baselineError = 0
  let adjustedError = 0
  for (let i = 9; i < 12; i++) {
    const residual = row.months[i] - fit(i, window).rate * lengths[i]
    baselineError += Math.abs(residual)
    adjustedError += Math.abs(residual - sum(predict(i, 28)))
  }
  if (adjustedError >= 0.9 * baselineError) {
    columns.forEach(column => { column.reason = 'No reliable gain' })
  } else {
    predict(12, covered).forEach((change, i) => { columns[i].change = change })
  }
  return effects
}

// Compare expanding and recent rates on the last three completed months,
// fitting each candidate only on buckets preceding its test month.
export function projectReports(row, period, fitted = {}) {
  if (row.status === 'suppressed') return { ...row, value: null }
  const months = row.months ?? []
  const first = months.findIndex(count => count > 0)
  if (months.length !== 12 || months.filter(n => n > 0).length < 3 || sum(months) < 12) {
    return { ...row, status: 'insufficient', value: null }
  }
  const { lengths, days } = period
  function fit(end, window) {
    const start = Math.max(first, end - window)
    const exposure = sum(lengths.slice(start, end))
    return { rate: sum(months.slice(start, end)) / exposure, exposure, start }
  }
  function error(window) {
    return sum([9, 10, 11].map(i => Math.abs(fit(i, window).rate * lengths[i] - months[i])))
  }
  const useRecent = first <= 6 && sum(months.slice(-3)) >= 12 && error(3) < error(12) * 0.9
  const window = useRecent ? 3 : 12
  const { rate, start, exposure } = fit(12, window)
  const baseline = rate * days
  const effects = days ? factorAdjustments(row, period, first, fit, window, fitted) : []
  const holiday = holidayAdjustment(row, days, rate, start, exposure)
  if (holiday && days) effects.push({
    label: 'Holiday calendar', change: holiday.change,
    input: holiday.dates.length + ' adjusted dates', usual: 'historical holiday mix',
  })
  const expected = baseline + sum(effects.map(e => e.change ?? 0))
  // Quasi-Poisson spread plus uncertainty from estimating the rate.
  let residual = 0
  for (let i = start; i < 12; i++) {
    const mean = rate * lengths[i]
    residual += (months[i] - mean) ** 2 / mean
  }
  const dispersion = Math.max(1, residual / (11 - start))
  const margin = 1.96 * Math.sqrt(dispersion * Math.max(expected, baseline) * (1 + days / exposure))
  return {
    ...row, status: 'projected', value: Math.round(expected),
    baseline, effects, expected, holiday,
    low: Math.max(0, Math.floor(expected - margin)),
    high: Math.ceil(expected + margin),
    basis: (rate * 30).toFixed(1) + ' per 30 days · ' + (12 - start) + ' months of history',
  }
}

export function projectOpenReports(row, period, fitted) {
  const { backlog } = row
  if (backlog?.status === 'suppressed' || row.status === 'suppressed') {
    return { ...row, status: 'suppressed', value: null }
  }
  const approvals = projectReports(row, period, fitted)
  if (approvals.status !== 'projected') return { ...approvals, reason: 'Limited approval history' }
  if (backlog?.status !== 'available' || !Number.isFinite(backlog.mean_days) ||
      backlog.mean_days <= 0 || !Number.isInteger(backlog.open) || backlog.open < 0) {
    return { ...row, status: 'insufficient', value: null, reason: 'Limited resolution history' }
  }

  // With uniform arrivals and a constant closure hazard, recent approvals
  // have less time to resolve. Integrate survivors separately in each phase.
  const mean = backlog.mean_days
  if (!period.days) {
    return { ...row, status: 'projected', value: backlog.open,
      balance: { open: backlog.open, approvals: 0, resolved: 0, mean } }
  }
  function survivors(initial, arrivalsPerDay, duration) {
    const closedShare = -Math.expm1(-duration / mean)
    return initial * (1 - closedShare) + arrivalsPerDay * mean * closedShare
  }
  const early = Math.min(28, period.days)
  const { holiday } = approvals
  const rate = approvals.baseline / period.days + (holiday?.ordinary ?? 0)
  const adjusted = rate + (approvals.expected - approvals.baseline - (holiday?.change ?? 0)) / early
  const interim = survivors(backlog.open, adjusted, early)
  let remaining = survivors(interim, rate, period.days - early)
  if (holiday) {
    const onDay = survivors(0, holiday.ordinaryRate, 1)
    for (const date of holiday.dates) {
      remaining += onDay * row.holidayModels.get(date).shift * Math.exp(-(period.days - date) / mean)
    }
  }
  const total = backlog.open + approvals.value
  const value = Math.min(total, Math.max(0, Math.round(remaining)))
  return {
    ...row, status: 'projected', value, holiday,
    balance: { open: backlog.open, approvals: approvals.value, resolved: total - value, mean },
  }
}

// Regression coefficients depend on the history snapshot, not the target date.
// Keep each fit local to one barangay and one mounted data source.
export function makeProjector(row, calendar = []) {
  if (row.factors?.holiday || Object.keys(row.factors?.holidaySpecific ?? {}).length) {
    const local = calendar.filter(e => !e.areas.length || e.areas.includes(row.barangay_id))
    const events = local.filter(e => e.kind === 'event')
    const names = new Map()
    for (const e of local) {
      if (e.kind !== 'holiday' || e.start <= 0) continue
      if (!names.has(e.start)) names.set(e.start, new Set())
      names.get(e.start).add(e.title)
    }
    const holidayModels = new Map(), holidayOverlaps = new Set()
    for (const [day, titles] of names) {
      if (events.some(e => e.start <= day && e.end >= day)) {
        holidayOverlaps.add(day)
        continue
      }
      const [title] = titles
      const specific = titles.size === 1 && row.factors.holidaySpecific?.[title]
      const model = specific || row.factors.holiday
      if (model) holidayModels.set(day, { ...model, specific: Boolean(specific), combined: titles.size > 1 })
    }
    row = { ...row, holidayModels, holidayOverlaps, holidayDays: [...holidayModels.keys()] }
  }
  const fitted = {}
  return (period, later) => later
    ? projectOpenReports(row, period, fitted)
    : projectReports(row, period, fitted)
}

// Re-run with one calendar day omitted. The joint adjustment cap means
// the event coefficient alone is not the net change in approvals.
export function eventImpact(row, period) {
  const day = period.days
  if (!day || day > 28) return { reason: 'outside the 28-day event window' }
  if (row?.status !== 'projected') return { reason: 'no eligible barangay forecast' }
  const fitted = {}
  const withDay = projectReports(row, period, fitted)
  const effect = withDay.effects?.find(e => e.label === 'Local event days')
  if (effect?.change == null) return { reason: effect?.reason ?? 'insufficient event history' }
  if (!row.factors?.upcoming?.includes(day)) return { reason: 'day absent from the model inputs' }
  const factors = { ...row.factors, upcoming: row.factors.upcoming.filter(d => d !== day) }
  const withoutDay = projectReports({ ...row, factors }, period, fitted)
  return { delta: withDay.expected - withoutDay.expected }
}
