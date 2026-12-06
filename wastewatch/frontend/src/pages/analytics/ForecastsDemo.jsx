import { useState } from 'react'
import ForecastLine from './ForecastLine'
import ReportsCard from './ObservedReportsCard'
import demoCenters from './demoZones.json'
import demoNearby from './demoNearby.json'

// Bundled by Vite only in development. These values are illustrative fixtures.
const HISTORY_KG = [2460, 3010, 2860, 3520, 3120, 3910, 0, 2700, 3310, 2610, 3750, 3260, 4160, 0]
const OUTLOOK_KG = [2800, 3400, 3000, 3900, 3500, 4260, 0]
const DEMO_BARANGAYS = [
  // Boundary, name, open now, typical monthly approvals.
  ['045624013', 'Barra', 0, 3],
  ['045624014', 'Bocohan', 0, 7],
  ['045624016', 'Cotta', 8, 25],
  ['045624018', 'Dalahican', 13, 51],
  ['045624019', 'Domoit', 3, 12],
  ['045624017', 'Gulang-gulang', 7, 21],
  ['045624020', 'Ibabang Dupay', 3, 18],
  ['045624021', 'Ibabang Iyam', 0, 0],
  ['045624022', 'Ibabang Talim', 4, 6],
  ['045624023', 'Ilayang Dupay', 3, 9],
  ['045624024', 'Ilayang Iyam', 3, 4],
  ['045624025', 'Ilayang Talim', 6, 13],
  ['045624026', 'Isabang', 6, 30],
  ['045624035', 'Market View', null],
  ['045624015', 'Mayao Castillo', 3, 5],
  ['045624027', 'Mayao Crossing', 5, 18],
  ['045624028', 'Mayao Kanluran', 4, 10],
  ['045624029', 'Mayao Parada', 4, 3],
  ['045624030', 'Mayao Silangan', 0, 4],
  ['045624032', 'Ransohan', 0, 6],
  ['045624033', 'Salinas', 5, 11],
  ['045624034', 'Talao-talao', 0, 7],
]

const manilaDate = new Intl.DateTimeFormat('en-GB', {
  year: 'numeric', month: 'numeric', day: 'numeric', timeZone: 'Asia/Manila',
})

// Generate related inputs and outcomes so the demo exercises the real fitting
// and validation path. These synthetic relationships are never model weights.
function sampleHistory([code, name, open, rate]) {
  const area = { barangay_id: code, geometry_code: code, name }
  if (rate == null) return { ...area, status: 'suppressed', months: null }
  const busy = Number(code) % 2 === 0
  const visits = [7, 15, 7, 15, 7, 15, 7, 15, 11, 7, 15, 7, busy ? 6 : 14]
  const dispatches = [3, 3, 9, 9, 3, 3, 9, 9, 6, 3, 9, 9, busy ? 9 : 4]
  const rain = [60, 60, 60, 60, 240, 240, 240, 240, 150, 240, 60, 240, 230]
  const events = [6, 2, 2, 6, 2, 6, 6, 2, 4, 6, 2, 6]
  const upcoming = busy ? [2, 6, 11, 15, 18, 22, 24] : [10]
  const months = events.map((days, i) => {
    const change = (11 - visits[i]) * .035 + (6 - dispatches[i]) * .03
      + (rain[i] - 150) * .001 + (days - 4) * .05
    return Math.round(rate * (1 + change))
  })
  const backlog = name === 'Barra' || !rate
    ? { status: 'insufficient', open }
    : { status: 'available', open, mean_days: 4 + Number(code) % 19 }
  const total = months.reduce((a, b) => a + b, 0)
  const centers = demoCenters[code] ?? []
  const weights = centers.map((_, i) => i === 1 ? .92 : 1 / (1 + i))
  const scale = total * 0.9 / weights.reduce((a, b) => a + b, 0)
  const zones = centers.map((center, i) => ({ center, count: Math.floor(weights[i] * scale) }))
    .filter(zone => zone.count >= 3)
  zones.forEach((zone, i) => {
    const pair = [Math.floor(zone.count * .38), Math.floor(zone.count * .07)]
    const reports = pair.some(n => n > 0 && n < 3) ? null : i % 2 ? pair.reverse() : pair
    zone.signals = {
      reports,
      visits: [[3, 13], [14, 3], [4, 7], [7, 3]][i] ?? null,
      dispatches: [[3, 8], [9, 3], [3, 3]][i] ?? null,
    }
  })
  // Illustrative fit summaries, never used by the observed-data projector.
  const shift = { Isabang: .35, Dalahican: -.32 }[name]
  const holiday = shift ? { shift, matched: 12, frequency: 17 / 365 } : null
  const holidaySpecific = name === 'Isabang' ? {
    'Christmas Day': { shift: .4, matched: 5 },
    'Rizal Day': { shift: -.25, matched: 4 },
  } : {}
  return { ...area, status: 'history', months, backlog,
    factors: { visits, dispatches, rain, events, upcoming, holiday, holidaySpecific,
      holidayEvidence: {}, sharedReason: holiday ? null : 'holidays' },
    sampleZones: { zones, total, nearby: demoNearby[code], status: 'available' } }
}

function buildDemo() {
  const now = new Date()
  const parts = Object.fromEntries(manilaDate.formatToParts(now).map(({ type, value }) => [type, Number(value)]))
  function dateAt(offset) {
    return new Date(Date.UTC(parts.year, parts.month - 1, parts.day + offset)).toISOString().slice(0, 10)
  }

  const barangays = DEMO_BARANGAYS.map(sampleHistory)
  const labels = ['Community cleanup', 'Public market fair', 'School festival']
  const calendar = barangays.flatMap(row => (row.factors?.upcoming ?? []).map((day, i) => ({
    kind: 'event', title: labels[i % labels.length] + ' (sample)', areas: [row.barangay_id],
    start: day, end: day,
  })))
  for (let year = parts.year; year <= parts.year + 2; year++) {
    for (const [month, day, title] of [[1, 1, "New Year's Day"], [5, 1, 'Labor Day'],
      [6, 12, 'Independence Day'], [12, 25, 'Christmas Day'], [12, 30, 'Rizal Day']]) {
      const start = (Date.UTC(year, month - 1, day) - Date.parse(dateAt(0))) / 86400000
      calendar.push({ kind: 'holiday', title, start, end: start, areas: [] })
      if (year !== parts.year) continue
      const lastYear = month < parts.month ? year : year - 1
      for (const row of barangays) {
        if (!row.factors || !row.months.some(Boolean)) continue
        const model = row.factors.holidaySpecific[title]
        const pairs = model?.shift > 0 ? [[5,3],[6,4],[7,5],[6,3.5],[6,4.5]]
          : model ? [[3,4],[3,5],[4,6],[3,4]]
          : row.factors.holiday ? [[3,4.5],[4,6],[3,5]]
          : [[3,4],[]]
        row.factors.holidayEvidence[title] = {
          matched: pairs.length, reason: model ? null : 'years',
          years: pairs.map((pair, i) => [lastYear - pairs.length + 1 + i, ...pair]),
        }
      }
    }
  }

  return {
    history: {
      as_of: now.toISOString(),
      provenance: 'demo',
      scope: 'citywide',
      barangays, calendar,
    },
    weight: {
      sufficient: true,
      history: HISTORY_KG.map((kg, index) => ({ date: dateAt(index - HISTORY_KG.length + 1), kg })),
      points: OUTLOOK_KG.map((kg, index) => ({
        date: dateAt(index + 1), expected_kg: kg,
        low_kg: Math.round(kg * .8), high_kg: Math.round(kg * 1.2),
      })),
    },
    snapshot: {
      as_of: now.toISOString(),
      provenance: 'demo',
      scope: 'citywide',
      barangays: DEMO_BARANGAYS.map(([code, name, value]) => ({
        barangay_id: code,
        geometry_code: code,
        name,
        value,
        status: value === null ? 'suppressed' : value === 0 ? 'zero' : 'observed',
      })),
    },
  }
}

export default function ForecastsDemo() {
  const [fixture] = useState(buildDemo)
  return (
    <>
      <ReportsCard history={{ data: fixture.history }} snapshot={{ data: fixture.snapshot }} demo />
      <ForecastLine forecast={fixture.weight} demo />
    </>
  )
}
