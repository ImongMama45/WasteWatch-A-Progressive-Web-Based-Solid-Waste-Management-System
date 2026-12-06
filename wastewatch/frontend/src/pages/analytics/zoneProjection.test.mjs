import test from 'node:test'
import assert from 'node:assert/strict'
import { firstHeatDay } from './zoneProjection.js'
import { eventImpact, forecastPeriod, holidayImpact, makeProjector } from './reportProjection.js'

test('dated shifts override the pooled pattern independently, including in open forecasts', () => {
  const period = d => forecastPeriod('2026-12-05T00:00:00Z', { days: d })
  const calendar = ['A','B','C','A'].map((title, i) =>
    ({ title, start: 40+i, end: 40+i, areas: [], kind: 'holiday' }))
  calendar.push({ ...calendar[3], title: 'B' })
  const row = { months: Array(12).fill(500), backlog: {status:'available', open:20, mean_days:8},
    factors: { holiday: {shift:.2, matched:12}, holidayMix: Array(12).fill(.1),
      holidaySpecific: {A:{shift:-.4, matched:5}, B:{shift:.3, matched:4}} } }
  const project = makeProjector(row, calendar)
  for (const day of [40,41,42,43]) {
    const p = period(day)
    const omitted = makeProjector(row, calendar.filter(e => e.start !== day))
    const effect = holidayImpact(project(p, true), p)
    assert.equal(effect.specific, day < 42)
    assert.equal(effect.combined, day === 43)
    assert.equal(effect.delta < 0, day === 40)
    assert.ok(Math.abs(project(p).expected - omitted(p).expected - effect.delta) < 1e-9)
    assert.equal(Math.sign(project(p,true).value - omitted(p,true).value), Math.sign(effect.delta))
  }
  const namedOnly = makeProjector({...row, factors:{...row.factors, holiday:null}}, calendar)
  assert.equal(holidayImpact(namedOnly(period(40)), period(40)).matched, 5)
  assert.ok(holidayImpact(namedOnly(period(42)), period(42)).reason)
})

test('holiday pins compare one date with the ordinary-day forecast and open effects decay', () => {
  const holiday = { kind: 'holiday', areas: [], start: 40, end: 40 }
  const event = { kind: 'event', areas: [2], start: 39, end: 41 }
  const period = forecastPeriod('2026-12-04T00:00:00Z', { days: 40 })
  for (const shift of [.4, -.4]) {
    const row = { barangay_id: 1, months: Array(12).fill(300),
      backlog: { status: 'available', open: 15, mean_days: 6 },
      factors: { holiday: { shift, frequency: .05, matched: 12 } } }
    const withDay = makeProjector(row, [holiday, holiday, event])
    const ordinary = makeProjector(row, [])
    const delta = holidayImpact(withDay(period, true), period).delta
    assert.ok(delta * shift > 0)
    assert.ok(Math.abs(withDay(period).expected - ordinary(period).expected - delta) < 1e-9)
    assert.ok((withDay(period, true).value - ordinary(period, true).value) * shift > 0)
    for (const days of [0, 39, 200]) {
      assert.equal(withDay({ ...period, days }, true).value, ordinary({ ...period, days }, true).value)
    }
    const overlap = makeProjector({ ...row, barangay_id: 2 }, [holiday, event])(period)
    assert.equal(overlap.expected, ordinary(period).expected)
    assert.match(holidayImpact(overlap, period).reason, /overlaps/)
    assert.ok(holidayImpact(makeProjector({ ...row, factors: {} }, [holiday])(period), period).reason)
    assert.ok(holidayImpact({ ...overlap, status: 'suppressed' }, period).reason)
  }
})

test('onset uses the first exact daily crossing even if it later fades', () => {
  assert.equal(firstHeatDay(d => [0, 0.499, 0.5, 0.4][d], 3), 2)
  assert.equal(firstHeatDay(() => 0.499, 730), null)
})

test('local event comparison respects direction, eligibility and the 28-day limit', () => {
  const events = [6,2,2,6,2,6,6,2,4,6,2,6]
  const row = { status: 'projected', months: events.map(v => 10 + 5*v), factors: {events, upcoming: [6]} }
  const period = forecastPeriod('2026-12-04T00:00:00Z', { days: 6 })
  assert.ok(eventImpact(row, period).delta > 0)
  assert.ok(eventImpact({...row, months: events.map(v => 50 - 5*v)}, period).delta < 0)
  assert.ok(eventImpact(row, {...period, days: 29}).reason)
  assert.ok(eventImpact({...row, status: 'suppressed'}, period).reason)
  assert.ok(eventImpact({...row, factors: {}}, period).reason)
})
import { contribution, heatFloor, heatOpacity, linkNearby, zoneCount, zoneDistribution, zoneAmount } from './zoneProjection.js'

test('nearby zones emerge only from future arrivals, with two traceable contributions and no new mass', () => {
  const zones = [{ center: [1, 1], count: 40 }, { center: [1, 4], count: 40 }]
  const neighbors = zones.map(({ center }, i) => ({ center, meters: 150 * (i + 1) }))
  const nearby = linkNearby(zones, [
    { center: [1, 1], neighbors }, // occupied
    { center: [1, 2], neighbors },
    { center: [1, 3], neighbors }, // reused donors
  ])
  assert.equal(nearby.length, 1)
  const [a, b, target] = zoneDistribution({ zones, nearby, total: 100 }).values()
  for (const day of [0, 7, 31, 365, 7, 0]) {
    for (const row of [{ value: 20, balance: { open: 20, approvals: day, mean: 10 } }, { value: day }]) {
      const amount = p => zoneAmount(p, row, day, 28)
      const from = p => contribution(p, row, day, 28)
      assert.equal(amount(target), from(a) + from(b))
      assert.equal(from(a), 2 * from(b))
      assert.ok(Math.abs(amount(a) + amount(b) + amount(target) - row.value * .8) < 1e-8)
      assert.equal(heatOpacity(amount(target)) > 0, day > 0)
    }
  }
  assert.equal(zoneAmount(target, { value: 8, balance: { open: 20, approvals: 0, mean: 10 } }, 10), 0)
})

test('heat appears, strengthens and fades reversibly without rounding away the cutoff', () => {
  const amounts = [0, heatFloor - 0.001, heatFloor, 0.75, 1, 200]
  const result = amounts.map(heatOpacity)
  assert.deepEqual(result.slice(0, 2), [0, 0])
  assert.ok(result[2] > 0 && result[2] < result[3] && result[3] < 1)
  assert.deepEqual(result.slice(-2), [1, 1])
  assert.deepEqual([...amounts].reverse().map(heatOpacity), [...result].reverse())
  assert.equal(heatOpacity(null), 0)
  assert.equal(zoneCount(0.47), '0.47')
  assert.equal(zoneCount(0.499), '<0.5')
  assert.equal(zoneCount(heatFloor), '0.5')
})

test('local activity shifts the peak even with a fixed total, preserving unmapped and private shares', () => {
  for (const key of ['reports', 'visits', 'dispatches']) {
    const up = key === 'reports' ? [3, 24] : [24, 3]
    const zones = [
      { count: 31, signals: { [key]: [...up].reverse() } },
      { count: 30, signals: { [key]: up } },
      { count: 19, signals: { [key]: null } },
    ]
    const profiles = [...zoneDistribution({ zones, total: 100 }).values()]
    const open = days => profiles.map(p => zoneAmount(p, { value: 100, balance: { mean: 12 } }, days))
    assert.deepEqual(open(0), [31, 30, 19])
    const [a, b, c] = open(28)
    assert.ok(a < b && a < 31 && b > 30)
    assert.equal(c, 19)
    assert.ok(Math.abs(a + b + c - 80) < 1e-8)
    assert.ok(Math.abs(open(730)[0] - 31) < .01)
    for (const profile of profiles) {
      let previous = 0
      for (let day = 0; day < 731; day++) {
        const cumulative = zoneAmount(profile, { value: day }, day, 28)
        assert.ok(cumulative >= previous)
        previous = cumulative
      }
    }
  }
})
