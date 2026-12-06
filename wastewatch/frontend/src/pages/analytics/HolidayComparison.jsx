import { holidayImpact } from './reportProjection'
import { useState } from 'react'
import { ZoomIn, ZoomOut } from 'lucide-react'

const reasons = {
  months: 'fewer than 9 active months',
  holidays: 'fewer than 10 matched holidays',
  sparse: 'too few approvals to check the pattern',
  direction: 'no consistent rise or fall in recent comparisons',
  error: 'recent prediction error did not fall by more than 10%',
}

function YearChart({ title, info, combined }) {
  const years = info?.years
  if (!years?.length) return <div>{info?.matched
    ? 'Yearly counts are restricted for your role.' : 'No matched years to plot.'}</div>
  const max = Math.max(1, ...years.flatMap(pair => pair.slice(1)))
  function bar(value) {
    return <div className="ac-year-value">
      <i aria-hidden="true"><i style={{ width: 100 * value / max + '%' }} /></i>
      {value.toLocaleString()}
    </div>
  }
  return <figure className="ac-year-chart">
    <table aria-label={title + ' approvals by year'}>
      {combined && <caption>{title}</caption>}
      <thead><tr><th scope="col">Year</th><th scope="col">Holiday</th><th scope="col">Ordinary avg.</th></tr></thead>
      <tbody>{years.map(([year, holiday, ordinary]) => <tr key={year}>
        <th scope="row">{year}</th>
        {holiday == null ? <td colSpan={2}>Hidden for privacy</td>
          : <><td>{bar(holiday)}</td><td>{bar(ordinary)}</td></>}
      </tr>)}</tbody>
    </table>
  </figure>
}

export default function HolidayComparison({ selected, period, events, demo, children }) {
  const [zoom, setZoom] = useState(false)
  const titles = [...new Set(events.filter(e => e.kind === 'holiday').map(e => e.title))]
  const impact = holidayImpact(selected, period)
  const factors = selected.factors
  const evidence = factors?.holidayEvidence
  const info = evidence?.[titles[0]]
  let why
  if (selected.status === 'suppressed') why = 'Counts are protected for privacy.'
  else if (!period.days) why = impact.reason
  else if (selected.status !== 'projected') why = selected.reason === 'Limited resolution history'
    ? 'Open later needs 5 dated resolutions. Check New approvals for the holiday estimate.'
    : 'The forecast needs 12 approvals across at least 3 completed months in the past year.'
  else if (events.some(e => e.kind === 'event')) why = 'A local event overlaps this date. The holiday is skipped to avoid double counting.'
  else if (impact.specific) why = impact.matched + ' matched years. The latest two confirmed the pattern.'
  else {
    why = titles.length > 1 ? 'Overlapping holidays count once.'
      : !evidence ? 'Historical comparisons unavailable.'
      : reasons[info?.reason] ? 'Individual check failed — ' + reasons[info.reason] + '.'
      : (info?.matched ?? 0) + ' of 4 required years matched.'
    if (!impact.reason) why += ' Used ' + impact.matched + ' matched holidays across the past year.'
    else if (reasons[factors?.sharedReason]) why += ' Shared check failed — ' + reasons[factors.sharedReason] + '.'
  }
  const chart = selected.status !== 'suppressed' && titles.some(t => evidence?.[t]?.years?.length)
  return <div data-chart-zoom={zoom}>
    <div className="ac-year-toolbar">
      <div><b>{selected.name}{demo && ' · Demo'}</b>
        {!impact.reason && <> · <b>{impact.delta > 0 ? '+' : '−'}{Math.abs(impact.delta).toFixed(2)}</b> approvals</>}
        <div>{impact.reason ? 'No adjustment' : impact.specific ? 'Holiday-specific · ' + impact.matched + ' years' : 'Shared holiday pattern'}</div>
      </div>
      {chart && <button type="button" aria-label={zoom ? 'Zoom out of holiday chart' : 'Zoom in on holiday chart'}
        onClick={() => setZoom(v => !v)}>{zoom ? <ZoomOut size={19} /> : <ZoomIn size={19} />}</button>}
    </div>
    {!impact.specific && <div>{why}</div>}
    {selected.status !== 'suppressed' && evidence && titles.map(title =>
      <YearChart key={title} title={title} info={evidence[title]} combined={titles.length > 1} />)}
    {(chart || selected.status === 'projected' && period.days > 0) && <details>
      <summary>How to read this comparison</summary>
      {impact.specific && why + ' '}
      {chart && 'Bars show matched years only. Ordinary bars average two earlier days on the same weekday, excluding holidays and events. '}
      {!impact.reason && 'The estimated change in new approvals is versus an ordinary day. Office closures can affect timing. This comparison does not establish cause.'}
      {children}
    </details>}
  </div>
}
