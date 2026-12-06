import { TrendingUp } from 'lucide-react'
import { fmtDay } from './perfMapper'
import { GCard, SHead } from './AnalyticsCard'

// ─── Forecast Line Chart ──────────────────────────────────────────────────────
export default function ForecastLine({ forecast, isBarangay, demo = false }) {
  const isRidge = forecast?.model_type === 'ridge'
  const isFallback = forecast?.is_fallback

  const modelBadge = forecast?.model_type ? (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
      <span style={{
        fontSize: 10,
        fontWeight: 700,
        textTransform: 'uppercase',
        letterSpacing: '0.04em',
        padding: '2px 8px',
        borderRadius: 999,
        background: isRidge ? '#fffbeb' : '#f0fdf4',
        color: isRidge ? '#b45309' : '#166534',
        border: `1px solid ${isRidge ? '#fde68a' : '#bbf7d0'}`
      }}>
        {isRidge ? 'Ridge ML (Experimental)' : isFallback ? 'Baseline Fallback' : 'Seasonal Baseline (Primary)'}
      </span>
      {forecast.model_version && (
        <span style={{ fontSize: 10, color: '#9ca3af', fontFamily: 'monospace' }}>
          v{forecast.model_version.replace('ridge_v', '')}
        </span>
      )}
    </div>
  ) : null

  // F-21: Robust guard against empty history or points
  const hasData = forecast?.sufficient &&
    Array.isArray(forecast?.history) && forecast.history.length > 0 &&
    Array.isArray(forecast?.points) && forecast.points.length > 0

  if (!hasData) {
    const reasonText = forecast?.reason === 'service_unavailable'
      ? 'The weight forecast is temporarily unavailable.'
      : forecast?.reason === 'not_enough_data'
      ? `Requires at least ${forecast.required_span || 14} calendar days and ${forecast.required_active || 7} active delivery days (${forecast?.days_available || 0} days / ${forecast?.active_days || 0} active recorded).`
      : (forecast?.fallback_reason || 'Not enough historical waste data to generate a forecast.')

    return (
      <GCard>
        <SHead
          icon={<TrendingUp size={16} />}
          title="7-Day Weight Forecast"
          subtitle="Predictive weight models"
          right={modelBadge}
        />
        <div style={{ height: 160, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', background: '#f9fafb', borderRadius: 6, border: '1px dashed #e4e6eb', color: '#65676b' }}>
          <TrendingUp size={28} style={{ marginBottom: 8, opacity: 0.4 }} />
          <span style={{ fontSize: 13, fontWeight: 600, color: '#050505' }}>Forecast Unavailable</span>
          <span style={{ fontSize: 11, maxWidth: 280, textAlign: 'center', marginTop: 4, color: '#65676b', lineHeight: 1.4 }}>
            {reasonText}
          </span>
        </div>
      </GCard>
    )
  }

  // Sanitize numeric data to prevent NaN propagation (F-21 fix)
  const cleanHistory = forecast.history.map(d => ({
    date: d?.date || '',
    kg: (typeof d?.kg === 'number' && !isNaN(d.kg)) ? Math.max(0, d.kg) : 0
  }))

  const cleanPoints = forecast.points.map(p => {
    const exp = (typeof p?.expected_kg === 'number' && !isNaN(p.expected_kg)) ? Math.max(0, p.expected_kg) : 0
    const low = (typeof p?.low_kg === 'number' && !isNaN(p.low_kg)) ? Math.max(0, p.low_kg) : Math.max(0, exp * 0.8)
    const high = (typeof p?.high_kg === 'number' && !isNaN(p.high_kg)) ? Math.max(low, p.high_kg) : (exp * 1.2)
    return {
      date: p?.date || '',
      expected_kg: exp,
      low_kg: low,
      high_kg: high
    }
  })

  const allPts = [...cleanHistory.map(d => d.kg), ...cleanPoints.map(p => p.expected_kg)]
  const max = Math.max(...allPts, ...cleanPoints.map(p => p.high_kg), 1)
  const min = Math.min(...allPts, ...cleanPoints.map(p => p.low_kg), 0)
  const rng = max - min || 1

  const W = 350, H = 140, P = 14
  const totalCount = cleanHistory.length + cleanPoints.length

  const getX = i => P + (i / Math.max(totalCount - 1, 1)) * (W - P * 2)
  const getY = v => P + ((max - v) / rng) * (H - P * 2)

  const histPts = cleanHistory.map((d, i) => [getX(i), getY(d.kg)])
  const forcPts = cleanPoints.map((d, i) => [getX(cleanHistory.length + i), getY(d.expected_kg)])

  const lastHistPt = histPts[histPts.length - 1]
  const histPoly = histPts.map(p => p.join(',')).join(' ')
  const forcPoly = [lastHistPt, ...forcPts].map(p => p.join(',')).join(' ')

  const bandPts = [
    lastHistPt,
    ...cleanPoints.map((p, i) => [getX(cleanHistory.length + i), getY(p.high_kg)]),
    ...[...cleanPoints].reverse().map((p, i) => [getX(cleanHistory.length + cleanPoints.length - 1 - i), getY(p.low_kg)]),
    lastHistPt
  ]
  const bandPoly = bandPts.map(p => p.join(',')).join(' ')

  // F-21: Transparent disclosure without unverified coverage claims (Directive Phase 7)
  const subtitle = demo
    ? "Sample weight history and illustrative 7-day outlook (kg)"
    : isRidge
    ? "Expected tonnage · Conformal prediction interval (Candidate shadow model)"
    : "Expected tonnage · Seasonal residual variation band (Production-primary baseline)"

  // Position 'Today' correctly at the boundary of history and forecast
  const todayLeftPercent = totalCount > 1
    ? ((cleanHistory.length - 1) / (totalCount - 1)) * 100
    : 66.7

  return (
    <GCard>
      <SHead
        icon={<TrendingUp size={16} />}
        title="7-Day Weight Forecast"
        subtitle={subtitle}
        right={modelBadge}
      />
      <div style={{ position: 'relative' }}>
        <svg role="img" aria-label={demo ? "Demo weight history and seven-day outlook" : "Weight history and seven-day outlook"} viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', height: 'auto', overflow: 'visible' }}>
          {[0, 0.5, 1].map((t, i) => {
            const y = P + t * (H - P * 2)
            const v = Math.round(max - t * rng)
            return (
              <g key={i}>
                <line x1={P} y1={y} x2={W - P} y2={y} stroke="#e4e6eb" strokeWidth="1" strokeDasharray="3,3" />
                <text x={P - 4} y={y + 3} fontSize="8" fill="#65676b" textAnchor="end">{v > 999 ? `${(v / 1000).toFixed(1)}k` : v}</text>
              </g>
            )
          })}

          {/* Prediction Interval Band */}
          <polygon points={bandPoly} fill="#d97706" opacity="0.12" />

          {/* History Line */}
          <polyline points={histPoly} fill="none" stroke="#65676b" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />

          {/* Forecast Line */}
          <polyline points={forcPoly} fill="none" stroke="#d97706" strokeWidth="2" strokeDasharray="5,4" strokeLinecap="round" strokeLinejoin="round" />

          {/* Forecast Dots */}
          {forcPts.map((p, i) => (
            <circle key={i} cx={p[0]} cy={p[1]} r="3" fill="#d97706" stroke="#ffffff" strokeWidth="1.5" />
          ))}
          {lastHistPt && (
            <circle cx={lastHistPt[0]} cy={lastHistPt[1]} r="3" fill="#65676b" stroke="#ffffff" strokeWidth="1.5" />
          )}
        </svg>
      </div>

      <div style={{ position: 'relative', marginTop: 8, height: 18, fontSize: 11, color: '#65676b', fontWeight: 600 }}>
        <span style={{ position: 'absolute', left: 0 }}>{fmtDay(cleanHistory[0]?.date)}</span>
        <span style={{ position: 'absolute', left: `${todayLeftPercent}%`, transform: 'translateX(-50%)', color: '#050505' }}>Today</span>
        <span style={{ position: 'absolute', right: 0, color: '#d97706' }}>{fmtDay(cleanPoints[cleanPoints.length - 1]?.date)}</span>
      </div>

      {isBarangay && (
        <div style={{ marginTop: 6, fontSize: 10, color: '#9ca3af', fontStyle: 'italic' }}>
          * Barangay values represent estimated proportional allocations from multi-stop truck routes.
        </div>
      )}
    </GCard>
  )
}
