import { dateAt } from './reportProjection.js'

const clamp = (v, lo, hi) => Math.max(lo, Math.min(v, hi))

// Keep fractional scale for small trackpad movements, with whole-day ticks.
export function zoomWindow(size, anchor, max, fraction = .5) {
  size = clamp(size, 6, max)
  const span = Math.round(size)
  const start = clamp(Math.round(anchor - span * fraction), 0, max - span)
  return { size, start, end: start + span }
}

export function edgeWindow(view, direction, max) {
  const step = Math.max(1, Math.round(view.size / 80))
  return zoomWindow(view.size, view.start + step * direction, max, 0)
}

// The first and last tick centers are inset by half a column. Use the
// remaining space for acceleration so even a phone can reach full speed.
export function edgeSpeed(x, width, inset) {
  if (inset <= 0 || (x > inset && x < width - inset)) return 0
  const depth = clamp(1 - Math.min(x, width - x) / inset, 0, 1)
  return (x <= inset ? -1 : 1) * (1 + 7 * depth ** 2)
}

export function edgeProgress(progress, speed, elapsed) {
  // Don't catch up in a burst after a dropped frame or a background tab.
  return progress + Math.abs(speed) * clamp(elapsed, 0, 100) / 1000
}

export function wheelSize(size, event) {
  const pixels = event.deltaY * [1, 16, 400][event.deltaMode]
  return size * Math.exp(clamp(pixels * .003, -.6, .6))
}

export function windowStops(stops, view) {
  return Array.from({ length: 7 }, (_, i) => {
    const days = view.start + Math.round(i * (view.end - view.start) / 6)
    const label = dateAt(stops[0], days)
    return { days, label, endLabel: label, short: label.split(',')[0] }
  })
}

// Remember the initial midpoint in date space. Releasing either finger
// must never turn the remaining contact into a tap or scrub.
export function timelinePointers(state, { size, locate, zoom, pick, pause, edge }) {
  const points = state.points
  function geometry() {
    const [a, b] = points.values()
    return { mid: (a.x + b.x) / 2, distance: Math.max(12, Math.hypot(a.x-b.x, a.y-b.y)) }
  }
  function release(e) {
    if (!points.delete(e.pointerId)) return
    edge(0)
    state.pinch = null
    state.single = null
  }
  return {
    onPointerDown(e) {
      if (e.button !== 0 || points.size >= 2) return
      const p = { x: e.clientX, y: e.clientY }
      points.set(e.pointerId, p)
      e.currentTarget.setPointerCapture(e.pointerId)
      edge(0)
      pause()
      if (points.size === 1) state.single = { ...p, tick: e.target.closest('button') }
      else {
        const { mid, distance } = geometry()
        state.single = null
        state.pinch = { ...locate(mid), size, distance }
      }
    },
    onPointerMove(e) {
      if (!points.has(e.pointerId)) return
      points.set(e.pointerId, { x: e.clientX, y: e.clientY })
      const p = state.pinch
      if (p) {
        const distance = geometry().distance
        zoom(p.size * p.distance / distance, p.day, p.fraction)
        return
      }
      const s = state.single
      if (!s || (!s.dragging && Math.abs(e.clientX - s.x) < 3)) return
      s.dragging = true
      const { day, speed } = locate(e.clientX)
      pick(day)
      edge(speed)
    },
    onPointerUp(e) {
      const s = state.single
      if (points.has(e.pointerId) && s) {
        pick(!s.dragging && s.tick ? Number(s.tick.value) : locate(e.clientX, !s.dragging).day)
      }
      release(e)
    },
    onPointerCancel: release,
    onLostPointerCapture(e) {
      if (e.target === e.currentTarget) release(e)
    },
  }
}
