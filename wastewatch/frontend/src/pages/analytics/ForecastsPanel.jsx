import { lazy, Suspense, useEffect, useState } from 'react'
import api from '../../api/client'
import ForecastLine from './ForecastLine'
import ReportsCard from './ObservedReportsCard'
import { GCard } from './AnalyticsCard'

const FORECAST_API = '/api/analytics/forecasts/'
const ForecastsDemo = import.meta.env.DEV ? lazy(() => import('./ForecastsDemo')) : null

function useForecastResource(path) {
  const [state, setState] = useState({ data: null, error: null })

  useEffect(() => {
    const controller = new AbortController()
    api.get(FORECAST_API + path, { signal: controller.signal })
      .then(({ data }) => {
        if (!controller.signal.aborted) setState({ data, error: null })
      })
      .catch(error => {
        if (!controller.signal.aborted) {
          setState({ data: null, error: error.response?.data?.detail || 'Try opening Forecasts again in a moment.' })
        }
      })
    return () => controller.abort()
  }, [path])

  return state
}

function WeightForecast({ barangay }) {
  const params = new URLSearchParams({ barangay_id: barangay })
  const { data, error } = useForecastResource(`weight/?${params}`)
  if (!data && !error) {
    return <GCard><p role="status">Loading the 7-Day Weight Forecast…</p></GCard>
  }
  return (
    <ForecastLine
      forecast={data?.forecast ?? { sufficient: false, fallback_reason: error }}
      isBarangay={data?.scope === 'barangay'}
    />
  )
}

function Reports() {
  const snapshot = useForecastResource('observed-reports/')
  const history = useForecastResource('report-history/')
  return <ReportsCard snapshot={snapshot} history={history} />
}

export default function ForecastsPanel({ selectedBarangay, demoEnabled, onToggleDemo }) {
  return (
    <div className="ac-forecast-panel">
      {ForecastsDemo && (
        <div className="ac-forecast-demo-toolbar">
          {demoEnabled && <span role="status">Local demo · Sample weights and report counts</span>}
          <button type="button" className="ac-forecast-demo-toggle" aria-pressed={demoEnabled} onClick={onToggleDemo}>
            {demoEnabled ? 'Return to real data' : 'Show local demo'}
          </button>
        </div>
      )}
      {ForecastsDemo && demoEnabled ? (
        <Suspense fallback={<p role="status">Loading sample data…</p>}><ForecastsDemo /></Suspense>
      ) : (
        <>
          <Reports />
          <WeightForecast key={selectedBarangay} barangay={selectedBarangay} />
        </>
      )}
    </div>
  )
}
