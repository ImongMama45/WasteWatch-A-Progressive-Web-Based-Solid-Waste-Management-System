import { useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { useAuth } from '../../context/AuthContext'
import { MapPin } from 'lucide-react'
import ObservedReportsMap, { reportCount, signedChange } from './ObservedReportsMap'
import { forecastPeriod, horizons, makeProjector } from './reportProjection'
import ForecastTimeline from './OpenReportTrend'
import { GCard, SHead } from './AnalyticsCard'

const snapshotTime = new Intl.DateTimeFormat('en-PH', {
  dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Manila',
})

function InfluenceDetails({ row, period, demo }) {
  return (
    <section className="ac-influences" aria-label="Forecast influences" aria-live="polite">
      <strong>{row.name} · {period.label}{demo && ' · Local demo'}</strong>
      <p>History alone suggests {row.baseline.toFixed(1)} new approvals ({row.basis}).</p>
      <ul>
        {row.effects.map(effect => (
          <li key={effect.label}>
            <span>{effect.label}</span>
            {effect.reason ? <small>{effect.reason}</small> : <>
              <b>{signedChange(effect.change)}</b>
              <small>{effect.input} · usual {effect.usual}</small>
            </>}
          </li>
        ))}
      </ul>
      <strong>Estimate ≈ {reportCount(row)} new approvals</strong>
      <p>The holiday calendar compares this period with the usual mix of holidays and ordinary days. Other changes cover the first {Math.min(28, period.days)} days. These estimates do not establish cause.</p>
    </section>
  )
}

export default function ReportsCard({ snapshot, history, demo = false }) {
  const { user } = useAuth()
  const navigate = useNavigate()
  const [params, setParams] = useSearchParams()
  const later = params.get('map') === 'open-later'
  const forecast = params.get('map') !== 'open-now'
  function setMode(mode) {
    const next = new URLSearchParams(params)
    if (mode) next.set('map', mode)
    else next.delete('map')
    setParams(next, { replace: true, preventScrollReset: true })
  }
  const [day, setDay] = useState(null)
  const [selectedId, setSelectedId] = useState(null)
  const [tableSelection, setTableSelection] = useState(null)
  const { data, error } = forecast ? history : snapshot
  const stops = useMemo(() => history.data ? [
    { label: 'Now', short: 'Now', days: 0 }, ...horizons,
  ].map(stop => forecastPeriod(history.data.as_of, stop)) : [], [history.data])
  const projectors = useMemo(() => new Map(history.data?.barangays.map(row =>
    [row.barangay_id, makeProjector(row, history.data.calendar)])), [history.data])
  const period = useMemo(() => {
    if (!forecast || !data) return null
    const days = Math.min(day ?? stops[2].days, stops.at(-1).days)
    return stops.find(stop => stop.days === days) ?? forecastPeriod(data.as_of, {
      days, label: days === 1 ? '1 day' : days + ' days',
      scenario: days > stops[3].days,
    })
  }, [forecast, data, stops, day])
  const rows = useMemo(() => {
    if (!period) return data?.barangays ?? []
    return data.barangays.map(row => projectors.get(row.barangay_id)(period, later))
  }, [period, data, later, projectors])
  const hasEstimates = rows.some(row => row.status === 'projected')
  const selected = rows.find(row => row.barangay_id === selectedId)
  const routeHint = demo || data?.provenance !== 'observed' ? 'Real data only'
    : !later ? 'Use Open later' : !selected ? 'Select a barangay'
    : !period?.days || period.days > 28 ? 'Choose days 1–28'
    : selected.status !== 'projected' ? 'Insufficient or private history' : ''
  const routeAction = period && user?.role === 'admin' && (
    <button className="ac-route-review" type="button" disabled={Boolean(routeHint)}
      onClick={() => !routeHint && navigate('/admin/routes', { state: { forecastDraft: {
        source: 'observed', barangay_id: selected.barangay_id,
        date: new Date(period.origin + period.days * 86400000).toISOString().slice(0,10),
      } } })}>
      {routeHint ? 'Route draft · ' + routeHint : 'Review route stops'}
    </button>
  )
  const asOf = data ? snapshotTime.format(new Date(data.as_of)) : null

  return (
    <GCard>
      <SHead
        icon={<MapPin size={16} aria-hidden="true" />}
        title="Lucena report map"
        right={<div className="ac-map-modes" role="group" aria-label="Report map mode">
          <button type="button" aria-pressed={forecast && !later} onClick={() => setMode(null)}>New approvals</button>
          <button type="button" aria-pressed={later} onClick={() => setMode('open-later')}>Open later</button>
          <button type="button" aria-pressed={!forecast} onClick={() => setMode('open-now')}>Open now</button>
        </div>}
      />
      {!data && !error && <p role="status">Loading report data…</p>}
      {error && <p role="status">{forecast ? 'Report history' : 'Open report snapshot'} unavailable. {error}</p>}
      {data && (
        <div className="ac-observed-content">
          <div className="ac-period-heading" aria-live="polite">
            <strong>{period ? (period.scenario ? 'Planning scenario' : 'Report forecast') + ' · ' + period.label : 'Observed open reports'}</strong>
            {period && <span>{!period.days ? (later ? 'Starting open count' : 'No forecast days elapsed') : later ? 'Estimated still open on ' + period.endLabel : 'Estimated new approvals · ' + period.dates}</span>}
          </div>
          <p className="ac-observed-asof">As of <time dateTime={data.as_of}>{asOf} PHT</time> · {demo ? 'Local demo' : data.scope === 'citywide' ? 'Citywide' : 'Assigned barangay'}</p>
          {period && rows.length > 0 && !hasEstimates && <p className="ac-map-guide" role="status">
            No estimates available. Each barangay needs 12 approvals across at least 3 completed months in the past year.{later && ' Open later also needs 5 dated resolutions in the past year.'} Privacy restrictions also apply.
          </p>}
          {rows.length === 0 && <p role="status">No barangays are available in this view.</p>}
          {rows.length > 0 && (
            <>
              <ObservedReportsMap routeAction={routeAction} rows={rows} demo={demo} period={period} later={later} tableSelection={tableSelection}
                selected={selected} onSelect={setSelectedId} asOf={asOf} timestamp={data.as_of}
                project={projectors.get(selectedId)} origin={stops[0]} maxDay={stops.at(-1)?.days}
                timeline={period && (hasEstimates || data.calendar?.length > 0) ? zone => <ForecastTimeline period={period} stops={stops} later={later}
                  zone={zone} calendar={data.calendar} project={projectors.get(selectedId)}
                  selected={selected} setDay={setDay} demo={demo} /> : null}>
                {selected?.balance && <section className="ac-influences" aria-label="Open report forecast" aria-live="polite">
                  <strong>{selected.name} · {period.endLabel}{demo && ' · Local demo'}</strong>
                  <ul>
                    <li>Open now <b>{selected.balance.open}</b></li>
                    <li>Expected approvals <b>+{selected.balance.approvals}</b></li>
                    <li>Expected resolutions <b>−{selected.balance.resolved}</b></li>
                    <li>Estimated still open <b>{reportCount(selected)}</b></li>
                  </ul>
                  <p>Estimated mean time to resolution is {selected.balance.mean} days. Resolutions include both current and newly approved reports. Select New approvals to see what influenced incoming reports.</p>
                </section>}
                {!later && period?.days > 0 && selected?.status === 'projected' && <InfluenceDetails row={selected} period={period} demo={demo} />}
              </ObservedReportsMap>
              {selected && !selected.geometry_code && <p role="status">{selected.name} has no mapped boundary.</p>}
              <details className="ac-observed-table">
                <summary>Barangay table</summary>
                <table>
                  <thead><tr><th scope="col">Barangay</th><th scope="col">{later ? 'Still open' : period ? 'Estimate (range)' : 'Open reports'}</th></tr></thead>
                  <tbody>
                    {rows.map(row => (
                      <tr key={row.barangay_id}>
                        <th scope="row">
                          <button type="button" aria-pressed={row.barangay_id === selectedId} onClick={() => {
                            setSelectedId(row.barangay_id)
                            setTableSelection({ geometry_code: row.geometry_code, barangay_id: row.barangay_id })
                          }}>
                            {row.name}
                          </button>
                        </th>
                        <td>{reportCount(row)}{!later && row.status === 'projected' && ' (' + row.low + '–' + row.high + ')'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </details>
            </>
          )}
        </div>
      )}
    </GCard>
  )
}
