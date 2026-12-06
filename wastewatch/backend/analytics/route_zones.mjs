// Reuse the map's exact projection, including shares reserved for nearby
// scenarios. Only historically observed zones can suggest route stops.
import { readFileSync } from 'node:fs'
import { forecastPeriod, makeProjector } from '../../frontend/src/pages/analytics/reportProjection.js'
import { heatFloor, linkNearby, zoneDistribution, zoneAmount } from '../../frontend/src/pages/analytics/zoneProjection.js'

const { history, spatial, days } = JSON.parse(readFileSync(0, 'utf8'))
if (history.provenance !== 'observed' || spatial.provenance !== 'observed') throw Error('Invalid source')
const row = history.barangays[0]
const projected = makeProjector(row, history.calendar)(forecastPeriod(history.as_of, { days }), true)
const hotspots = []
if (projected.status === 'projected' && spatial.status === 'available') {
  if (row.barangay_id !== spatial.barangay_id || spatial.total !== row.months.reduce((a,b)=>a+b,0)) {
    throw Error('Snapshot changed')
  }
  const zones = spatial.zones.sort((a,b)=>b.count-a.count)
  const nearby = linkNearby(zones, spatial.nearby)
  const profiles = zoneDistribution({ ...spatial, zones, nearby })
  zones.forEach((zone,i)=>{
    const open = zoneAmount(profiles.get(zone), projected, days, 0)
    if (open >= heatFloor) hotspots.push({ center:zone.center, number:i+1, open, past:zone.count })
  })
}
console.log(JSON.stringify({ eligible:projected.status === 'projected', hotspots }))
