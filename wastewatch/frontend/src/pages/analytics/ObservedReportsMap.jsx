import { useEffect, useRef, useState } from 'react'
import { Info, Scan, Maximize, X, Focus } from 'lucide-react'
import L from 'leaflet'
import { StreetZones, useZones, useZoneForecast, ZoneSummary } from './ReportZones'
import { heatFloor } from './zoneProjection'
import 'leaflet/dist/leaflet.css'

const LEGEND = [
  { key: 'zero', color: '#eff8ef', label: '0 open reports' },
  { key: 'low', color: '#a7dbb6', label: '1–4 open reports' },
  { key: 'medium', color: '#51a975', label: '5–9 open reports' },
  { key: 'high', color: '#146044', label: '10 or more open reports' },
  { key: 'suppressed', color: '#f2d49b', label: 'Hidden for privacy' },
  { key: 'unavailable', color: '#dce2dc', label: 'Outside scope or unavailable' },
]

const FORECAST_LEGEND = [
  { key: 'few', max: 4, color: '#cbf4e7', label: '0–4' },
  { key: 'low', max: 14, color: '#79ddc5', label: '5–14' },
  { key: 'medium', max: 49, color: '#2db6b5', label: '15–49' },
  { key: 'elevated', max: 149, color: '#247da5', label: '50–149' },
  { key: 'high', max: 499, color: '#364e91', label: '150–499' },
  { key: 'highest', max: Infinity, color: '#38256e', label: '500+' },
  { key: 'insufficient', color: '#fafbf8', label: 'Limited history' },
  ...LEGEND.slice(4),
]

function paintFor(row) {
  if (!row) return LEGEND[5]
  if (row.status === 'projected') return FORECAST_LEGEND.find(band => row.value <= band.max)
  if (row.status === 'insufficient') return FORECAST_LEGEND[6]
  if (row.status === 'suppressed') return LEGEND[4]
  if (row.status === 'zero') return LEGEND[0]
  if (row.status !== 'observed') return LEGEND[5]
  return row.value >= 10 ? LEGEND[3] : row.value >= 5 ? LEGEND[2] : LEGEND[1]
}

export function reportCount(row) {
  if (row.status === 'suppressed') return 'Hidden for privacy'
  if (row.status === 'insufficient') return row.reason ?? 'Limited history'
  return row.value == null ? 'Unavailable' : row.value.toLocaleString()
}

export const signedChange = value => (value > 0 ? '+' : '') + value.toFixed(1)

function popupContent(name, row, demo, period) {
  const content = document.createElement('div')
  const heading = document.createElement('strong')
  heading.textContent = name
  const detail = document.createElement('span')
  const count = row ? reportCount(row) : 'Unavailable in this view'
  detail.textContent = row?.status === 'projected'
    ? '≈ ' + count + (row.balance ? ' still open' : ' new approvals')
    : row?.value != null && row.status !== 'suppressed'
    ? count + (row.value === 1 ? ' open report' : ' open reports')
    : count
  content.append(heading, detail)
  if (row?.status === 'projected') {
    const applied = row.effects?.filter(effect => effect.change != null)
    const lines = row.balance ? [
      (period.scenario ? 'Scenario' : 'Forecast') + ' · ' + period.endLabel,
      row.balance.open + ' open now',
      '+ ' + row.balance.approvals + ' new approvals',
      '− ' + row.balance.resolved + ' expected resolutions',
      'Mean time to resolve · ' + row.balance.mean + ' days',
    ] : [
      (period.scenario ? 'Scenario' : 'Forecast') + ' · ' + period.label,
      'Rough range ' + row.low + '–' + row.high,
      applied.length ? 'History alone · ' + row.baseline.toFixed(1) : 'Approval history only',
      ...applied.map(e => e.label + '  ' + signedChange(e.change)),
    ]
    for (const line of lines) {
      const caption = document.createElement('span')
      caption.className = 'ac-projection-note'
      caption.textContent = line
      content.append(caption)
    }
  }
  if (demo) {
    const source = document.createElement('small')
    source.textContent = 'Local demo'
    content.append(source)
  }
  return content
}

function InteractiveMap({ boundaries, rows, demo, period, tableSelection, onSelect, controls, expand, full, setAreaName, street, setZoomed, setLayer, zoneProps, layerControls }) {
  const container = useRef(null)

  useEffect(() => {
    const map = L.map(container.current, {
      attributionControl: false,
      trackResize: false, // ResizeObserver handles viewport and dock changes together.
      zoomAnimation: false, // A pending city zoom must not override a new area selection.
      zoomSnap: 0.25,
      maxZoom: 18,
      maxBoundsViscosity: 1,
      scrollWheelZoom: false,
    })
    map.zoomControl.setPosition('bottomleft')
    const byCode = new Map()
    const areas = L.geoJSON(boundaries, {
      style: { color: '#63796c', weight: 1, fillOpacity: 1 },
      onEachFeature(feature, layer) {
        const code = feature.properties.brgy_code
        byCode.set(code, layer)
        layer.bindPopup('', {
          // Leaflet subscribes to preclick when the popup opens. Keep zone
          // taps from clearing the barangay selection underneath them.
          closeOnClick: false,
          className: 'ac-report-popup', maxWidth: 185, autoPanPadding: [10, 12],
          autoPanPaddingBottomRight: [10, 56],
        })
        layer.on('popupopen', () => {
          layer.setStyle({ color: '#103c2a', weight: 3 }).bringToFront()
          setAreaName(feature.properties.brgy_name)
          onSelect(controls.current?.rowsByCode.get(code)?.barangay_id ?? null)
        })
        layer.on('popupclose', () => {
          layer.setStyle({ color: '#63796c', weight: 1 })
          setAreaName(null)
          setLayer(null)
          onSelect(null)
        })
      },
    }).addTo(map)
    const bounds = areas.getBounds()
    const fitOptions = { padding: [20, 22], animate: false }
    function fitCity() {
      map.closePopup()
      onSelect(null)
      map.fitBounds(bounds, fitOptions)
    }
    map.on('zoomend', () => setZoomed(map.getZoom() >= 15))
    fitCity()
    map.setMaxBounds(bounds.pad(0.6))
    let focused
    const areaOptions = { padding: [32, 36], maxZoom: 16, animate: false }
    function focusArea(row) {
      const layer = byCode.get(row?.geometry_code)
      if (!layer) return
      focused = layer
      map.fitBounds(layer.getBounds(), areaOptions)
      layer.openPopup()
    }
    controls.current = { map, byCode, fitCity, focusArea }
    const resize = new ResizeObserver(() => {
      const size = map.getSize()
      const atCityView = map.getBounds().contains(bounds)
      const atAreaView = focused?.isPopupOpen() && map.getBounds().contains(focused.getBounds())
      map.invalidateSize({ pan: true, animate: false })
      map.setMinZoom(0)
      map.setMinZoom(map.getBoundsZoom(bounds, false, [40, 44]))
      if (!size.equals(map.getSize())) {
        if (atAreaView) map.fitBounds(focused.getBounds(), areaOptions)
        else if (atCityView) map.fitBounds(bounds, fitOptions)
      }
    })
    resize.observe(container.current)
    return () => {
      resize.disconnect()
      controls.current = null
      map.remove()
    }
  }, [boundaries, controls, onSelect, setAreaName, setZoomed, setLayer])

  // In fullscreen the header and details replace the floating popup. Keep
  // Leaflet's selection and zoom without panning to an invisible popup.
  useEffect(() => {
    const { map, byCode } = controls.current
    if (full) map.scrollWheelZoom.enable()
    else map.scrollWheelZoom.disable()
    for (const layer of byCode.values()) {
      const popup = layer.getPopup()
      popup.options.autoPan = !full && !street
      popup.options.closeOnEscapeKey = !full
      if (!full && !street && layer.isPopupOpen()) popup.update()
    }
  }, [boundaries, controls, full, street])

  // Update the layer in place so moving through time keeps the map and popup in view.
  useEffect(() => {
    const { map, byCode } = controls.current
    const rowsByCode = new Map(rows.map(row => [row.geometry_code, row]))
    controls.current.rowsByCode = rowsByCode
    for (const [code, layer] of byCode) {
      const row = rowsByCode.get(code)
      const fillColor = paintFor(row).color
      if (layer.options.fillColor !== fillColor) layer.setStyle({ fillColor })
      if (!street && !full) layer.setPopupContent(() => popupContent(row?.name ?? layer.feature.properties.brgy_name, row, demo, period))
      if (layer.isPopupOpen()) onSelect(row?.barangay_id ?? null)
    }
    function labelCounts() {
      const placed = []
      const visible = new Set()
      for (const [code, layer] of byCode) {
        const row = rowsByCode.get(code)
        if (street || row?.status !== 'projected') continue
        const bounds = layer.getBounds()
        const size = map.project(bounds.getSouthEast()).subtract(map.project(bounds.getNorthWest()))
        if (size.x < 35 || size.y < 26) continue
        const center = map.project(layer.getCenter())
        if (placed.some(p => Math.abs(p.x - center.x) < 40 && Math.abs(p.y - center.y) < 22)) continue
        placed.push(center)
        visible.add(layer)
        const count = reportCount(row)
        if (layer.getTooltip()) {
          if (layer.getTooltip().getContent() !== count) layer.setTooltipContent(count)
          continue
        }
        layer.bindTooltip(count, {
          permanent: true, direction: 'center', className: 'ac-map-count', opacity: 1,
        })
      }
      for (const layer of byCode.values()) {
        if (!visible.has(layer) && layer.getTooltip()) layer.unbindTooltip()
      }
    }
    labelCounts()
    map.on('zoomend', labelCounts)
    return () => map.off('zoomend', labelCounts)
  }, [boundaries, rows, demo, period, controls, onSelect, street, full])

  useEffect(() => {
    if (!tableSelection || !controls.current) return
    controls.current.map.closePopup()
    controls.current.focusArea(tableSelection)
    onSelect(tableSelection.barangay_id)
  }, [tableSelection, boundaries, controls, onSelect])

  return (
    <div className={'ac-map-frame' + (street ? ' ac-streets' : '')}>
      {layerControls}
      {street && <StreetZones {...zoneProps} />}
      <div className="ac-map-viewport" ref={container} role="region" aria-label="Interactive Lucena barangay map" />
      <button type="button" className="ac-map-fit ac-map-expand" onClick={expand}
        aria-label="Open fullscreen map" title="Open fullscreen map">
        <Maximize size={18} aria-hidden="true" />
      </button>
      <button type="button" className="ac-map-fit" onClick={() => controls.current?.fitCity()} aria-label="Fit all Lucena barangays" title="Fit all Lucena barangays">
        <Scan size={18} aria-hidden="true" />
      </button>
    </div>
  )
}

export default function ObservedReportsMap(props) {
  const [boundaries, setBoundaries] = useState(null)
  const [full, setFull] = useState(false)
  const [details, setDetails] = useState(false)
  const [areaName, setAreaName] = useState(null)
  const dialog = useRef(null)
  const controls = useRef(null)
  const { selected, demo, period, later, rows, timeline } = props
  const [layer, setLayer] = useState(null)
  const [zoomed, setZoomed] = useState(false)
  const [picked, pick] = useState(null)
  const canExplore = period && selected?.geometry_code && selected.status !== 'suppressed'
  const projected = selected?.status === 'projected'
  const mode = !canExplore ? 'Areas' : layer ?? (zoomed ? 'Heatmap' : 'Areas')
  const street = mode !== 'Areas'
  const heat = mode === 'Heatmap' && projected
  const data = useZones(canExplore ? selected : null, demo, props.timestamp)
  const forecast = useZoneForecast(data, street && projected ? selected : null, picked, props, heat)
  const zoneProps = { data, ...forecast, heat, controls, pick, selected, demo, later }
  const layerControls = canExplore && (
    <div className="ac-zone-switch" role="group" aria-label="Map layers">
      {['Areas', 'Past dots', 'Heatmap'].map(name => (
        <button key={name} type="button" disabled={name === 'Heatmap' && !projected}
          aria-pressed={(street && !heat ? 'Past dots' : mode) === name}
          onClick={() => {
            if (name !== 'Areas' && !street) controls.current.focusArea(selected)
            setLayer(name)
          }}>{name}</button>
      ))}
    </div>
  )
  const metric = later ? 'Open later' : period ? 'New approvals' : 'Open now'

  // A modal dialog occupies the browser's top layer, including on phones
  // without element fullscreen support. Keep the same map and timeline mounted.
  function expand() {
    dialog.current.close()
    dialog.current.showModal()
    setFull(true)
  }
  function collapse() {
    dialog.current.close()
    dialog.current.open = true
    setDetails(false)
    setFull(false)
    requestAnimationFrame(() => dialog.current?.querySelector('.ac-map-expand')?.focus({ preventScroll: true }))
  }

  const [mapError, setMapError] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    fetch('/data/lucena_barangays.geojson', { signal: controller.signal })
      .then(response => {
        if (!response.ok) throw new Error('Map boundaries unavailable')
        return response.json()
      })
      .then(geo => {
        if (!controller.signal.aborted) setBoundaries(geo)
      })
      .catch(() => {
        if (!controller.signal.aborted) setMapError(true)
      })
    return () => controller.abort()
  }, [])

  if (mapError) return <><p role="status">Map boundaries are unavailable. Use the barangay table below to read counts.</p>{timeline?.()}{props.children}</>
  if (!boundaries) return <p role="status">Loading Lucena boundaries…</p>

  return (
    <dialog ref={dialog} open className={'ac-map-shell' + (full ? ' ac-map-full' : '')}
      aria-label="Lucena report map" onCancel={event => {
        event.preventDefault()
        if (details) setDetails(false)
        else collapse()
      }}>
      {full && <header className="ac-map-bar">
        <select aria-label="Focus barangay" value={selected?.geometry_code ?? ''}
          onChange={event => {
            setDetails(false)
            if (!event.target.value) controls.current.fitCity()
            else {
              controls.current.focusArea(rows.find(row => row.geometry_code === event.target.value))
              setLayer('Heatmap')
            }
          }}>
          <option value="">{selected?.geometry_code ? 'Lucena · All areas' : selected?.name ?? areaName ?? 'Lucena · All areas'}</option>
          {rows.filter(row => row.geometry_code).map(row =>
            <option key={row.barangay_id} value={row.geometry_code}>{row.name}</option>)}
        </select>
        <button type="button" disabled={!selected?.geometry_code} title="Zoom to barangay"
          aria-label="Zoom to barangay" onClick={() => controls.current.focusArea(selected)}><Focus size={18} /></button>
        <button type="button" aria-label="Legend and details" title="Legend and details"
          aria-expanded={details} onClick={() => setDetails(!details)}><Info size={19} /></button>
        <button type="button" autoFocus aria-label="Exit fullscreen map" title="Exit fullscreen map"
          onClick={collapse}><X size={22} /></button>
        <div className="ac-map-status">
          {demo && <b>Demo</b>}
          <span>{metric}{period?.scenario && ' · Scenario'}</span>
          <strong>{selected?.status === 'projected' && period.days > 0 && '≈ '}
            {selected ? reportCount(selected) : areaName ? 'Outside scope' :
            period && !timeline ? 'No estimates' : 'Tap a barangay'}</strong>
        </div>
      </header>}
      <InteractiveMap boundaries={boundaries} {...props} controls={controls} setAreaName={setAreaName}
        full={full} expand={expand} street={street} setZoomed={setZoomed}
        setLayer={setLayer} layerControls={layerControls} zoneProps={zoneProps} />
      <div className="ac-forecast-dock">
        {timeline?.(forecast.trend)}
        {props.routeAction}
        {street && <ZoneSummary {...zoneProps} />}
      </div>
      <div className="ac-map-details" hidden={full && !details}>
        {full && <p>As of {props.asOf} PHT{demo && ' · Local demo'}</p>}
        {period && <p className="ac-area-note">Select a barangay and zoom in or choose Heatmap. Tap a zone or use the locator below the chart. Hotspots suggest where reports may recur. Exact garbage locations are unknown.</p>}
        {street && <p className="ac-area-note">
          {demo && 'Demo zones are fictional. '}Past dots group first approvals in the last 12 complete months
          into roughly 150 m zones. Blue dots show historical totals. On Heatmap, larger, warmer
          spots mean more expected reports. Spots appear at {heatFloor} expected reports and fade out
          below that level. A hollow ring marks a selected zone below the cutoff. Its estimate still
          counts toward the total. Open later can rise and fall as reports resolve. New approvals
          accumulate over time. Glows do not show the extent of a garbage pile.
          Peak follows the highest
          estimate. Tap a spot for its trend. Even at Now, zone counts are estimates.
          Missing or out-of-area locations and zones with fewer than 3 reports are left unmapped.
          Each zone starts with its annual share. Arrows indicate assumed pressure from changes
          in the last 3 complete months versus the previous 3. More approvals increase pressure.
          More GPS-tagged collection visits or sanitation dispatches reduce it. These assumptions
          are unvalidated and do not establish cause. A dash means missing, private or unusable data.
          Zero means no recorded activity. Visits count once per route, zone and day.
          Adjustments compete for the same mapped total. Without local signals the starting share is unchanged.
          Open estimates adjust as reports resolve, then drift back toward historical shares.
          Local activity adjusts the first 28 days of new approvals. Holiday patterns can apply throughout the timeline.
        </p>}
        {heat && <p className="ac-area-note">
          Purple dashed spots are nearby scenarios in zones with no mapped first approvals in the
          last 12 complete months. Tap one to highlight its two source zones. A candidate lies
          between them, within about 450 m of each, inside this barangay. Each source contributes
          20% of its estimated future arrivals at 150 m, 10% at 300 m, and proportionally less
          with distance. Open later counts only arrivals expected to remain open. Those amounts
          are deducted from the sources. This proximity assumption is unvalidated and ignores
          roads and barriers. Missing GPS can leave gaps. Privacy restrictions or a lack of
          eligible pairs can prevent nearby scenarios.
        </p>}
        {props.children}
        {!street && <ul className="ac-map-legend" aria-label={props.later ? 'Estimated still open' : props.period ? 'Estimated new approvals' : 'Open report map legend'}>
          {(props.period ? FORECAST_LEGEND : LEGEND).map(({ key, color, label }) => (
            <li key={key}><span style={{ background: color }} aria-hidden="true" />{label}</li>
          ))}
        </ul>}
        <div className="ac-map-guide">
          <Info size={16} aria-hidden="true" />
          <div><strong>How to read the map</strong>
            <p>{props.later
              ? 'Darker shades mean more reports are expected to remain open on the selected date. Tap an area to see how new approvals and resolutions change the count.'
              : props.period
              ? 'Darker shades mean more new report approvals expected over the selected period. Tap a barangay to see its estimate and what influenced it.'
              : 'Darker green means more approved reports are still open. Tap a barangay for its count.'} Drag to pan and pinch or use + and − to zoom.</p>
            {props.period && <details>
              <summary>How the estimate works</summary>
              {props.later && <p>Open later starts with today’s approved open reports, adds forecast approvals and subtracts expected resolutions. The daily resolution rate uses dated closures divided by time spent open over the past 365 days, including ongoing cases. Only the latest approval cycle counts. At least 5 dated closures are required. The model assumes a steady resolution rate and allows less time for new arrivals to close. Future reopenings and capacity changes are outside this estimate.</p>}
              <p>Each report counts once at first approval, including reports since resolved. The model needs 12 approvals across at least 3 of the last 12 complete months. It compares the overall daily rate with the most recent 3 months when there is enough history, then multiplies the chosen rate by days ahead.</p>
              <p>With at least 9 months of history, the model tests local patterns against the last 3 months. Factors apply together only if they reduce average absolute error by more than 10%. Missing, private or nearly constant inputs are skipped.</p>
              <p>Visits count collection routes per day. Dispatches count acknowledged or completed hotspot assignments linked to a sanitation team on duty. Both use last month’s records. Event days include published barangay and citywide events, counting overlaps once.</p>
              {!props.demo && <p>City rainfall uses last month’s precipitation in Lucena, aggregated from <a href="https://open-meteo.com/en/docs/historical-weather-api">Open-Meteo</a> under <a href="https://creativecommons.org/licenses/by/4.0/">CC BY 4.0</a>.</p>}
              <p>Local activity and weather adjustments cover up to 28 days and together are capped at 40% of the history estimate.</p>
              <p>Each barangay compares holidays with two earlier ordinary days on the same weekday. A named holiday needs at least 4 matched years in the last 6 years and over 10% lower error on the latest two. Otherwise we try the shared pattern from the last 12 completed months, requiring 9 active months, 10 matched holidays and over 10% lower error on the latest third.</p>
              <p>Both patterns must keep the same direction in the recent check. We cap changes at ±40% of the ordinary rate and skip local event dates. Approval timing can reflect office closures. Long-term scenarios assume the pattern persists.</p>
            </details>}
          </div>
        </div>
      </div>
    </dialog>
  )
}
