import { useEffect, useMemo, useRef, useState } from 'react'
import { edgeProgress, edgeSpeed, edgeWindow, wheelSize, timelinePointers, windowStops, zoomWindow } from './timelineZoom'
import { Pause, Play } from 'lucide-react'
import { zoneCount } from './zoneProjection'
import CalendarPins from './CalendarPins'

const compact = new Intl.NumberFormat('en-PH', { notation: 'compact', maximumFractionDigits: 1 })

// Interpolate between the same dated ticks used by the calendar rail.
function position(days, stops) {
  const right = stops.findIndex(stop => stop.days >= days)
  if (right <= 0) return 0
  const left = stops[right - 1].days
  return right - 1 + (days - left) / (stops[right].days - left)
}

function dayAt(x, stops) {
  const i = Math.floor(x)
  const start = stops[i].days
  return Math.round(start + (x - i) * ((stops[i + 1]?.days ?? start) - start))
}

function useCurve(project, horizons, sample, later, view) {
  const cache = useMemo(() => new Map(), [project, horizons, sample, later])
  return useMemo(() => {
    if (!sample && project?.(horizons[0], later).status !== 'projected') return null
    const values = new Map()
    function include(d) {
      if (!cache.has(d)) cache.set(d, sample ? sample(d) : project({ ...horizons[0], days: d }, later).value)
      values.set(d, cache.get(d))
    }
    include(0)
    for (let d = view.start; d <= view.end; d++) include(d)
    return values
  }, [cache, project, horizons, sample, later, view.start, view.end])
}

export default function ForecastTimeline({ period, stops: horizons, project, selected, setDay, demo, zone, calendar, later }) {
  const [playing, setPlaying] = useState(false)
  const gesture = useRef({ points: new Map() })
  const slider = useRef(null)
  const day = period.days
  const max = horizons.at(-1).days
  const [view, setRange] = useState(() => zoomWindow(30, day, max))
  const [direction, setDirection] = useState(0)
  const velocity = useRef(0)
  function edge(speed) {
    velocity.current = speed
    setDirection(Math.sign(speed))
  }
  const latest = useRef(null)
  const stops = useMemo(() => windowStops(horizons, view), [horizons, view])
  const curve = useCurve(project, horizons, zone?.sample, later, view)
  const last = stops.length - 1
  const x = position(day, stops)
  const count = zone?.value ?? selected?.value
  const delta = curve ? Number((count - curve.get(0)).toFixed(1)) || 0 : 0
  const samples = new Map(curve)
  if (view.start) samples.delete(0)
  if (curve) samples.set(day, count)
  const min = Math.min(...samples.values())
  const span = Math.max(...samples.values()) - min
  const y = value => span ? 51 - (value - min) * 29 / span : 37
  const height = curve ? 60 : 28
  const split = horizons[horizons.findIndex(stop => stop.scenario) - 1].days
  const points = curve ? [...samples.keys()].sort((a, b) => a - b) : stops.map(s => s.days)
  function coordinates(days) {
    return days.map(d => (position(d, stops) + 0.5) + ',' + (curve ? y(samples.get(d)) : 14)).join(' ')
  }

  useEffect(() => {
    if (!playing) return
    if (day >= max) {
      setPlaying(false)
      return
    }
    const timer = setTimeout(() => {
      const next = Math.min(max, day + Math.max(1, Math.round(view.size / 100)))
      if (next > view.end) setRange(zoomWindow(view.size, next, max, 1))
      setDay(next)
    }, view.size <= 30 ? 500 : 180)
    return () => clearTimeout(timer)
  }, [playing, day, max, setDay, view])

  latest.current = { view, zoom, locate }
  useEffect(() => {
    if (!direction) return
    let previous = performance.now()
    let progress = 0
    function advance(now) {
      if (!gesture.current.single?.dragging || Math.sign(velocity.current) !== direction) return
      progress = edgeProgress(progress, velocity.current, now - previous)
      previous = now
      if (progress >= 1) {
        progress -= 1
        const current = latest.current.view
        const next = edgeWindow(current, direction, max)
        if (next.start === current.start) return edge(0)
        setRange(next)
        setDay(direction < 0 ? next.start : next.end)
      }
      frame = requestAnimationFrame(advance)
    }
    let frame = requestAnimationFrame(advance)
    return () => cancelAnimationFrame(frame)
  }, [direction, max, setDay])

  useEffect(() => {
    const plot = slider.current.parentElement
    function wheel(e) {
      if (!e.ctrlKey || !e.deltaY) return
      e.preventDefault()
      const { view, locate, zoom } = latest.current
      const anchor = locate(e.clientX)
      zoom(wheelSize(view.size, e), anchor.day, anchor.fraction)
    }
    function cancel() {
      edge(0)
      gesture.current.points.clear()
      gesture.current.single = gesture.current.pinch = null
    }
    plot.addEventListener('wheel', wheel, { passive: false })
    window.addEventListener('blur', cancel)
    return () => {
      plot.removeEventListener('wheel', wheel)
      window.removeEventListener('blur', cancel)
    }
  }, [])

  function pick(next) {
    setPlaying(false)
    next = Math.max(0, Math.min(max, next))
    if (next < view.start || next > view.end) setRange(zoomWindow(view.size, next, max))
    setDay(next)
  }
  function zoom(size, anchor = day, fraction = .5) {
    setPlaying(false)
    edge(0)
    const next = zoomWindow(size, anchor, max, fraction)
    setRange(next)
    if (day < next.start || day > next.end) setDay(anchor)
  }
  function onKey(event) {
    if (event.ctrlKey || event.metaKey) return
    if (['+', '=', '-', '0'].includes(event.key)) {
      event.preventDefault()
      zoom(event.key === '0' ? max : view.size * (event.key === '-' ? 1.5 : 1/1.5))
      return
    }
    const keys = {
      ArrowLeft: day - 1, ArrowDown: day - 1, ArrowRight: day + 1, ArrowUp: day + 1,
      PageDown: stops[Math.max(0, Math.ceil(x) - 1)].days,
      PageUp: stops[Math.min(last, Math.floor(x) + 1)].days,
      Home: 0, End: max,
    }
    if (Object.hasOwn(keys, event.key)) {
      event.preventDefault()
      pick(keys[event.key])
    }
  }
  function locate(clientX) {
    const { left, width } = slider.current.getBoundingClientRect()
    const step = width / stops.length
    const at = Math.max(0, Math.min(last, (clientX - left) / step - 0.5))
    const date = dayAt(at, stops)
    return { fraction: (date - view.start) / (view.end - view.start), day: date,
      speed: edgeSpeed(clientX - left, width, step / 2) }
  }

  const label = period.scenario ? 'Scenario' : day ? 'Forecast' : 'Now'
  const title = curve ? selected.name + (zone ? (zone.parts ? ' · Nearby ' : ' · Zone ') + zone.number : '') : label
  const metric = later ? 'open' : 'new'
  const readout = curve ? (zone ? zoneCount(count) : count.toLocaleString()) + ' ' + metric + ' · ' + period.endLabel : period.endLabel
  return (
    <section className="ac-open-trend" aria-label={curve ? 'Report trend for ' + title : 'Forecast timeline'}>
      <div className="ac-trend-header">
        <button type="button" aria-label={playing ? 'Pause timeline' : 'Play timeline'} onClick={() => {
          if (day === max) pick(view.start)
          setPlaying(!playing)
        }}>{playing ? <Pause size={16} /> : <Play size={16} />}</button>
        <div>
          <strong>{title}{demo && ' · Demo'}</strong>
          <span>{curve && (zone || day > 0) && '≈ '}{readout}</span>
        </div>
        {curve && <div className="ac-trend-delta"><strong>{delta > 0 && '+'}{delta.toLocaleString()}</strong><span>vs now</span></div>}
      </div>
      <div className="ac-trend-plot" style={{ height: height + 26 }}
        {...timelinePointers(gesture.current, { size: view.size, edge, locate, zoom, pick, pause: () => setPlaying(false) })}>
        <svg style={{ height }} viewBox={'0 0 ' + stops.length + ' ' + height} preserveAspectRatio="none" aria-hidden="true">
          <polyline points={coordinates(points.filter(d => d <= split))} />
          <polyline points={coordinates(points.filter(d => d >= split))} strokeDasharray="4 4" />
        </svg>
        <div className="ac-trend-slider" ref={slider} role="slider" tabIndex={0}
          aria-label="Forecast date" aria-description="Drag to an edge to keep scrolling. Pinch, Ctrl + wheel, or use plus and minus to zoom. Press 0 for the full timeline." aria-valuemin={0} aria-valuemax={max} aria-valuenow={day}
          aria-valuetext={label + ' · ' + readout} onKeyDown={onKey} style={{ height }}>
          <div className="ac-trend-marker" aria-hidden="true" style={{ left: (x + 0.5) / stops.length * 100 + '%' }}>
            <div className="ac-trend-cursor" style={{ top: curve ? y(count) : 14 }} />
          </div>
        </div>
        {stops.map(stop => (
          <div className="ac-trend-step" key={stop.label}>
            <span className="ac-trend-point" style={{ top: curve ? y(curve.get(stop.days)) : 14 }}>
              {curve && (zone && curve.get(stop.days) < 3
                ? zoneCount(curve.get(stop.days)) : compact.format(curve.get(stop.days)))}
            </span>
            <button type="button" className="ac-trend-tick" value={stop.days} aria-label={stop.label}
              title={stop.endLabel} aria-pressed={day === stop.days} onClick={() => pick(stop.days)}>
              {stop.short}
            </button>
          </div>
        ))}
      </div>
      <CalendarPins max={max} zoomed={view.size < max} key={[selected?.barangay_id, zone?.number, metric].join('-')}
        {...{ calendar, period, stops, project, selected, zone, position, pick, playing, demo }} />
    </section>
  )
}
