// Forecast route review. Advisory and read-only: the server suggests verified
// stops near forecast zones, the Admin accepts stops and previews an ordered
// loop, and only an explicit hand-off opens the normal Route Builder, where the
// existing save flow and its authorization still apply. Nothing here creates
// schedules, assigns trucks or dispatches teams.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { ArrowLeft, Info, RefreshCw, Route as RouteIcon } from 'lucide-react'
import api from '../../api/client'
import './ForecastRouteDraft.css'

const ENDPOINT = '/api/analytics/forecasts/route-draft/'
const LUCENA = [13.9414, 121.6234]

const longDate = new Intl.DateTimeFormat('en-PH', {
  weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC',
})

function message(err, fallback) {
  const data = err?.response?.data
  return data?.detail || data?.error || fallback
}

function km(meters) {
  return meters == null ? null : (meters / 1000).toFixed(1) + ' km'
}

function minutes(seconds) {
  return seconds == null ? null : Math.round(seconds / 60) + ' min'
}

function DraftMap({ stops, accepted, site, preview, decode }) {
  const holder = useRef(null)
  const map = useRef(null)
  const layer = useRef(null)

  useEffect(() => {
    map.current = L.map(holder.current, { scrollWheelZoom: false }).setView(LUCENA, 13)
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; OpenStreetMap contributors',
    }).addTo(map.current)
    layer.current = L.layerGroup().addTo(map.current)
    return () => { map.current.remove(); map.current = null }
  }, [])

  useEffect(() => {
    const group = layer.current
    group.clearLayers()
    const bounds = []
    const ordered = preview?.stops ?? []
    const orderOf = new Map(ordered.map(s => [s.stop_id, s.stop_order]))
    stops.forEach(stop => {
      const on = accepted.has(stop.stop_id)
      const order = orderOf.get(stop.stop_id)
      L.circleMarker([stop.lat, stop.lng], {
        radius: on ? 8 : 6, weight: 2, color: on ? '#155955' : '#98a2b3',
        fillColor: on ? '#155955' : '#ffffff', fillOpacity: on ? 0.85 : 1,
      }).bindTooltip((order ? order + '. ' : '') + stop.label).addTo(group)
      bounds.push([stop.lat, stop.lng])
    })
    if (site) {
      L.circleMarker([site.lat, site.lng], {
        radius: 7, weight: 2, color: '#1d2939', fillColor: '#1d2939', fillOpacity: 1,
      }).bindTooltip('Dumpsite · ' + site.name).addTo(group)
      bounds.push([site.lat, site.lng])
    }
    if (preview && site && ordered.length) {
      const road = preview.route_geometry ? decode(preview.route_geometry) : null
      const line = road?.length ? road : [[site.lat, site.lng], ...ordered.map(s => [s.lat, s.lng]), [site.lat, site.lng]]
      L.polyline(line, { color: '#155955', weight: 4, opacity: 0.8, dashArray: road?.length ? null : '6 6' }).addTo(group)
      line.forEach(p => bounds.push(p))
    }
    if (bounds.length && map.current) map.current.fitBounds(bounds, { padding: [24, 24], maxZoom: 16 })
  }, [stops, accepted, site, preview, decode])

  return <div ref={holder} className="frd-map" role="img" aria-label="Map of suggested stops, dumpsite and previewed route" />
}

export default function ForecastRouteDraft({ input, decode }) {
  const navigate = useNavigate()
  // Freeze the request: later timeline movement on the forecast map cannot change this draft.
  const [draft] = useState(() => ({ source: input?.source, date: input?.date, barangay_id: input?.barangay_id }))
  const [review, setReview] = useState(null)
  const [loadError, setLoadError] = useState('')
  const [loading, setLoading] = useState(true)
  const [accepted, setAccepted] = useState(() => new Set())
  const [dumpsiteId, setDumpsiteId] = useState('')
  const [preview, setPreview] = useState(null)
  const [previewing, setPreviewing] = useState(false)
  const [previewError, setPreviewError] = useState('')
  const [stale, setStale] = useState(false)
  const request = useRef(0)

  const load = useCallback(async () => {
    const id = ++request.current
    setLoading(true); setLoadError(''); setPreview(null); setPreviewError(''); setStale(false)
    try {
      const { data } = await api.post(ENDPOINT, draft)
      if (id !== request.current) return
      setReview(data)
      setAccepted(prev => new Set(data.stops.map(s => s.stop_id).filter(sid => prev.has(sid))))
      setDumpsiteId(prev => data.sites.some(s => String(s.id) === prev) ? prev
        : data.sites.length === 1 ? String(data.sites[0].id) : '')
    } catch (err) {
      if (id !== request.current) return
      setReview(null)
      setLoadError(message(err, 'Suggestions could not be loaded.'))
    } finally {
      if (id === request.current) setLoading(false)
    }
  }, [draft])

  useEffect(() => {
    load()
    return () => { request.current++ }
  }, [load])

  const stops = useMemo(() => review?.stops ?? [], [review])
  const site = review?.sites.find(s => String(s.id) === dumpsiteId) ?? null
  const chosen = stops.filter(s => accepted.has(s.stop_id))

  function toggle(stopId) {
    setPreview(null); setPreviewError('')
    setAccepted(prev => {
      const next = new Set(prev)
      if (next.has(stopId)) next.delete(stopId)
      else next.add(stopId)
      return next
    })
  }

  function chooseSite(value) {
    setPreview(null); setPreviewError('')
    setDumpsiteId(value)
  }

  async function runPreview() {
    if (!review || !site || chosen.length === 0) return
    setPreviewing(true); setPreviewError(''); setPreview(null)
    try {
      const { data } = await api.post(ENDPOINT, {
        ...draft, review: review.review, dumpsite_id: site.id, stop_ids: chosen.map(s => s.stop_id),
      })
      setPreview(data)
    } catch (err) {
      if (err?.response?.status === 409) setStale(true)
      setPreviewError(message(err, 'The route preview could not be created.'))
    } finally {
      setPreviewing(false)
    }
  }

  function openInBuilder() {
    if (!preview || !site) return
    navigate('/admin/routes', {
      state: {
        forecastRoute: {
          barangay_id: draft.barangay_id,
          dumpsite_id: site.id,
          date: draft.date,
          stops: preview.stops.map(s => ({
            stop_id: s.stop_id, lat: s.lat, lng: s.lng, label: s.label, barangay_id: s.barangay_id,
          })),
        },
      },
    })
  }

  const valid = draft.source === 'observed' && Number.isInteger(draft.barangay_id) && /^\d{4}-\d{2}-\d{2}$/.test(draft.date || '')
  const dateLabel = valid ? longDate.format(new Date(draft.date + 'T00:00:00Z')) : ''
  const byId = new Map(stops.map(s => [s.stop_id, s]))

  return (
    <div className="frd">
      <header className="frd-head">
        <button type="button" className="frd-link" onClick={() => navigate(-1)}>
          <ArrowLeft size={16} aria-hidden="true" /> Back to forecasts
        </button>
        <h1>Review suggested stops</h1>
        <p className="frd-sub">{review?.name ?? 'Barangay'}{dateLabel && ' · ' + dateLabel}</p>
      </header>

      <p className="frd-note" role="note">
        <Info size={16} aria-hidden="true" />
        <span>Suggestions only. Nothing is scheduled, assigned or dispatched from this page. Zone centers are estimated areas, and report counts do not establish truck load.</span>
      </p>

      {!valid && <p role="alert" className="frd-error">This draft is missing a forecast date or barangay. Start again from the Forecasts map.</p>}

      {valid && loading && <p role="status">Checking the live forecast and verified collection stops…</p>}

      {valid && !loading && loadError && (
        <div role="alert" className="frd-error">
          <p>{loadError}</p>
          <button type="button" className="frd-secondary" onClick={load}><RefreshCw size={14} aria-hidden="true" /> Try again</button>
        </div>
      )}

      {review && !loading && (
        <div className="frd-body">
          <section className="frd-panel" aria-labelledby="frd-evidence">
            <h2 id="frd-evidence">Evidence</h2>
            <dl className="frd-facts">
              <div><dt>Forecast</dt><dd>{review.eligible ? 'Projected from observed reports' : 'Not enough report history'}</dd></div>
              <div><dt>Forecast zones</dt><dd>{review.zones}</dd></div>
              <div><dt>Verified stops nearby</dt><dd>{stops.length}</dd></div>
            </dl>

            {!review.eligible && <p role="status">This barangay needs at least 12 approvals across 3 completed months in the past year before stops can be suggested.</p>}
            {review.eligible && review.zones === 0 && <p role="status">No forecast zone reaches the reporting threshold for this date.</p>}
            {review.eligible && review.zones > 0 && stops.length === 0 && (
              <p role="status">No verified collection stop lies within 300 m of the forecast zones. Consider an inspection instead of a route change.</p>
            )}

            {stops.length > 0 && (
              <table className="frd-table">
                <caption>Accept the stops to include. Ranked by expected open reports, then least recently verified.</caption>
                <thead>
                  <tr>
                    <th scope="col">Include</th>
                    <th scope="col">Stop</th>
                    <th scope="col">Zone</th>
                    <th scope="col">Expected open</th>
                    <th scope="col">Past reports</th>
                    <th scope="col">From zone center</th>
                    <th scope="col">Last verified</th>
                  </tr>
                </thead>
                <tbody>
                  {stops.map(stop => (
                    <tr key={stop.stop_id} className={accepted.has(stop.stop_id) ? 'on' : ''}>
                      <td>
                        <input type="checkbox" id={'frd-' + stop.stop_id} checked={accepted.has(stop.stop_id)}
                          onChange={() => toggle(stop.stop_id)} />
                      </td>
                      <th scope="row"><label htmlFor={'frd-' + stop.stop_id}>{stop.label}</label></th>
                      <td>{stop.zone}</td>
                      <td>{stop.open.toFixed(1)}</td>
                      <td>{stop.past}</td>
                      <td>{stop.meters} m</td>
                      <td>{stop.collected}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          <section className="frd-panel" aria-labelledby="frd-route">
            <h2 id="frd-route">Route preview</h2>
            <label className="frd-field">
              <span>Dumpsite</span>
              <select value={dumpsiteId} onChange={e => chooseSite(e.target.value)} disabled={review.sites.length === 0}>
                <option value="">{review.sites.length ? 'Select a dumpsite' : 'No dumpsite has capacity'}</option>
                {review.sites.map(s => <option key={s.id} value={String(s.id)}>{s.name}</option>)}
              </select>
            </label>
            <p className="frd-count">{chosen.length} of {stops.length} stops accepted</p>
            <div className="frd-actions">
              <button type="button" className="frd-secondary" onClick={runPreview}
                disabled={previewing || stale || !site || chosen.length === 0}>
                <RouteIcon size={14} aria-hidden="true" /> {previewing ? 'Ordering stops…' : 'Preview route'}
              </button>
              {stale && (
                <button type="button" className="frd-secondary" onClick={load}>
                  <RefreshCw size={14} aria-hidden="true" /> Refresh suggestions
                </button>
              )}
            </div>
            {previewError && <p role="alert" className="frd-error">{previewError}</p>}

            <DraftMap stops={stops} accepted={accepted} site={site} preview={preview} decode={decode} />

            {preview && (
              <div className="frd-preview" aria-live="polite">
                <ol>
                  <li>Start · {site.name}</li>
                  {preview.stops.map(s => <li key={s.stop_id}>{byId.get(s.stop_id)?.label ?? s.label}</li>)}
                  <li>Return · {site.name}</li>
                </ol>
                <p>
                  {preview.route_distance_m != null
                    ? 'Road distance ' + km(preview.route_distance_m) + (preview.route_duration_s != null ? ' · about ' + minutes(preview.route_duration_s) : '')
                    : 'Road routing unavailable. Stops are ordered by straight-line distance and shown with dashed lines.'}
                </p>
                <p>Continuing opens the Route Builder with these stops and this dumpsite. Assign the crew, days and shift there, check capacity and overlapping schedules, then save. Nothing is saved until you do.</p>
                <div className="frd-actions">
                  <button type="button" className="frd-primary" onClick={openInBuilder}>Continue in Route Builder</button>
                  <button type="button" className="frd-link" onClick={() => navigate(-1)}>Cancel</button>
                </div>
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  )
}
