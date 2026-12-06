import { useEffect, useMemo, useRef, useState } from 'react'
import { CalendarDays, MapPin, X } from 'lucide-react'
import { dateAt, eventImpact } from './reportProjection'
import HolidayComparison from './HolidayComparison'
import { heatFloor, zoneCount } from './zoneProjection'

function estimate(value) {
  const rounded = value.toFixed(2)
  return value < heatFloor && Number(rounded) >= heatFloor ? zoneCount(value) : rounded
}

function DayDetails({ selected, zone, project, period, events, demo }) {
  const day = period.days
  const scheduled = events.some(e => e.kind === 'event')
  const holiday = events.some(e => e.kind === 'holiday')
  const impact = scheduled && eventImpact(selected, period)
  const before = day > 0 && selected?.status === 'projected'
    ? project({ ...period, days: day - 1 }, Boolean(selected.balance)) : null
  const previous = zone && before && zone.sample(day - 1)
  return <>
    {events.filter(e => !holiday || events.length > 1).map((e, i) => <div key={i}><b>{e.title}</b>
      {e.start !== e.end && ' · ' + dateAt(period, e.start) + ' – ' + dateAt(period, e.end)}
    </div>)}
    {holiday && selected && <HolidayComparison {...{ selected, period, events, demo }}>
      {zone && before && <div>Zone since yesterday · {estimate(previous)} → {estimate(zone.value)}</div>}
      {before && <div>{selected.name} since yesterday · {before.value} → {selected.value}
        {selected.balance ? ' open. Rounded totals · approvals ' + before.balance.approvals + ' → ' +
          selected.balance.approvals + ', resolutions ' + before.balance.resolved + ' → ' + selected.balance.resolved
          : ' cumulative approvals'}</div>}
    </HolidayComparison>}
    {!holiday && zone && before && <div>Zone since yesterday · {estimate(previous)} → {estimate(zone.value)}
      {zone.parts && (zone.value >= heatFloor && previous < heatFloor
        ? ' · Crossed the ' + heatFloor + ' display cutoff'
        : zone.value < heatFloor && previous >= heatFloor ? ' · Fell below the display cutoff' : '')}
    </div>}
    {!holiday && zone?.parts && <div>The glow starts when the two nearby estimates add up to {heatFloor} or more.
      Closer zones give a larger percentage. This scenario is unvalidated.</div>}
    {!holiday && before && <div>{selected.name} since yesterday · {before.value} → {selected.value}
      {selected.balance
        ? ' open. Rounded totals · approvals ' + before.balance.approvals + ' → ' +
          selected.balance.approvals + ', resolutions ' + before.balance.resolved + ' → ' + selected.balance.resolved + '.'
        : ' cumulative approvals (rounded).'}
    </div>}
    {!selected && <div>Select a barangay to see local events and forecast changes.</div>}
    {scheduled && (impact.reason
      ? <div>Local event day unused · {impact.reason}.</div>
      : <div><b>{impact.delta > 0 ? '+' : ''}{impact.delta.toFixed(2)} estimated approvals</b> across {selected.name}
        {' '}compared with skipping this event day. Overlapping events count once. This does not prove cause.</div>)}
    {!holiday && !scheduled && selected && <div>No calendar event listed for this date.</div>}
  </>
}

export default function CalendarPins({ calendar, stops, max, zoomed, period, position, selected, project, pick, zone, playing, demo }) {
  const [openDay, setOpenDay] = useState(null)
  const [width, setWidth] = useState(320)
  const rail = useRef(null)
  const day = period.days
  const id = selected?.barangay_id
  const first = zone?.first
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setWidth(entry.contentRect.width))
    observer.observe(rail.current)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    if (playing || day !== openDay) setOpenDay(null)
  }, [playing, day, openDay])

  const entries = useMemo(() => {
    const items = (calendar ?? []).filter(e => e.end >= 0 && e.start <= max &&
      (!e.areas.length || e.areas.includes(id)))
    if (first != null) items.push({ kind: 'onset', title: 'Hotspot first appears', start: first, end: first })
    return items.sort((a, b) => a.start - b.start).map(e => ({
      ...e, day: Math.max(0, e.start),
    }))
  }, [calendar, max, id, first])
  const visible = useMemo(() => entries.filter(e => e.end >= stops[0].days && e.day <= stops.at(-1).days)
    .map(e => {
      const day = Math.max(e.day, stops[0].days)
      return { ...e, day, x: (position(day, stops) + .5) / stops.length }
    }), [entries, stops, position])
  // Cluster close markers on small screens, preserving the exact date ticks.
  const groups = useMemo(() => {
    const result = []
    const onset = visible.find(e => e.kind === 'onset')
    if (onset) result.push([onset])
    const ordered = zoomed ? [...visible].sort((a,b) => Number(b.kind === 'holiday') - Number(a.kind === 'holiday')) : visible
    for (const e of ordered) {
      if (e === onset) continue
      const group = result.find(([anchor]) => Math.abs(e.x - anchor.x) * width < 37)
      if (group) group.push(e)
      else result.push([e])
    }
    return result.sort(([a], [b]) => a.day - b.day)
  }, [visible, width, zoomed])
  const current = entries.filter(e => day >= e.start && day <= e.end)
  const opened = openDay === day && !playing
  function show(d) {
    pick(d)
    setOpenDay(d)
  }
  return <>
    <div className="ac-pin-rail" ref={rail} role="group" aria-label="Forecast calendar pins">
      {visible.map((e, i) => <i key={i} data-kind={e.kind} style={{ left: e.x * 100 + '%' }} />)}
      {groups.map((group, i) => {
        const onset = group.find(e => e.kind === 'onset')
        const active = group.some(e => day >= e.start && day <= e.end)
        const entry = onset ?? group[0]
        const label = entry.title + ' · ' + dateAt(period, entry.day) +
          (group.length > 1 ? ' · ' + group.length + ' markers' : '')
        return <button type="button" key={i} style={{ left: group[0].x * 100 + '%' }}
          data-kind={entry.kind} aria-current={active ? 'date' : undefined} aria-label={label}
          title={label} onClick={() => show(entry.day)}>
          {onset ? <MapPin size={13} /> : <CalendarDays size={13} />}
          {group.length > 1 && group.length}
        </button>
      })}
    </div>
    <div className="ac-time-tools">
    <button type="button" className="ac-date-help" aria-expanded={opened}
      title="Pinch or Ctrl + wheel to zoom. Hold at the first or last date to scroll. Drag farther out to go faster. Dashed lines show scenarios."
      onClick={() => opened ? setOpenDay(null) : show(day)}>
      <span>{current[0]?.title ?? 'Pinch or Ctrl + wheel · Drag to edge'}</span>
      <b>Why the change?</b>
    </button>
    </div>
    {opened && <section key={day} className="ac-date-card" aria-label="Forecast date details"
      onKeyDown={event => {
        if (event.key === 'Escape') { event.preventDefault(); setOpenDay(null) }
      }}>
      <header>
      <select aria-label="Jump to calendar marker" value="" onChange={e => show(Number(e.target.value))}>
        <option value="" disabled>{current.find(e => e.kind === 'holiday')?.title ?? 'Marked dates'} · {period.endLabel}{period.scenario && ' · Scenario'}</option>
        {entries.map((e, i) => <option key={i} value={e.day}>{dateAt(period, e.day)} · {e.title}</option>)}
      </select>
        <button type="button" aria-label="Close date details" onClick={() => setOpenDay(null)}><X size={16} /></button>
      </header>
      <DayDetails {...{ selected, zone, project, period, demo }} events={current} />
    </section>}
  </>
}
