import AnalyticsKpiCards from './AnalyticsKpiCards'
import PaginatedRankings from './PaginatedRankings'
import { lazy, Suspense, useState, useMemo } from 'react'
import { useNavigate } from 'react-router-dom'
import BarangayRankingCard from './BarangayRankingCard'
import { toGlobal } from './globalMapper'
import { GCard, SHead } from './AnalyticsCard'
import {
  Trash2,
  CheckCircle2,
  Truck,
  Flame,
  AlertTriangle,
  Building2,
  BarChart2,
  LineChart as LineChartIcon,
  ClipboardCheck,
  Clock,
  XCircle,
  MapPin,
  BarChart3,
  Flag,
  Hourglass,
  Users,
  Trophy,
  Map,
  ArrowRight,
  Search
} from 'lucide-react'
import { fmtDay } from './perfMapper'
import { StatCardSkeleton, ChartSkeleton, SidebarWidgetSkeleton, TableSkeleton } from '../../components/ui/Skeleton'

// ─── Reusable primitives ──────────────────────────────────────────────────────

// ─── Mini bar chart ───────────────────────────────────────────────────────────
function MiniBar({ data, valueKey = 'value', color = '#16a34a', height = 80 }) {
  const max = Math.max(...data.map(d => d[valueKey] || 0), 1)
  return (
    <div className="ac-hide-scrollbar" style={{ overflowX: 'auto', paddingBottom: 4 }}>
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: 8, height, minWidth: 'min-content' }}>
        {data.map((d, i) => {
          const val = d[valueKey] || 0
          const h = Math.max(Math.round((val / max) * (height - 18)), 4)
          const hot = val > max * 0.8
          return (
            <div key={i} style={{ flex: '1 0 35px', display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 3 }}>
              <div style={{ fontSize: 9, color: '#65676b', fontWeight: 600 }}>
                {val > 999 ? `${(val / 1000).toFixed(1)}k` : val}
              </div>
              <div style={{
                width: '100%', height: h, maxWidth: 32,
                background: hot ? '#dc2626' : color,
                borderRadius: '3px 3px 0 0',
                transition: 'height .3s ease',
              }} />
              <div style={{ fontSize: 10, color: '#65676b', fontWeight: 600, whiteSpace: 'nowrap' }}>{d.label}</div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

// ─── Mini line chart ──────────────────────────────────────────────────────────
function MiniLine({ data, valueKey = 'value', color = '#16a34a' }) {
  if (!data || data.length < 2) return <div style={{ height: 72, background: '#f0f2f5', borderRadius: 6 }} />
  const W = 300, H = 72, P = 10
  const vals = data.map(d => d[valueKey] || 0)
  const max = Math.max(...vals, 1)
  const min = Math.min(...vals)
  const rng = max - min || 1
  const pts = vals.map((v, i) => [
    P + (i / (vals.length - 1)) * (W - P * 2),
    P + ((max - v) / rng) * (H - P * 2),
  ])
  const poly = pts.map(p => p.join(',')).join(' ')
  const area = [`M${pts[0][0]},${H}`, ...pts.map(p => `L${p[0]},${p[1]}`), `L${pts[pts.length - 1][0]},${H}`, 'Z'].join(' ')
  return (
    <svg viewBox={`0 0 ${W} ${H}`} style={{ width: '100%', height: 'auto', overflow: 'visible' }}>
      <defs>
        <linearGradient id={`lg-${valueKey}`} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor={color} stopOpacity=".18" />
          <stop offset="100%" stopColor={color} stopOpacity=".02" />
        </linearGradient>
      </defs>
      <path d={area} fill={`url(#lg-${valueKey})`} />
      <polyline points={poly} fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      {pts.map((p, i) => (
        <circle key={i} cx={p[0]} cy={p[1]} r="3" fill={color} stroke="#ffffff" strokeWidth="1.5" />
      ))}
    </svg>
  )
}

// ─── Overview KPIs ────────────────────────────────────────────────────────────
function OverviewKPIs({ kpi }) {
  const CARDS = [
    { label: 'Total Waste Collected', value: `${kpi.collected_kg?.toLocaleString() ?? '—'} kg`, delta: kpi.collected_kg_delta, sub: 'All recorded weight', icon: Trash2, iconColor: '#166534', iconBg: '#e7f3ed' },
    { label: 'Collection Rate', value: kpi.collection_rate == null ? '—' : `${kpi.collection_rate}%`, delta: kpi.collection_rate_delta, icon: CheckCircle2, iconColor: '#15803d', iconBg: '#f0fdf4' },
    { label: 'Active Trucks', value: kpi.active_trucks ?? '—', delta: null, icon: Truck, iconColor: '#2563eb', iconBg: '#eff6ff' },
    { label: 'Open Hotspots', value: kpi.open_hotspots ?? '—', delta: kpi.hotspots_delta, icon: Flame, iconColor: '#dc2626', iconBg: '#fef2f2' },
    { label: 'Barangays Served', value: kpi.barangays_served, hide: kpi.barangays_served == null, icon: Building2, iconColor: '#166534', iconBg: '#e7f3ed', delta: null },
  ]

  return <AnalyticsKpiCards cards={CARDS.filter(card => !card.hide)} label="Overview key metrics" />
}

// ─── Waste Collection Chart ───────────────────────────────────────────────────
function WasteCollectionChart({ data }) {
  const [chartType, setChartType] = useState('bar')

  return (
    <GCard>
      <SHead
        icon={<Trash2 size={16} />}
        title="Daily Waste Collected"
        subtitle="Daily totals tracked from municipal dumpsite weighing"
      />

      <div style={{ display: 'flex', gap: 4, background: '#f0f2f5', borderRadius: 6, padding: 3, width: 'fit-content', marginBottom: 14 }}>
        {[
          { key: 'bar', icon: BarChart2, label: 'Bar' },
          { key: 'line', icon: LineChartIcon, label: 'Trend' },
        ].map((t, idx) => {
          const Icon = t.icon;
          const active = chartType === t.key
          return (
            <button
              key={t.key || idx}
              onClick={() => setChartType(t.key)}
              className={`meta-tab-btn ${active ? 'active' : ''}`}
              style={{ height: 28, padding: '0 10px', fontSize: 12 }}
            >
              <Icon size={13} />
              {t.label}
            </button>
          )
        })}
      </div>

      {chartType === 'bar' && <MiniBar data={data} valueKey="value" color="#16a34a" height={100} />}
      {chartType === 'line' && <MiniLine data={data} valueKey="value" color="#16a34a" />}
    </GCard>
  )
}

// ─── Collection Efficiency ────────────────────────────────────────────────────
function CollectionEfficiency({ kpi }) {
  const scheduled = kpi.total_routes ?? 0
  const completed = kpi.completed_routes ?? 0
  const missed = kpi.missed_stops ?? 0
  const pending = kpi.pending_stops ?? Math.max(0, scheduled - (completed + missed))
  const efficiency = kpi.completion_rate

  return (
    <GCard>
      <SHead icon={<ClipboardCheck size={16} />} title="Collection Efficiency" subtitle="Completed vs. scheduled stops" />

      {/* Efficiency indicator */}
      <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginBottom: 12 }}>
        <div style={{ position: 'relative', flexShrink: 0 }}>
          <svg width="76" height="76" viewBox="0 0 80 80" style={{ transform: 'rotate(-90deg)' }}>
            <circle cx="40" cy="40" r="30" fill="none" stroke="#e4e6eb" strokeWidth="8" />
            <circle cx="40" cy="40" r="30" fill="none"
              stroke={efficiency == null ? '#ccd0d5' : efficiency >= 90 ? '#15803d' : efficiency >= 75 ? '#d97706' : '#dc2626'}
              strokeWidth="8"
              strokeDasharray={`${((efficiency ?? 0) / 100) * 188.5} 188.5`}
              strokeLinecap="round"
            />
          </svg>
          <div style={{
            position: 'absolute', inset: 0, display: 'flex', alignItems: 'center',
            justifyContent: 'center', flexDirection: 'column',
          }}>
            <span style={{ fontWeight: 700, fontSize: 15, color: '#050505', lineHeight: 1 }}>{efficiency != null ? `${efficiency}%` : '—'}</span>
          </div>
        </div>

        <div style={{ flex: 1 }}>
          {[
            { label: 'Scheduled', value: scheduled, color: '#65676b', icon: Clock },
            { label: 'Completed', value: completed, color: '#15803d', icon: CheckCircle2 },
            { label: 'Missed', value: missed, color: missed > 0 ? '#dc2626' : '#65676b', icon: XCircle },
            { label: 'Pending', value: pending, color: pending > 0 ? '#d97706' : '#65676b', icon: Hourglass },
          ].map((r, idx) => {
            const Icon = r.icon;
            return (
              <div key={r.label || idx} style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 5 }}>
                <Icon size={13} color={r.color} style={{ flexShrink: 0 }} />
                <div style={{ flex: 1, height: 4, borderRadius: 4, background: '#f0f2f5', overflow: 'hidden' }}>
                  <div style={{ width: `${scheduled > 0 ? (r.value / scheduled) * 100 : 0}%`, height: '100%', background: r.color, borderRadius: 4 }} />
                </div>
                <span style={{ fontSize: 11, fontWeight: 700, color: r.color, width: 22, textAlign: 'right' }}>{r.value}</span>
                <span style={{ fontSize: 10, color: '#65676b', width: 62, textTransform: 'uppercase', letterSpacing: '0.04em' }}>{r.label}</span>
              </div>
            )
          })}
        </div>
      </div>
    </GCard>
  )
}

// ─── Truck Performance ────────────────────────────────────────────────────────
function TruckPerformanceSection({ trucks }) {
  const decided = t => (t.completed || 0) + (t.missed || 0)
  const rateOf = t => decided(t) > 0 ? Math.round((t.completed / decided(t)) * 100) : null
  const sorted = [...trucks].sort((a, b) => (rateOf(b) ?? -1) - (rateOf(a) ?? -1))

  return (
    <GCard>
      <SHead
        icon={<Truck size={16} />}
        title="Truck & Driver Performance"
        subtitle="Routes completed · Efficiency rankings"
      />

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {sorted.length === 0 ? (
          <div style={{ padding: '20px 10px', textAlign: 'center', color: '#65676b', fontSize: 12, background: '#f9fafb', borderRadius: 6 }}>
            No truck logs recorded for this period.
          </div>
        ) : (
          sorted.map((truck, i) => {
            const rate = rateOf(truck)
            const isTop = i === 0 && rate != null
            return (
              <div key={truck.truck_id} style={{
                background: '#ffffff',
                border: `1px solid ${isTop ? '#bbf7d0' : '#e4e6eb'}`,
                borderRadius: 6,
                padding: '11px 14px',
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                boxShadow: '0 1px 2px rgba(0,0,0,0.02)'
              }}>
                {/* Rank */}
                <div style={{
                  width: 28, height: 28, borderRadius: 6, flexShrink: 0,
                  background: isTop ? '#e7f3ed' : '#f0f2f5',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                }}>
                  {isTop
                    ? <Trophy size={15} color="#d97706" />
                    : <span style={{ fontSize: 11, fontWeight: 700, color: '#65676b' }}>#{i + 1}</span>
                  }
                </div>

                {/* Info */}
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 2, flexWrap: 'wrap' }}>
                    <span style={{ fontWeight: 700, fontSize: 13, color: '#050505' }}>{truck.truck_id}</span>
                    <span style={{ fontSize: 11, color: '#65676b' }}>{truck.driver_name}</span>
                  </div>
                  <div style={{ display: 'flex', gap: 12, fontSize: 11, color: '#65676b', flexWrap: 'wrap' }}>
                    <span><strong style={{ color: '#15803d' }}>{truck.completed}</strong>/{decided(truck)} decided</span>
                    {truck.missed > 0 && <span style={{ color: '#dc2626' }}>{truck.missed} missed</span>}
                    <span>{truck.total_weight} delivered</span>
                  </div>
                </div>

                {/* Rate */}
                <div style={{ textAlign: 'right', flexShrink: 0 }}>
                  <div style={{ fontWeight: 700, fontSize: 14, color: rate == null ? '#65676b' : rate >= 90 ? '#15803d' : rate >= 75 ? '#d97706' : '#dc2626' }}>
                    {rate ?? '—'}{rate != null && '%'}
                  </div>
                  <div style={{ fontSize: 9, color: '#65676b', fontWeight: 600, letterSpacing: '0.04em' }}>EFFICIENCY</div>
                </div>
              </div>
            )
          })
        )}
      </div>
    </GCard>
  )
}

// ─── Unified Hotspot & Issue Trends ──────────────────────────────────────────
function UnifiedHotspotMonitoring({ trends, hotspots, stats }) {
  const navigate = useNavigate()
  const SEV = {
    critical: { color: '#dc2626', bg: '#fef2f2', border: '#fecaca' },
    high: { color: '#d97706', bg: '#fffbeb', border: '#fde68a' },
    medium: { color: '#2563eb', bg: '#eff6ff', border: '#bfdbfe' },
    low: { color: '#65676b', bg: '#f0f2f5', border: '#e4e6eb' },
  }

  return (
    <GCard>
      <SHead
        icon={<Flame size={16} />}
        title="Hotspot & Daily Issue Trends"
        subtitle="Recurring waste cluster reports filed per day across Lucena"
        right={
          <button
            onClick={() => navigate('/admin/hotspots')}
            className="meta-btn-secondary"
            style={{ height: 30, padding: '0 10px', fontSize: 11 }}
          >
            <span>VIEW ALL REPORTS</span>
            <ArrowRight size={13} />
          </button>
        }
      />

      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        {/* Trend Bar Chart */}
        <div>
          <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: '0.04em', color: '#65676b', marginBottom: 8, textTransform: 'uppercase' }}>
            Daily Reports Filed
          </div>
          <MiniBar data={trends} valueKey="value" color="#d97706" height={70} />
        </div>

        {/* Hotspots List */}
        <div>
          <div style={{ fontSize: 11, fontWeight: 700, letterSpacing: '0.04em', color: '#65676b', marginBottom: 8, textTransform: 'uppercase' }}>
            Active Hotspots
          </div>

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {hotspots.length === 0 ? (
              <div style={{ padding: '20px 10px', textAlign: 'center', color: '#65676b', fontSize: 12, background: '#f9fafb', borderRadius: 6 }}>
                No active hotspots reported.
              </div>
            ) : (
              hotspots.slice(0, 5).map((h, i) => {
                const sv = SEV[h.severity.toLowerCase()] || SEV.medium
                const resRate = Math.round((h.resolved / Math.max(h.reports, 1)) * 100)
                return (
                  <div key={h.id} style={{
                    background: '#ffffff',
                    border: `1px solid ${sv.border}`,
                    borderRadius: 6,
                    padding: '10px 14px',
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: 10,
                    boxShadow: '0 1px 2px rgba(0,0,0,0.02)'
                  }}>
                    <div style={{
                      width: 24, height: 24, borderRadius: 4, flexShrink: 0,
                      background: sv.bg, display: 'flex', alignItems: 'center',
                      justifyContent: 'center', fontSize: 10, fontWeight: 700, color: sv.color,
                    }}>#{i + 1}</div>

                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', marginBottom: 2 }}>
                        <span style={{ fontWeight: 600, fontSize: 13, color: '#050505' }}>{h.location}</span>
                        <span style={{
                          fontSize: 9, fontWeight: 700, padding: '1px 6px', borderRadius: 4,
                          background: sv.bg, color: sv.color, letterSpacing: '0.04em'
                        }}>
                          {h.severity.toUpperCase()}
                        </span>
                      </div>
                      <div style={{ fontSize: 11, color: '#65676b', marginBottom: 4 }}>
                        {h.type} · {h.reports} reports · {h.reports_in_range} in range
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                        <div style={{ flex: 1, height: 4, borderRadius: 4, background: '#f0f2f5', overflow: 'hidden' }}>
                          <div style={{ width: `${resRate}%`, height: '100%', background: '#16a34a', borderRadius: 4 }} />
                        </div>
                        <span style={{ fontSize: 10, fontWeight: 600, color: '#16a34a', flexShrink: 0 }}>{resRate}% resolved</span>
                      </div>
                    </div>

                    <button
                      onClick={() => navigate('/admin/hotspots')}
                      className="meta-btn-secondary"
                      style={{ height: 26, padding: '0 8px', fontSize: 10 }}
                    >
                      <Map size={12} /> MAP
                    </button>
                  </div>
                )
              })
            )}
          </div>
        </div>
      </div>
    </GCard>
  )
}

// ─── Rankings ─────────────────────────────────────────────────────────────────
function RankingsSection({ rankings, problematic, userBarangay }) {
  const [showProb, setShowProb] = useState(false)
  const [searchTerm, setSearchTerm] = useState('')

  const activeList = showProb ? problematic : rankings
  const filteredList = activeList.filter(b => b.name.toLowerCase().includes(searchTerm.toLowerCase()))

  return (
    <GCard>
      <SHead icon={<BarChart3 size={16} />} title="Barangay Cleanliness Rankings" subtitle="Ranked by compliance ratio · Updated daily" />

      <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 10, marginBottom: 12 }}>
        <div style={{ display: 'flex', gap: 4, background: '#f0f2f5', borderRadius: 6, padding: 3 }}>
          {[
            { key: false, label: 'Top Cleanest', icon: Trophy },
            { key: true, label: 'Problematic', icon: AlertTriangle },
          ].map(t => {
            const Icon = t.icon;
            const active = showProb === t.key
            return (
              <button
                key={String(t.key)}
                onClick={() => setShowProb(t.key)}
                aria-pressed={active}
                className={`meta-tab-btn ${active ? 'active' : ''}`}
                style={{ height: 28, padding: '0 10px', fontSize: 12 }}
              >
                <Icon size={12} />
                {t.label}
              </button>
            )
          })}
        </div>

        {/* Search Bar */}
        <div style={{ position: 'relative', width: 170 }}>
          <Search size={13} style={{ position: 'absolute', left: 8, top: '50%', transform: 'translateY(-50%)', color: '#65676b' }} />
          <input
            type="text"
            placeholder="Search barangay..."
            value={searchTerm}
            onChange={e => setSearchTerm(e.target.value)}
            aria-label="Search barangay rankings"
            className="meta-input"
            style={{ width: '100%', height: 30, paddingLeft: 26, fontSize: 11 }}
          />
        </div>
      </div>

      {filteredList.length === 0 ? (
        <div style={{ padding: '20px', textAlign: 'center', fontSize: 12, color: '#65676b', background: '#f9fafb', borderRadius: 6 }}>
          No barangays found.
        </div>
      ) : (
        <PaginatedRankings
          key={JSON.stringify([showProb, searchTerm])}
          items={filteredList}
          renderRow={b => (
            <BarangayRankingCard
              key={b.name}
              brgy={b}
              rank={showProb ? '!' : rankings.findIndex(r => r.name === b.name) + 1}
              isUser={userBarangay && b.name.toLowerCase() === userBarangay.toLowerCase()}
            />
          )}
        />
      )}
    </GCard>
  )
}

// ─── Main export ──────────────────────────────────────────────────────────────
const HotspotMap = lazy(() => import('./HotspotMap'))

export default function GlobalInsights({ userBarangay, onOpenForecasts, analytics: { raw, loading, error } }) {
  const [category, setCategory] = useState('collection')
  const data = useMemo(() => toGlobal(raw), [raw])

  const mapData = useMemo(
    () => data
      ? Object.fromEntries(data.rankings.map(b => [b.name, { score: b.score, hotspots: b.hotspots }]))
      : {},
    [data]
  )

  if (loading && !raw) return (
    <div>
      <StatCardSkeleton count={5} minCardWidth={150} style={{ marginBottom: 20 }} />
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 280px), 1fr))', gap: 16 }}>
        <ChartSkeleton height={220} variant="bar" />
        <SidebarWidgetSkeleton rows={5} showHeader />
      </div>
      <TableSkeleton rows={4} cols={5} style={{ marginTop: 20 }} />
    </div>
  )

  if (!data) return (
    <div style={{
      background: '#fef2f2', border: '1px solid #fecaca',
      borderRadius: 6, padding: '14px 16px', margin: '12px 0',
      fontSize: 13, color: '#dc2626', fontWeight: 600,
    }}>
      {error || 'Failed to load analytics data.'}
    </div>
  )

  return (
    <div className="ww-fade-in" style={{ position: 'relative' }}>
      <style>{`
        .meta-tab-btn {
          padding: 5px 12px;
          border-radius: 6px;
          border: 1px solid transparent;
          font-size: 13px;
          font-weight: 600;
          cursor: pointer;
          transition: all 0.15s ease;
          display: inline-flex;
          align-items: center;
          gap: 6px;
          background: transparent;
          color: #65676b;
        }
        .meta-tab-btn.active {
          background: #ffffff;
          color: #050505;
          border-color: #ccd0d5;
          box-shadow: 0 1px 2px rgba(0,0,0,0.05);
        }
        .meta-tab-btn:hover:not(.active) {
          background: rgba(0,0,0,0.03);
          color: #050505;
        }
        .meta-input {
          height: 36px;
          border: 1px solid #ccd0d5;
          border-radius: 6px;
          font-size: 13px;
          background: #ffffff;
          color: #050505;
          outline: none;
          padding: 0 10px;
          font-family: inherit;
        }
        .meta-input:focus {
          border-color: #16a34a;
          box-shadow: 0 0 0 2px rgba(22, 163, 74, 0.15);
        }
        .meta-btn-secondary {
          height: 36px;
          background: #ffffff;
          border: 1px solid #ccd0d5;
          border-radius: 6px;
          font-size: 13px;
          font-weight: 600;
          color: #050505;
          padding: 0 12px;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          gap: 6px;
          transition: background 0.15s ease;
        }
        .meta-btn-secondary:hover:not(:disabled) {
          background: #f0f2f5;
        }
        .meta-btn-primary {
          height: 36px;
          background: #16a34a;
          border: 1px solid #16a34a;
          border-radius: 6px;
          font-size: 13px;
          font-weight: 600;
          color: #ffffff;
          padding: 0 16px;
          cursor: pointer;
          display: inline-flex;
          align-items: center;
          gap: 7px;
          transition: background 0.15s ease;
        }
        .meta-btn-primary:hover:not(:disabled) {
          background: #15803d;
        }
      `}</style>

      <OverviewKPIs kpi={data.kpi} />
      <nav className="ac-nav ac-nav--categories" aria-label="Overview categories">
        {[
          ['collection', 'Collection'],
          ['reports', 'Reports & hotspots'],
          ['fleet', 'Fleet'],
          ...(data.peersIncluded ? [['barangays', 'Barangays']] : []),
        ].map(([key, label]) => (
          <button key={key} type="button" aria-pressed={category === key} onClick={() => setCategory(key)}>
            {label}
          </button>
        ))}
      </nav>

      {(category === 'collection' || (category === 'barangays' && !data.peersIncluded)) && (
        <section className="ac-report-section" aria-label="Collection">
          <WasteCollectionChart data={data.wasteDaily} />
          <div className="ac-report-grid">
            <GCard>
              <SHead icon={<LineChartIcon size={16} />} title="Weight forecast" subtitle="View the 7-day outlook in Forecasts." />
              <button type="button" className="meta-btn-secondary" onClick={onOpenForecasts}>
                Open Forecasts <ArrowRight size={14} aria-hidden="true" />
              </button>
            </GCard>
            <CollectionEfficiency kpi={data.kpi} />
          </div>
        </section>
      )}
      {category === 'reports' && <UnifiedHotspotMonitoring trends={data.issueTrends} hotspots={data.hotspots} />}
      {category === 'fleet' && <TruckPerformanceSection trucks={data.trucks} />}
      {category === 'barangays' && data.peersIncluded && (
        <section className="ac-report-grid" aria-label="Barangays">
          <RankingsSection rankings={data.rankings} problematic={data.problematic} userBarangay={userBarangay} />
          <GCard>
            <SHead icon={<Map size={16} />} title="Barangay Cleanliness Map" subtitle="Color-coded by completion rate" />
            <Suspense fallback={<ChartSkeleton height={320} />}>
              <HotspotMap userBarangay={userBarangay} mapData={mapData} />
            </Suspense>
          </GCard>
        </section>
      )}
    </div>
  )
}
