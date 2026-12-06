// Explicit planning assumptions. These coefficients have not been fitted
// to local outcomes. Compare recorded activity in two complete 3-month blocks.
export const zoneFactors = [
  { key: 'reports', label: 'Reports', weight: 0.6 },
  { key: 'visits', label: 'Visits', weight: -0.2 },
  { key: 'dispatches', label: 'Dispatches', weight: -0.15 },
]

export function pressure(zone, { key, weight }) {
  const pair = zone.signals?.[key]
  if (!pair) return 0
  const [before, recent] = pair
  // Damp changes based on very few records.
  return weight * (recent - before) / (recent + before + 3)
}

// Candidate centers have already been geofenced. Resolve references only
// against the currently loaded, public zones, never against other candidates.
export function linkNearby(zones, candidates = []) {
  const byCenter = new Map(zones.map((zone, i) => [zone.center.join(), { zone, number: i + 1 }]))
  const occupied = new Set(byCenter.keys())
  const used = new Set()
  const nearby = []
  for (const { center, neighbors } of candidates) {
    if (occupied.has(center.join()) || neighbors.length !== 2) continue
    const sources = neighbors.map(n => ({ ...byCenter.get(n.center.join()), meters: n.meters }))
    if (sources[0].zone === sources[1].zone || sources.some(s =>
      !s.zone || used.has(s.zone) || !(s.meters >= 150 && s.meters <= 450))) continue
    occupied.add(center.join())
    sources.forEach(s => used.add(s.zone))
    nearby.push({ center, sources, count: 0 })
  }
  return nearby
}

export function zoneDistribution({ zones, total, nearby = [] }) {
  const profiles = new Map()
  let eligible = 0
  let weighted = 0
  for (const zone of zones) {
    const base = zone.count / total
    const usable = zoneFactors.some(f => zone.signals?.[f.key])
    const score = zoneFactors.reduce((sum, f) => sum + pressure(zone, f), 0)
    const weight = usable ? base * Math.exp(score) : 0
    profiles.set(zone, { base, weight })
    if (usable) eligible += base
    weighted += weight
  }
  // Leave both unmapped reports and zones without signals at their original
  // shares. Redistribute only among zones with usable local evidence.
  for (const p of profiles.values()) {
    p.change = p.weight ? eligible * p.weight / weighted - p.base : 0
  }
  for (const zone of nearby) {
    const donors = zone.sources.map(({ zone: source, meters }) => {
      const donor = profiles.get(source)
      donor.fraction = 0.2 * 150 / meters
      return donor
    })
    profiles.set(zone, { base: 0, donors })
  }
  return profiles
}

function knownAmount(profile, row, days, firstMonth) {
  const base = row.value * profile.base
  // Open stock turns over at the barangay's resolution rate. Recent
  // patterns fade over time. For cumulative approvals, only redistribute
  // the first 28 days so later growth cannot undo earlier allocations.
  const influenced = row.balance
    ? row.value * -Math.expm1(-days / row.balance.mean) * Math.exp(-days / 90)
    : Math.min(row.value, firstMonth)
  return base + influenced * profile.change
}

// Transfer only a share of future arrivals. Current reports cannot migrate.
function transferable(row, days) {
  if (!days || !row.value) return 0
  if (!row.balance) return 1
  const { open, mean, approvals } = row.balance
  const survivors = open * Math.exp(-days / mean)
  return Math.max(0, Math.min(approvals, row.value - survivors)) / row.value
}

export function contribution(donor, row, days, firstMonth) {
  return knownAmount(donor, row, days, firstMonth) * donor.fraction * transferable(row, days)
}

export function zoneAmount(profile, row, days, firstMonth) {
  if (profile.donors) return profile.donors.reduce((sum, p) => sum + contribution(p, row, days, firstMonth), 0)
  const amount = knownAmount(profile, row, days, firstMonth)
  return profile.fraction ? amount * (1 - profile.fraction * transferable(row, days)) : amount
}

// Display only. Never threshold the estimates used in totals or trend lines.
export const heatFloor = 0.5

export function firstHeatDay(sample, max) {
  // The trajectory can dip and reappear between presets.
  for (let day = 0; day <= max; day++) {
    if (sample(day) >= heatFloor) return day
  }
  return null
}

export function zoneCount(n) {
  if (n > 0 && n < 0.1) return '<0.1'
  const rounded = n.toFixed(1)
  // Do not round a cooling spot up into the next legend band.
  for (const edge of [heatFloor, 1, 3]) {
    if (n < edge && Number(rounded) === edge) {
      const precise = n.toFixed(2)
      return Number(precise) < edge ? precise : '<' + edge
    }
  }
  return rounded
}

export function heatOpacity(amount) {
  if (!(amount >= heatFloor)) return 0
  const t = Math.min(1, (amount - heatFloor) / (1 - heatFloor))
  return Math.round(35 + 65 * t * t * (3 - 2 * t)) / 100
}
