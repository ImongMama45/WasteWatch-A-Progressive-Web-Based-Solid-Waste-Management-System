import { useEffect, useId, useMemo, useRef, useState } from 'react'
import { LocateFixed } from 'lucide-react'
import L from 'leaflet'
import api from '../../api/client'
import { contribution, firstHeatDay, heatFloor, heatOpacity, linkNearby, pressure, zoneAmount, zoneCount, zoneDistribution, zoneFactors } from './zoneProjection'
import { dateAt } from './reportProjection'

const palette = ['#e19a0b', '#eb541c', '#ca1742', '#7637c0']
const band = estimate => estimate < 1 ? 0 : estimate < 3 ? 1 : 2

// Only the selection triggers a request. Time and view changes reuse the
// distribution. Never mix sources or paint an earlier request on a new area.
export function useZones(row, demo, asOf) {
  const id = row?.barangay_id
  const [result, setResult] = useState(null)
  useEffect(() => {
    setResult(null)
    if (demo || id == null) return
    const controller = new AbortController()
    api.get('/api/analytics/forecasts/report-zones/', {
      params: { barangay_id: id }, signal: controller.signal,
    }).then(({ data }) => {
      if (data.barangay_id !== id || data.provenance !== 'observed') throw new Error('Unexpected source')
      if (!controller.signal.aborted) setResult({ id, asOf, data })
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ id, asOf, data: { status: 'error' } })
    })
    return () => controller.abort()
  }, [id, demo, asOf])
  const source = demo ? row?.sampleZones : result?.id === id && result?.asOf === asOf ? result?.data : null
  const months = row?.months
  return useMemo(() => {
    if (!source) return { message: 'Loading report zones…' }
    if (source.status === 'error') return { message: 'Zones unavailable. Reselect the area to retry.' }
    if (source.status === 'suppressed') return { message: 'Locations hidden for privacy.' }
    if (!demo && (source.window_end !== asOf.slice(0, 7) + '-01' ||
        source.total !== months?.reduce((a, b) => a + b, 0))) {
      return { message: 'Report history changed. Refresh Forecasts.' }
    }
    if (!source.zones.length) return { message: 'No mapped zones with 3 or more past reports.' }
    const zones = [...source.zones].sort((a, b) => b.count - a.count)
    const mapped = zones.reduce((total, zone) => total + zone.count, 0)
    const nearby = linkNearby(zones, source.nearby)
    return { zones, nearby, all: [...zones, ...nearby], mapped, total: source.total }
  }, [source, months, asOf, demo])
}

export function useZoneForecast(data, row, picked, { period, project, origin, later, maxDay }, heat) {
  const profiles = useMemo(() => data.zones && zoneDistribution(data), [data])
  const firstMonth = useMemo(() =>
    profiles && project && !later ? project({ ...origin, days: 28 }, false).value : 0,
  [project, profiles, origin, later])
  const { amounts, peak, visible } = useMemo(() => {
    const amounts = new Map()
    let peak
    let visible = 0
    if (row && profiles) {
      for (const [zone, profile] of profiles) {
        const value = zoneAmount(profile, row, period.days, firstMonth)
        amounts.set(zone, value)
        if (value >= heatFloor) visible++
        if (value > (amounts.get(peak) ?? 0)) peak = zone
      }
    }
    return { amounts, peak, visible }
  }, [row, profiles, period, firstMonth])
  const focused = profiles?.has(picked) && (heat || !picked.sources) ? picked : null
  const active = focused ?? (heat ? peak : null) ?? data.zones?.[0]
  const profile = profiles?.get(focused)
  const sample = useMemo(() => profile && (days =>
    zoneAmount(profile, project({ ...origin, days }, later), days, firstMonth)
  ), [profile, project, origin, later, firstMonth])
  const nearby = Boolean(row && heat && profile?.donors)
  const first = useMemo(() => nearby ? firstHeatDay(sample, maxDay) : null, [nearby, sample, maxDay])
  const trend = row && focused && {
    first, firstLabel: first == null ? null : dateAt(origin, first),
    shares: profile.donors?.map(d => Math.round(100 * d.fraction)),
    sample, number: data.all.indexOf(focused) + 1, value: amounts.get(focused),
    parts: profile.donors?.map(p => contribution(p, row, period.days, firstMonth)),
    shift: amounts.get(focused) - row.value * profile.base,
  }
  return { active, peak, amounts, trend, visible, focused, points: heat ? data.all : data.zones }
}

function fade(path, opacity) {
  const element = path.getElement()
  element.style.opacity = opacity
  element.style.pointerEvents = opacity ? '' : 'none'
}

function fitNeighbors(map, zone) {
  const short = map.getSize().y < 250
  map.fitBounds([zone.center, ...zone.sources.map(s => s.zone.center)], {
    paddingTopLeft: [38, short ? 52 : 94], paddingBottomRight: [38, short ? 24 : 68],
    animate: false, maxZoom: 17,
  })
}

export function StreetZones({ controls, data, points, heat, amounts, focused, pick, peak }) {
  const [offline, setOffline] = useState(false)
  const [pixelScale, setPixelScale] = useState(0)
  const marks = useRef([])
  const prefix = 'zone' + useId().replace(/[^a-z0-9]/gi, '')
  useEffect(() => {
    const { map, byCode } = controls.current
    // Lucena is close to 14° N. Convert meters to screen pixels on zoom,
    // leaving a small visible glow even when the entire barangay fits.
    const resizeGlow = () => setPixelScale(map.getPixelWorldBounds().getSize().x / (40075017 * Math.cos(14 * Math.PI / 180)))
    resizeGlow()
    map.on('zoomend', resizeGlow)
    const attribution = L.control.attribution({ prefix: false }).addTo(map)
    attribution.addAttribution('&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">OpenStreetMap</a>')
    const tiles = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      updateWhenIdle: true, maxZoom: 18, keepBuffer: 1,
    }).on('tileerror', () => setOffline(true)).on('tileload', () => setOffline(false)).addTo(map)
    for (const layer of byCode.values()) layer.setStyle({ fillOpacity: .08 })
    return () => {
      map.off('zoomend', resizeGlow)
      tiles.remove().off()
      attribution.remove()
      for (const layer of byCode.values()) layer.setStyle({ fillOpacity: 1 })
    }
  }, [controls])

  useEffect(() => {
    if (!points) return
    const { map } = controls.current
    const group = L.layerGroup().addTo(map)
    // Separate pane keeps zone taps above the selected polygon.
    if (!map.getPane('zones')) map.createPane('zones').style.zIndex = 450
    const path = { pane: 'zones', bubblingMouseEvents: false, className: heat ? 'ac-zone-heat' : '' }
    marks.current = points.map(zone => {
      const choose = () => pick(zone)
      const halo = heat ? L.circleMarker(zone.center, {
        ...path, radius: 16, stroke: false, fillOpacity: 1,
      }).on('click', choose).addTo(group) : null
      const dot = L.circleMarker(zone.center, {
        ...path, radius: heat ? 5 : Math.min(12, 5 + Math.sqrt(zone.count) / 2),
        color: 'white', weight: 2, fillOpacity: 1,
      }).on('click', choose).addTo(group)
      return { dot, halo, zone }
    })
    // A neighboring glow should never steal taps from a pin.
    if (heat) for (const { dot } of marks.current) dot.bringToFront()
    return () => {
      group.remove()
      marks.current = []
    }
  }, [controls, points, heat, pick])

  useEffect(() => {
    if (!heat || !focused?.sources) return
    const { map } = controls.current
    const links = L.layerGroup().addTo(map)
    const style = { pane: 'zones', interactive: false, color: '#62209c', weight: 2 }
    for (const { zone, number } of focused.sources) {
      L.polyline([focused.center, zone.center], { ...style, dashArray: '5 5' }).addTo(links).bringToBack()
      L.circleMarker(zone.center, { ...style, radius: 15, fill: false })
        .bindTooltip('#' + number, { permanent: true, direction: 'top', offset: [0, -15],
          className: 'ac-zone-source', opacity: 1 }).addTo(links)
    }
    const fit = () => fitNeighbors(map, focused)
    fit()
    map.on('resize', fit)
    return () => { map.off('resize', fit); links.remove() }
  }, [controls, focused, heat])

  useEffect(() => {
    for (const mark of marks.current) {
      const { zone, dot, halo } = mark
      const value = heat ? amounts.get(zone) : 0
      const opacity = heat ? heatOpacity(value) : 1
      const tone = heat ? zone.sources ? 3 : band(value) : -1
      const chosen = zone === focused
      const locator = chosen && !opacity
      const leader = heat && zone === peak && opacity > 0
      // Absolute scale across dates. Redraw even inside a color band, but
      // skip subpixel changes and keep historical dots at their original size.
      const size = opacity ? Math.round(100 * value / (2 + value)) / 100 : 0
      const glow = heat ? Math.round(Math.max(14 + 24 * size, (28 + 66 * size) * pixelScale)) : 0
      if (mark.tone === tone && mark.chosen === chosen && mark.size === size &&
          mark.leader === leader && mark.opacity === opacity && mark.glow === glow) continue
      mark.tone = tone
      mark.chosen = chosen
      mark.size = size
      mark.leader = leader
      mark.opacity = opacity
      mark.glow = glow
      if (heat) {
        halo.setRadius(glow)
        halo.setStyle({ fillColor: 'url(#' + prefix + tone + ')' })
        fade(halo, opacity)
        dot.setRadius(locator ? 6 : (zone.sources ? 6 : 3) + 9 * size)
        fade(dot, chosen ? 1 : opacity)
      }
      dot.setStyle({
        fillColor: heat ? palette[tone] : '#13689d',
        fillOpacity: locator ? 0 : chosen ? opacity : 1,
        dashArray: zone.sources ? '3 2' : null,
        weight: chosen || leader ? 3 : 2, color: chosen ? '#172e36' : leader ? '#802345' : 'white',
      })
      if (chosen) dot.bringToFront()
    }
  }, [data, heat, amounts, peak, focused, prefix, pick, pixelScale])

  const shown = heat ? data.nearby?.filter(zone => amounts.get(zone) >= heatFloor) : null
  return <>
    {heat && data.nearby?.length > 0 && <button type="button" className="ac-nearby-count"
      disabled={!shown.length} aria-label="Focus nearby scenario" title="Cycle through visible nearby scenarios"
      onClick={() => {
        const next = shown[(shown.indexOf(focused) + 1) % shown.length]
        if (next === focused) fitNeighbors(controls.current.map, next)
        else pick(next)
      }}>◌ {shown.length} nearby · scenario</button>}
    <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden="true">
      <defs>{palette.map((color, i) => <radialGradient id={prefix + i} key={color}>
        <stop offset="0" stopColor={color} stopOpacity=".9" />
        <stop offset="55%" stopColor={color} stopOpacity=".6" />
        <stop offset="100%" stopColor={color} stopOpacity="0" />
      </radialGradient>)}</defs>
    </svg>
    {offline && <span className="ac-tiles-warning">Some streets unavailable</span>}
  </>
}

export function ZoneSummary({ data, points, active, heat, pick, controls, selected, demo, later, peak, trend, amounts, visible }) {
  const options = useMemo(() => points?.map((zone, i) =>
    <option value={i} key={i}>{zone.sources ? 'Nearby' : 'Zone'} {i + 1} · {zone.count} past</option>
  ), [points])
  if (!active) return <div className="ac-zone-stats" role="status">{data.message}</div>
  function locate(zone) {
    pick(zone)
    if (zone.sources) fitNeighbors(controls.current.map, zone)
    else controls.current.map.setView(zone.center, 17, { animate: false })
  }
  const projected = selected.status === 'projected'
  const shift = trend && Number(trend.shift.toFixed(1))
  return (
    <div className="ac-zone-panel">
    <section className="ac-zone-stats" aria-label="Selected report zone">
      <div>
        <select aria-label="Report zone" value={points.indexOf(active)}
          onChange={e => locate(points[Number(e.target.value)])}>{options}</select>
        <button type="button" aria-label="Locate zone" title="Locate zone" onClick={() => locate(active)}>
          <LocateFixed size={16} />
        </button>
        {projected && <button type="button" onClick={() => pick(trend ? null : active)}
          aria-label={trend ? 'Show barangay trend' : 'Show zone trend'}>
          {trend ? 'Barangay' : '≈ ' + zoneCount(amounts.get(active)) + (later ? ' open' : ' new') + ' ›'}
        </button>}
      </div>
      <div>
        <span>{demo ? 'Demo · ' : ''}{data.mapped}/{data.total} mapped</span>
        {heat && <b>{visible} {visible === 1 ? 'spot' : 'spots'}{visible > 0 && ' · Peak #' + (points.indexOf(peak) + 1)}</b>}
        {heat && (amounts.get(active) < heatFloor
          ? <span>{trend && '◯ '}Below {heatFloor}</span>
          : <span className="ac-zone-key" aria-label="Estimated reports per zone">
            {[heatFloor + '+', '1+', '3+'].map((label, i) => <span key={label}><i style={{ background: palette[i] }} />{label}</span>)}
          </span>)}
        {!heat && <span>Fixed · 12 mo · 150 m</span>}
      </div>
    </section>
    {trend?.parts && <section className="ac-zone-signals ac-nearby-why" aria-label="Nearby scenario explanation">
      <b>{trend.value >= heatFloor ? 'Why it appeared' : 'Below cutoff'} · {trend.firstLabel
        ? 'First reaches ' + heatFloor + ' on ' + trend.firstLabel
        : 'Stays below ' + heatFloor + ' over 2 years'}</b>
      <div>0 mapped in 12 mo · Assumed share of neighbors’ {later ? 'new reports still open' : 'new approvals'}</div>
      {active.sources.map(({ zone, number, meters }, i) => <div key={number}>
        <span>#{number} · {zone.count} past · ~{meters} m · {trend.shares[i]}%</span>
        <b>+{trend.parts[i].toFixed(2)} {later ? 'open' : 'new'}</b>
      </div>)}
    </section>}
    {trend && !trend.parts && <section className="ac-zone-signals" aria-label="Zone influences">
      <div>Assumed effects · Prior → recent 3 mo
        <b>{shift > 0 && '+'}{shift || 0} vs annual share</b>
      </div>
      <div>{zoneFactors.map(f => {
        const pair = active.signals?.[f.key]
        const change = pressure(active, f)
        return <span key={f.key}>{f.label} <b title={pair ? 'Assumed local pressure' : 'Unavailable or private'}>
          {pair ? pair.join('→') + (change > 0 ? ' ↑' : change < 0 ? ' ↓' : '') : '—'}
        </b></span>
      })}</div>
    </section>}
    </div>
  )
}
