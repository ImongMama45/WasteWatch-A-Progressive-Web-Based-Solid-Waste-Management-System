import { lazy, Suspense, useState, useEffect, useRef } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import DashboardLayout from '../../components/DashboardLayout'
import { useAuth } from '../../context/AuthContext'
import GlobalInsights from './GlobalInsights'
import { useLiveAnalytics } from './useLiveAnalytics'
import '../../styles/pages/AnalyticsCenter.css'
import api from '../../api/client'

import { ChevronDown, SlidersHorizontal, Zap, LayoutDashboard, LineChart, Download, Globe, Gauge, Shield, Flame, RefreshCw, Calendar, TrendingUp, Users, Building2, Flag, CheckCircle2, Truck } from 'lucide-react'
import { StatCardSkeleton, TableSkeleton } from '../../components/ui/Skeleton'



// ─── Tab registry ─────────────────────────────────────────────────────────────
const PerformancePanel = lazy(() => import('./PerformanceAnalytics').then(module => ({ default: module.PerformancePanel })))

const ForecastsPanel = lazy(() => import('./ForecastsPanel'))

const ALL_TABS = [
  { key: 'global', label: 'Overview', icon: Globe, roles: ['citizen', 'watcher', 'driver', 'brgy_official', 'admin'] },
  { key: 'perf', label: 'Performance', icon: Gauge, roles: ['driver', 'admin'] },
  { key: 'forecasts', label: 'Forecasts', icon: TrendingUp, roles: ['citizen', 'watcher', 'driver', 'brgy_official', 'admin'] },
  { key: 'admin', label: 'Administration', icon: Shield, roles: ['admin'] },
]

function buildTabs(role) {
  return ALL_TABS.filter(t => t.roles.includes(role))
}

// ─── Admin Controls ───────────────────────────────────────────────────────────
function AdminControls() {
  const navigate = useNavigate()
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [tick, setTick] = useState(0)

  useEffect(() => {
    const ctrl = new AbortController()
    setLoading(true); setError(null)
    api.get('/api/analytics/system-overview/', { signal: ctrl.signal })
      .then(res => { setData(res.data); setLoading(false) })
      .catch(err => {
        if (err.name === 'CanceledError' || err.code === 'ERR_CANCELED') return
        setData(null)
        setError(err.response?.data?.detail || 'Could not load system overview.')
        setLoading(false)
      })
    return () => ctrl.abort()
  }, [tick])

  const ACTIONS = [
    { label: 'Manage Hotspots', icon: Flame, color: 'var(--danger)', bg: 'rgba(231,76,60,.08)', border: 'rgba(231,76,60,.25)', onClick: () => navigate('/admin/hotspots') },
    { label: 'Schedule Collection', icon: Calendar, color: 'var(--warning)', bg: 'rgba(243,156,18,.08)', border: 'rgba(243,156,18,.25)', onClick: () => navigate('/schedule') },
  ]

  const fmt = n => (n ?? 0).toLocaleString()
  const SYS = data ? [
    { label: 'Registered Users', value: fmt(data.users), icon: Users, color: 'var(--info)' },
    { label: 'Barangays', value: fmt(data.barangays), icon: Building2, color: 'var(--accent)' },
    { label: 'Reports Filed', value: fmt(data.reports_total), icon: Flag, color: 'var(--warning)' },
    { label: 'Resolved Reports', value: fmt(data.reports_resolved), icon: CheckCircle2, color: 'var(--accent)' },
    { label: 'Trucks', value: fmt(data.trucks), icon: Truck, color: 'var(--info)' },
    { label: 'Hotspots', value: fmt(data.hotspots), icon: Flame, color: 'var(--danger)' },
  ] : []

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <div className="ac-card">
        <div className="ac-card-head" style={{ marginBottom: 14 }}>
          <div className="ac-card-left">
            <div className="ac-card-icon"><Zap size={18} /></div>
            <div className="ac-card-titles">
              <div className="ac-card-title">Quick Admin Actions</div>
              <div className="ac-card-sub">Jump to management pages</div>
            </div>
          </div>
        </div>
        <div className="ac-admin-grid">
          {ACTIONS.map(a => {
            const Icon = a.icon
            return (
              <button key={a.label} onClick={a.onClick} className="ac-admin-action"
                style={{ background: a.bg, border: `1px solid ${a.border}`, color: a.color }}>
                <Icon size={22} />
                <span style={{ fontWeight: 700, fontSize: 13 }}>{a.label}</span>
              </button>
            )
          })}
        </div>
      </div>

      <div className="ac-card">
        <div className="ac-card-head" style={{ marginBottom: 14 }}>
          <div className="ac-card-left">
            <div className="ac-card-icon ac-card-icon--blue"><LayoutDashboard size={18} /></div>
            <div className="ac-card-titles">
              <div className="ac-card-title">System Overview</div>
              <div className="ac-card-sub">Platform-wide totals (all time)</div>
            </div>
          </div>
          <button className="ac-export-btn" onClick={() => setTick(t => t + 1)} disabled={loading}>
            <RefreshCw size={14} className={loading ? 'icon-spin' : ''} /> Refresh
          </button>
        </div>
        {loading && !data && (
          <div>
            <StatCardSkeleton count={4} />
            <TableSkeleton rows={4} cols={4} style={{ marginTop: 18 }} />
          </div>
        )}
        {error && <div style={{ color: 'var(--danger)', fontSize: 13, fontWeight: 600 }}>{error}</div>}
        {data && (
          <div className="ac-sys-grid" style={{ opacity: loading ? .6 : 1 }}>
            {SYS.map(s => {
              const Icon = s.icon
              return (
                <div key={s.label} className="ac-sys-card">
                  <Icon size={20} color={s.color} />
                  <div className="ac-sys-val">{s.value}</div>
                  <div className="ac-sys-label">{s.label}</div>
                </div>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

// ─── Main ─────────────────────────────────────────────────────────────────────
const shortFilterDate = new Intl.DateTimeFormat('en-PH', { month: 'short', day: 'numeric', timeZone: 'UTC' })
const datedFilterDate = new Intl.DateTimeFormat('en-PH', { month: 'short', day: 'numeric', year: '2-digit', timeZone: 'UTC' })

function formatFilterRange(from, to, today) {
  if (!from || !to) return 'Choose dates'
  const formatter = [from, to].some(date => date.slice(0, 4) !== today.slice(0, 4))
    ? datedFilterDate
    : shortFilterDate
  const start = formatter.format(new Date(from))
  return from === to ? start : `${start} – ${formatter.format(new Date(to))}`
}

export default function AnalyticsTabs() {
  const { user, barangays } = useAuth()
  const role = user?.role?.toLowerCase() || 'citizen'

  const tabs = buildTabs(role)
  const [searchParams, setSearchParams] = useSearchParams()
  const requestedTab = searchParams.get('tab')
  function setActive(tab) {
    setSearchParams(current => {
      const next = new URLSearchParams(current)
      if (tab === 'global') next.delete('tab')
      else next.set('tab', tab)
      return next
    })
  }
  const [filtersExpanded, setFiltersExpanded] = useState(false)
  const filterDisclosureRef = useRef(null)
  const filterToggleRef = useRef(null)

  useEffect(() => {
    if (!filtersExpanded) return

    function dismissOnOutsidePress(event) {
      if (!filterDisclosureRef.current?.contains(event.target)) setFiltersExpanded(false)
    }

    document.addEventListener('pointerdown', dismissOnOutsidePress)
    return () => document.removeEventListener('pointerdown', dismissOnOutsidePress)
  }, [filtersExpanded])

  const active = tabs.some(tab => tab.key === requestedTab) ? requestedTab : 'global'

  // ── Filter state ───────────────────────────────────────────────────────────
  // Default: Admin = All Barangays, Others = User's Barangay ID
  const [selectedBarangay, setSelectedBarangay] = useState(
    role === 'admin' ? 'all' : (user?.barangay || 'all')
  )

  const fmtLocalDate = d =>
    `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const todayStr = fmtLocalDate(new Date())
  const thirtyDaysAgo = new Date()
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30)
  const defaultFrom = fmtLocalDate(thirtyDaysAgo)

  const [dateFrom, setDateFrom] = useState(defaultFrom)
  const [dateTo, setDateTo] = useState(todayStr)

  function handleToday() {
    const today = fmtLocalDate(new Date())
    setDateFrom(today)
    setDateTo(today)
  }

  const showForecastDemo = import.meta.env.DEV && active === 'forecasts' && searchParams.get('demo') === '1'
  function toggleForecastDemo() {
    setSearchParams(current => {
      const next = new URLSearchParams(current)
      if (showForecastDemo) next.delete('demo')
      else next.set('demo', '1')
      return next
    })
  }

  const showHistoricalFilters = active === 'global' || active === 'perf'
  const canPickBarangay = ['admin', 'watcher', 'driver'].includes(role)
  const effectiveBarangay = String((canPickBarangay ? selectedBarangay : user?.barangay) ?? 'all')
  const validDates = Boolean(dateFrom && dateTo && dateFrom <= dateTo && dateTo <= todayStr)
  const analytics = useLiveAnalytics({
    selectedBarangay: effectiveBarangay, dateFrom, dateTo,
    enabled: (active === 'global' || active === 'perf') && validDates,
  })
  const userBarangay = (barangays ?? []).find(b => String(b.id) === String(user?.barangay))?.name

  async function handleExport() {
    const params = new URLSearchParams({
      barangay_id: effectiveBarangay,
      date_from: dateFrom,
      date_to: dateTo,
    })
    try {
      const res = await api.get(`/api/analytics/export/?${params}`, { responseType: 'blob' })
      const url = URL.createObjectURL(res.data)
      const a = document.createElement('a')
      a.href = url
      a.download = `wastewatch_analytics_${dateFrom}_to_${dateTo}.csv`
      a.click()
      URL.revokeObjectURL(url)
    } catch {
      alert('Export failed. You may not have permission.')
    }
  }

  const selectedBrgyName = effectiveBarangay === 'all'
    ? 'City-wide View'
    : ((barangays ?? []).find(b => String(b.id) === effectiveBarangay)?.name || 'Selected Barangay')



  return (
    <DashboardLayout>
      <header className="ac-overview-header">
        <div className="ac-overview-header-inner">
          <div className="ac-hero">
            <div className="ac-hero-icon"><LineChart size={24} aria-hidden="true" /></div>
            <div>
              <h1>Waste Analytics</h1>
              <p>
                Lucena City
                {!showForecastDemo && <span className={active === 'admin' ? undefined : 'ac-hero-scope'}> · {selectedBrgyName}</span>}
              </p>
            </div>
          </div>
          {active !== 'admin' && !showForecastDemo && (
            <div
              ref={filterDisclosureRef}
              className="ac-filter-disclosure"
              data-expanded={filtersExpanded}
              onKeyDown={event => {
                if (event.key !== 'Escape' || !filtersExpanded) return
                setFiltersExpanded(false)
                filterToggleRef.current?.focus()
              }}
            >
              <button
                type="button"
                ref={filterToggleRef}
                className="ac-filter-toggle"
                aria-label="Filters"
                aria-describedby="analytics-filter-summary"
                aria-expanded={filtersExpanded}
                aria-controls="analytics-filters"
                onClick={() => setFiltersExpanded(expanded => !expanded)}
              >
                <span className="ac-filter-toggle-icon" aria-hidden="true">
                  <SlidersHorizontal size={15} />
                </span>
                <span id="analytics-filter-summary" className="ac-filter-summary">
                  <span className="ac-filter-scope" title={selectedBrgyName}>{effectiveBarangay === 'all' ? 'All barangays' : selectedBrgyName}</span>
                  {showHistoricalFilters && <span className="ac-filter-range">
                    <Calendar size={13} aria-hidden="true" />
                    {formatFilterRange(dateFrom, dateTo, todayStr)}
                  </span>}
                </span>
                <ChevronDown className="ac-filter-chevron" size={15} aria-hidden="true" />
              </button>
              <div id="analytics-filters" className={`ac-filter-panel${showHistoricalFilters ? '' : ' ac-filter-panel--scope'}`}>
                <div className="ac-filters">
                  <div className="ac-filter-group">
                    <label className="ac-filter-label" htmlFor="analytics-barangay">{showHistoricalFilters ? 'Barangay' : 'Weight forecast barangay'}</label>
                    <select
                      id="analytics-barangay"
                      className="ac-filter-select"
                      value={effectiveBarangay}
                      onChange={e => setSelectedBarangay(e.target.value)}
                      disabled={!canPickBarangay}
                      aria-label="Select barangay"
                    >
                      {canPickBarangay && <option value="all">All Barangays</option>}
                      {(barangays ?? []).map(b => (
                        <option key={b.id} value={String(b.id)}>{b.name}</option>
                      ))}
                    </select>
                  </div>
                  {showHistoricalFilters && (
                    <>
                      <div className="ac-filter-group">
                        <label className="ac-filter-label" htmlFor="analytics-date-from">From</label>
                        <input
                          type="date"
                          id="analytics-date-from"
                          aria-label="Start date"
                          className="ac-filter-select"
                          value={dateFrom}
                          max={dateTo}
                          onChange={e => setDateFrom(e.target.value)}
                        />
                      </div>
                      <div className="ac-filter-group">
                        <label className="ac-filter-label" htmlFor="analytics-date-to">To</label>
                        <input
                          type="date"
                          id="analytics-date-to"
                          aria-label="End date"
                          className="ac-filter-select"
                          value={dateTo}
                          min={dateFrom}
                          max={todayStr}
                          onChange={e => setDateTo(e.target.value)}
                        />
                      </div>
                      <div className="ac-filter-actions">
                        <button
                          className="ac-export-btn"
                          onClick={handleToday}
                        >
                          Today
                        </button>
                        {['admin', 'brgy_official'].includes(role) && (
                          <button className="ac-export-btn" onClick={handleExport} disabled={!validDates} aria-label="Export analytics data">
                            <Download size={16} aria-hidden="true" />
                            Export CSV
                          </button>
                        )}
                      </div>
                    </>
                  )}
                </div>
              </div>
            </div>
          )}
          {tabs.length > 1 && (
            <nav className={`ac-nav ac-header-nav${tabs.length === 4 ? ' ac-header-nav--four' : ''}`} aria-label="Analytics views">
              {tabs.map(({ key, label, icon: Icon }) => (
                <button key={key} type="button" aria-pressed={active === key} onClick={() => setActive(key)}>
                  <Icon size={16} aria-hidden="true" /> {label}
                </button>
              ))}
            </nav>
          )}
        </div>
      </header>
      <div className="page ac-workspace">
        {showHistoricalFilters && !validDates ? (
          <p className="ac-card" role="status">Choose a valid date range ending today or earlier.</p>
        ) : (
          <div className="ac-workspace-content" aria-busy={showHistoricalFilters && analytics.loading}>
            {showHistoricalFilters && analytics.loading && analytics.raw && (
              <p className="ac-updating" role="status">Updating analytics…</p>
            )}
            {active === 'global' && <GlobalInsights userBarangay={userBarangay} analytics={analytics} onOpenForecasts={() => setActive('forecasts')} />}
            {active === 'perf' && (
              <Suspense fallback={<StatCardSkeleton count={5} />}>
                <PerformancePanel analytics={analytics} />
              </Suspense>
            )}
            {active === 'forecasts' && (
              <Suspense fallback={<p role="status">Loading Forecasts…</p>}>
                <ForecastsPanel key={user?.id} selectedBarangay={effectiveBarangay} demoEnabled={showForecastDemo} onToggleDemo={toggleForecastDemo} />
              </Suspense>
            )}
            {active === 'admin' && <AdminControls />}
          </div>
        )}
      </div>
    </DashboardLayout>
  )
}
