export default function AnalyticsKpiCards({ cards, label }) {
  return (
    <div className="ac-kpi-scroll" role="region" aria-label={label} tabIndex={0}>
      {cards.map(({ id, label, value, unit, sub, delta, icon: Icon, iconColor, iconBg, variant, bar }) => (
        <div key={id ?? label} className="ac-metric-card" data-variant={variant}>
          <div className="ac-metric-head">
            <span>{label}</span>
            <span className="ac-metric-icon" style={{ color: iconColor, background: iconBg }} aria-hidden="true">
              <Icon size={15} />
            </span>
          </div>
          <div className="ac-metric-value">{value}{unit && <span className="ac-metric-unit">{unit}</span>}</div>
          {delta && <div className="ac-metric-delta" data-direction={delta[0]}>{delta} vs yesterday</div>}
          {sub && <div className="ac-metric-sub">{sub}</div>}
          {bar != null && (
            <div className="ac-metric-track" aria-hidden="true">
              <div style={{ width: `${Math.max(0, Math.min(bar, 100))}%` }} />
            </div>
          )}
        </div>
      ))}
    </div>
  )
}
