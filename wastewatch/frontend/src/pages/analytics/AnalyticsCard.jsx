export function GCard({ children, style = {} }) {
  return (
    <div className="meta-card" style={{ padding: '16px 20px', marginBottom: 16, ...style }}>
      {children}
    </div>
  )
}

export function SHead({ icon, title, subtitle, right }) {
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 14, flexWrap: 'wrap', gap: 8 }}>
      <div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11, fontWeight: 700, letterSpacing: '0.04em', textTransform: 'uppercase', color: '#166534', marginBottom: 2 }}>
          {icon}
          <span>{title}</span>
        </div>
        {subtitle && <div style={{ fontSize: 12, color: '#65676b' }}>{subtitle}</div>}
      </div>
      {right}
    </div>
  )
}
