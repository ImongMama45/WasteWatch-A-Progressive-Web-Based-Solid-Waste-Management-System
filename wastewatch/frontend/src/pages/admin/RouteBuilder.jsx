/**
 * Route Builder.jsx — Report Validation & Moderation
 * -------------------------------------------------------
 * Accessible to:Admin 
 */


import { useEffect, useRef, useState, useCallback, useMemo } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import DashboardLayout from '../../components/DashboardLayout'
import ForecastRouteDraft from './ForecastRouteDraft'
import { useTrucks } from '../../hooks/useTrucks'
import { useUsers } from '../../hooks/useUsers'
import { useDumpsites } from '../../hooks/useDumpsites'
import { useHotspots } from '../../hooks/useHotspots'
import { detectBarangayFromCoords } from '../../utils/barangayGeofence'
import api from '../../api/client'
import { detectConflicts, formatTime12h } from '../../utils/scheduleConflicts'
import { MapSkeleton, FeedCardSkeleton, CalendarSkeleton } from '../../components/ui/Skeleton'
import {
  optimizeScheduleRoute,
  createCollectionSchedule,
  updateCollectionSchedule,
} from '../../api/driverWorkflowApi'
import {
  buildClosedLoopWaypoints,
  computeRouteInputSignature,
  dumpsiteToOriginPoint,
  optimizeStopsClosedLoop,
  resolveScheduleStops,
  validateScheduleReadinessForSave,
} from '../../utils/routeBaseHelpers'

const LUCENA_CENTER = [13.9373, 121.617]
const ORS_API_KEY = import.meta.env.VITE_ORS_API_KEY || ''

// ── Truck palette (matches index.css vars) ─────────────────────────────────
const TRUCK_COLORS = [
  { color: '#2563EB', bg: '#EFF6FF', label: 'Blue' },
  { color: '#D97706', bg: '#FFFBEB', label: 'Amber' },
  { color: '#7C3AED', bg: '#F5F3FF', label: 'Violet' },
  { color: '#DC2626', bg: '#FEF2F2', label: 'Red' },
  { color: '#0891B2', bg: '#ECFEFF', label: 'Cyan' },
  { color: '#C026D3', bg: '#FDF4FF', label: 'Fuchsia' },
  { color: '#059669', bg: '#ECFDF5', label: 'Emerald' },
  { color: '#EA580C', bg: '#FFF7ED', label: 'Orange' },
]

// Stable color assignment per truck id
function getTruckColorIdx(truckId) {
  if (!truckId) return 0
  const hash = parseInt(truckId, 10) || Array.from(String(truckId)).reduce((sum, char) => sum + char.charCodeAt(0), 0)
  return hash % TRUCK_COLORS.length
}

function getTruckColor(truckId) {
  return TRUCK_COLORS[getTruckColorIdx(truckId)]
}

// Darken a hex color by `amt` (0–1) to get a Google-style outline shade
function shade(hex, amt = 0.4) {
  const n = parseInt(hex.slice(1), 16)
  const c = [n >> 16, (n >> 8) & 255, n & 255].map(v => Math.round(v * (1 - amt)))
  return '#' + c.map(v => v.toString(16).padStart(2, '0')).join('')
}

// Fill grows with zoom; outline is always fill + 4px (2px each side)
function routeWeights(zoom) {
  const fill = zoom >= 17 ? 12 : zoom >= 16 ? 10 : zoom >= 15 ? 8 : zoom >= 14 ? 6 : 5
  return { fill, casing: fill + 4 }
}

function decodePolyline(encoded) {
  let pts = [], i = 0, lat = 0, lng = 0
  while (i < encoded.length) {
    let b, s = 0, r = 0
    do { b = encoded.charCodeAt(i++) - 63; r |= (b & 0x1f) << s; s += 5 } while (b >= 0x20)
    lat += (r & 1) ? ~(r >> 1) : r >> 1; s = 0; r = 0
    do { b = encoded.charCodeAt(i++) - 63; r |= (b & 0x1f) << s; s += 5 } while (b >= 0x20)
    lng += (r & 1) ? ~(r >> 1) : r >> 1
    pts.push([lat / 1e5, lng / 1e5])
  }
  return pts
}

async function fetchOrsRoute(coordinates) {
  if (!ORS_API_KEY || coordinates.length < 2) return null
  try {
    const authHeader = ORS_API_KEY.startsWith('Bearer ') ? ORS_API_KEY : `Bearer ${ORS_API_KEY}`
    const res = await fetch('https://api.openrouteservice.org/v2/directions/driving-car', {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: authHeader },
      body: JSON.stringify({ coordinates, instructions: true }),
    })
    const data = await res.json()
    if (!data.routes?.length) return null
    return data.routes[0]
  } catch (err) { console.warn('[ORS] routing failed:', err); return null }
}

function pointInPolygon(point, vs) {
  const x = point[0], y = point[1]; let inside = false
  for (let i = 0, j = vs.length - 1; i < vs.length; j = i++) {
    const xi = vs[i][0], yi = vs[i][1], xj = vs[j][0], yj = vs[j][1]
    if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / (yj - yi) + xi)) inside = !inside
  }
  return inside
}

function detectBarangay(lat, lng, geoJson) {
  if (!geoJson?.features) return null
  const res = detectBarangayFromCoords(lat, lng, geoJson)
  if (res?.barangayName) return res.barangayName

  for (const f of geoJson.features) {
    if (f.geometry.type === 'Polygon') { if (pointInPolygon([lng, lat], f.geometry.coordinates[0])) return f.properties.brgy_name }
    else if (f.geometry.type === 'MultiPolygon') { for (const p of f.geometry.coordinates) { if (pointInPolygon([lng, lat], p[0])) return f.properties.brgy_name } }
  }
  return null
}

function generateUUID() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return Date.now().toString(36) + Math.random().toString(36).substring(2);
}

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
const STEP_LABELS = ['Config', 'Schedule', 'Dumpsite', 'Stops', 'Review']

// ── Minimal SVG icons ──────────────────────────────────────────────────────
const Ico = ({ d, size = 14, color = 'currentColor', sw = 1.75, fill = 'none' }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill={fill} stroke={color} strokeWidth={sw}
    strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, display: 'block' }}>
    <path d={d} />
  </svg>
)
const IcoTruck = p => <Ico {...p} d="M1 3h15v13H1zM16 8h4l3 3v5h-7V8zM5.5 19a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3zM18.5 19a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3z" />
const IcoUser = p => <Ico {...p} d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8z" />
const IcoCal = p => <Ico {...p} d="M8 2v4M16 2v4M3 10h18M5 4h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z" />
const IcoClock = p => <Ico {...p} d="M12 2a10 10 0 1 0 0 20A10 10 0 0 0 12 2zM12 6v6l4 2" />
const IcoPin = p => <Ico {...p} d="M21 10c0 7-9 13-9 13S3 17 3 10a9 9 0 1 1 18 0zM12 13a3 3 0 1 0 0-6 3 3 0 0 0 0 6z" />
const IcoEdit = p => <Ico {...p} d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
const IcoTrash = p => <Ico {...p} d="M3 6h18M8 6V4h8v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
const IcoPlus = p => <Ico {...p} d="M12 5v14M5 12h14" />
const IcoRoute = p => <Ico {...p} d="M3 17l4-8 4 4 4-6 4 4" />
const IcoMap = p => <Ico {...p} d="M3 7l6-3 6 3 6-3v13l-6 3-6-3-6 3V7zM9 4v13M15 7v13" />
const IcoX = p => <Ico {...p} d="M18 6L6 18M6 6l12 12" />
const IcoCheck = p => <Ico {...p} d="M20 6L9 17l-5-5" />
const IcoChevron = p => <Ico {...p} d="M6 9l6 6 6-6" />
const IcoLayers = p => <Ico {...p} d="M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5" />
const IcoSwitch = p => <Ico {...p} d="M4 9h16M16 5l4 4-4 4M20 15H4M8 11l-4 4 4 4" />
const IcoAlertTriangle = p => <Ico {...p} d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0zM12 9v4M12 17h.01" />
const IcoBuilding = p => <Ico {...p} d="M3 21h18M5 21V7l7-4 7 4v14M9 21v-4a2 2 0 0 1 4 0v4M9 7h6M9 11h6" />
const IcoFactory = p => <Ico {...p} d="M2 20a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8l-7 5V8l-7 5V4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z M17 18h1 M12 18h1 M7 18h1" />
const IcoStar = p => <Ico {...p} d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
const IcoSave = p => <Ico {...p} d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z M17 21v-8H7v8 M7 3v5h8" />

export default function RouteBuilder() {
  const { state, key } = useLocation()
  if (state?.forecastDraft) return <DashboardLayout>
    <ForecastRouteDraft key={key} input={state.forecastDraft} decode={decodePolyline} />
  </DashboardLayout>
  return <ScheduleBuilder />
}

function ScheduleBuilder() {
  const mapRef = useRef(null)
  const mapInst = useRef(null)
  const layersRef = useRef([])
  const orsRouteLayer = useRef(null)
  // All barangay polygons drawn on map (for show-all-dim-unselected mode)
  const allBrgyLayersRef = useRef([])

  const [step, setStep] = useState(0)
  const [mapReady, setMapReady] = useState(false)
  const location = useLocation()
  const navigate = useNavigate()
  const [toast, setToast] = useState(null)
  const [saved, setSaved] = useState(false)
  const [showMap, setShowMap] = useState(false)
  const [activeTab, setActiveTab] = useState('builder')
  const [schedules, setSchedules] = useState([])
  const [schedLoading, setSchedLoading] = useState(false)
  const [barangays, setBarangays] = useState([])
  const [barangayGeo, setBarangayGeo] = useState(null)
  const [calendarEvents, setCalendarEvents] = useState([])
  const [showSchedulesOnCalendar, setShowSchedulesOnCalendar] = useState(true)
  const [showEventModal, setShowEventModal] = useState(false)
  const [newEvent, setNewEvent] = useState({ title: '', date: '', location: '', assigned_to: '' })
  const [calDayModal, setCalDayModal] = useState(null)
  const [calDayExpanded, setCalDayExpanded] = useState(null)
  const [calMonth, setCalMonth] = useState(() => new Date().getMonth())
  const [calYear, setCalYear] = useState(() => new Date().getFullYear())

  // Calendar truck filter — null = show all
  const [calTruckFilter, setCalTruckFilter] = useState(null)

  // List filters
  const [listSearch, setListSearch] = useState('')
  const [listTruckFilter, setListTruckFilter] = useState('')
  const [listDriverFilter, setListDriverFilter] = useState('')
  const [listDayFilter, setListDayFilter] = useState('')
  const [listStatusFilter, setListStatusFilter] = useState('')
  const [listPage, setListPage] = useState(1)

  useEffect(() => {
    setListPage(1)
  }, [listSearch, listTruckFilter, listDriverFilter, listDayFilter, listStatusFilter])

  const [orsData, setOrsData] = useState(null)
  const [orsFetching, setOrsFetching] = useState(false)
  const orsAbortRef = useRef(null)

  const { trucks, loading: trucksLoading, refresh: refreshTrucks } = useTrucks({ paginate: 'false' })
  const { drivers, refresh: refreshDrivers } = useUsers()
  const { sites: dumpsites, refresh: refreshDumpsites } = useDumpsites()
  const { items: hotspots, refresh: refreshHotspots } = useHotspots()
  const [watcherSpots, setWatcherSpots] = useState([])

  const fetchWatcherSpots = useCallback(async () => {
    try {
      const res = await api.get('/api/watcher/spots/', { params: { status: 'active' } })
      setWatcherSpots(res.data?.results || res.data || [])
    } catch (err) {
      console.error('Failed to fetch watcher spots', err)
      setWatcherSpots([])
    }
  }, [])

  const safeSchedules = useMemo(() => (Array.isArray(schedules) ? schedules : (schedules?.results || [])), [schedules])
  const safeTrucks = useMemo(() => (Array.isArray(trucks) ? trucks : (trucks?.results || [])), [trucks])
  const safeDrivers = useMemo(() => (Array.isArray(drivers) ? drivers : (drivers?.results || [])), [drivers])
  const safeBarangays = useMemo(() => (Array.isArray(barangays) ? barangays : (barangays?.results || [])), [barangays])
  const safeCalendarEvents = useMemo(() => (Array.isArray(calendarEvents) ? calendarEvents : (calendarEvents?.results || [])), [calendarEvents])

  const [editId, setEditId] = useState(null)
  const [truckFirst, setTruckFirst] = useState(true)
  const [truck, setTruck] = useState('')
  const [driver, setDriver] = useState('')
  const [selectedBarangays, setSelectedBarangays] = useState([])
  const [days, setDays] = useState([])
  const [time, setTime] = useState('06:00')
  const [endTime, setEndTime] = useState('14:00')
  const [stops, setStops] = useState([])
  const [dumpsite, setDumpsite] = useState('')
  const [routeContract, setRouteContract] = useState(null)
  const [optimizingRoute, setOptimizingRoute] = useState(false)
  const [addMode, setAddMode] = useState(false)
  const [barangaySearch, setBarangaySearch] = useState('')
  const [barangayDropOpen, setBarangayDropOpen] = useState(false)
  const barangayDropRef = useRef(null)

  const addModeRef = useRef(addMode)
  const stopsRef = useRef(stops)
  const barangaysRef = useRef(barangays)
  const selectedBarangaysRef = useRef(selectedBarangays)
  const barangayGeoRef = useRef(barangayGeo)
  const pendingDeletesRef = useRef({})
  const prevGeometryRef = useRef(null)
  const lastInputSignatureRef = useRef('')

  useEffect(() => { addModeRef.current = addMode }, [addMode])
  useEffect(() => { stopsRef.current = stops }, [stops])

  const selectedDumpsite = useMemo(
    () => dumpsites.find(d => String(d.id) === String(dumpsite)) || null,
    [dumpsites, dumpsite]
  )
  const dumpsiteOrigin = useMemo(
    () => dumpsiteToOriginPoint(selectedDumpsite),
    [selectedDumpsite]
  )
  const currentInputSignature = useMemo(
    () => computeRouteInputSignature({ dumpsite: selectedDumpsite, stops }),
    [selectedDumpsite, stops]
  )

  // ── Handle incoming waypoint from HotspotDetection ──────────────────────
  useEffect(() => {
    const incoming = location.state?.suggestedWaypoint
    if (incoming) {
      const lat = parseFloat(incoming.lat)
      const lng = parseFloat(incoming.lng)
      if (!isNaN(lat) && !isNaN(lng)) {
        setActiveTab('builder')
        setStep(dumpsite ? 3 : 2)
        setShowMap(true)
        setStops(prev => [...prev, {
          stop_id: `waypoint-${Date.now()}`,
          lat: lat,
          lng: lng,
          label: incoming.label || '',
          barangay_id: incoming.barangay_id || null,
          is_hotspot: true
        }])
        if (incoming.barangay_id) {
          setSelectedBarangays(prev => {
            if (!prev.includes(incoming.barangay_id)) return [...prev, incoming.barangay_id]
            return prev
          })
        }
        // Give the map a moment to mount if we just switched to the builder
        setTimeout(() => {
          if (mapInst.current) {
            mapInst.current.flyTo([lat, lng], 16)
            try { mapInst.current.invalidateSize() } catch { }
          }
        }, 500)
      }
      navigate(location.pathname, { replace: true, state: {} })
    }
  }, [location, navigate, dumpsite])

  // ── Handle reviewed stops from the Forecast route review ────────────────
  // Prefills a new draft only. The builder mounts fresh when leaving the review,
  // so crew, days and shift start empty; they and the explicit save stay with
  // the Admin, and every existing step validation still applies.
  useEffect(() => {
    const incoming = location.state?.forecastRoute
    if (!incoming) return
    const reviewed = (Array.isArray(incoming.stops) ? incoming.stops : [])
      .map(s => ({ ...s, lat: Number(s.lat), lng: Number(s.lng) }))
      .filter(s => s.stop_id && Number.isFinite(s.lat) && Number.isFinite(s.lng))
    if (reviewed.length && incoming.barangay_id && incoming.dumpsite_id) {
      setActiveTab('builder')
      setEditId(null)
      setSelectedBarangays([incoming.barangay_id])
      setDumpsite(String(incoming.dumpsite_id))
      setStops(reviewed.map((s, i) => ({
        stop_id: s.stop_id, lat: s.lat, lng: s.lng, label: s.label || '',
        barangay_id: s.barangay_id ?? incoming.barangay_id, is_hotspot: false, stop_order: i + 1,
      })))
      setRouteContract(null); setOrsData(null); setSaved(false)
      setStep(0)
      showToast(`Loaded ${reviewed.length} reviewed stops for ${incoming.date}. Complete the remaining route details, then save.`)
    }
    navigate(location.pathname, { replace: true, state: {} })
  }, [location, navigate])

  // ── Intertwined Truck & Driver Selection ─────────────────────────────────
  const handleTruckChange = useCallback((truckId) => {
    setTruck(truckId)
    if (!truckId) return
    const t = trucks.find(tObj => String(tObj.id) === String(truckId))
    if (!t) return
    if (t.drivers?.length === 1) {
      setDriver(String(t.drivers[0]))
    } else if (t.drivers?.length > 0 && driver && !t.drivers.includes(parseInt(driver))) {
      setDriver('')
    }
  }, [trucks, driver])

  const handleDriverChange = useCallback((driverId) => {
    setDriver(driverId)
    if (!driverId) return
    const matchingTrucks = trucks.filter(tObj => tObj.drivers?.includes(parseInt(driverId)))
    const currentTruck = trucks.find(tObj => String(tObj.id) === String(truck))

    if (matchingTrucks.length === 1) {
      setTruck(String(matchingTrucks[0].id))
    } else if (currentTruck && !currentTruck.drivers?.includes(parseInt(driverId))) {
      setTruck('')
    }
  }, [trucks, truck])

  // ── Invalidate stale route geometry whenever dumpsite or stops change ────
  useEffect(() => {
    if (lastInputSignatureRef.current && lastInputSignatureRef.current !== currentInputSignature) {
      setRouteContract(null)
    }
    lastInputSignatureRef.current = currentInputSignature
  }, [currentInputSignature])

  // ── Closed-loop route optimization (Assigned Dumpsite -> Stops -> Same Dumpsite) ──
  const runRouteOptimization = useCallback(async ({ applyOrder = true } = {}) => {
    if (!selectedDumpsite || !dumpsiteOrigin || stops.length === 0) {
      setRouteContract(null)
      setOrsData(null)
      return null
    }
    setOptimizingRoute(true)
    try {
      const serverRes = await optimizeScheduleRoute({
        dumpsite_id: Number(selectedDumpsite.id),
        stops: stops.map((s, idx) => ({
          stop_id: s.stop_id || `stop-${idx + 1}`,
          lat: Number(s.lat),
          lng: Number(s.lng),
          label: s.label || '',
          barangay_id: s.barangay_id ?? null,
          is_hotspot: Boolean(s.is_hotspot),
        })),
      })
      const reorderedStops = applyOrder && Array.isArray(serverRes?.stops) && serverRes.stops.length > 0
        ? serverRes.stops.map((s, idx) => ({
            ...stops.find(orig => orig.stop_id && orig.stop_id === s.stop_id),
            ...s,
            stop_order: s.stop_order ?? idx + 1,
          }))
        : stops
      if (applyOrder && Array.isArray(serverRes?.stops) && serverRes.stops.length > 0) {
        setStops(reorderedStops)
      }
      const nextSig = serverRes?.route_signature || computeRouteInputSignature({ dumpsite: selectedDumpsite, stops: reorderedStops })
      const contract = {
        route_geometry: serverRes?.route_geometry || '',
        route_distance_m: serverRes?.route_distance_m ?? null,
        route_duration_s: serverRes?.route_duration_s ?? null,
        route_signature: nextSig,
        route_optimized_at: serverRes?.route_optimized_at || new Date().toISOString(),
      }
      setRouteContract(contract)
      if (contract.route_geometry) {
        setOrsData({
          geometry: contract.route_geometry,
          summary: {
            distance: contract.route_distance_m ?? 0,
            duration: contract.route_duration_s ?? 0,
          },
        })
      }
      return contract
    } catch {
      // Safe client-side closed-loop fallback preserving Dumpsite origin and Dumpsite return
      const ordered = applyOrder ? optimizeStopsClosedLoop(dumpsiteOrigin, stops) : stops
      if (applyOrder) setStops(ordered)
      const loopCoords = buildClosedLoopWaypoints({ dumpsite: selectedDumpsite, stops: ordered })
        .closedLoopPoints.map(p => [Number(p.lng), Number(p.lat)])
      const orsRoute = loopCoords.length >= 2 ? await fetchOrsRoute(loopCoords) : null
      const contract = {
        route_geometry: orsRoute?.geometry || '',
        route_distance_m: orsRoute?.summary?.distance != null ? Math.round(orsRoute.summary.distance) : null,
        route_duration_s: orsRoute?.summary?.duration != null ? Math.round(orsRoute.summary.duration) : null,
        route_signature: computeRouteInputSignature({ dumpsite: selectedDumpsite, stops: ordered }),
        route_optimized_at: new Date().toISOString(),
      }
      setRouteContract(contract)
      if (orsRoute) setOrsData(orsRoute)
      return contract
    } finally {
      setOptimizingRoute(false)
    }
  }, [selectedDumpsite, dumpsiteOrigin, stops])

  // Auto-optimize stops on addition using closed-loop Dumpsite -> Stops -> Dumpsite heuristic
  const prevStopsCountRef = useRef(0)
  useEffect(() => {
    if (!dumpsiteOrigin || stops.length < 3) {
      prevStopsCountRef.current = stops.length
      return
    }
    if (stops.length > prevStopsCountRef.current) {
      const optimized = optimizeStopsClosedLoop(dumpsiteOrigin, stops)
      prevStopsCountRef.current = optimized.length
      setStops(optimized)
    } else {
      prevStopsCountRef.current = stops.length
    }
  }, [stops, dumpsiteOrigin])

  useEffect(() => { barangaysRef.current = barangays }, [barangays])
  useEffect(() => { selectedBarangaysRef.current = selectedBarangays }, [selectedBarangays])
  useEffect(() => { barangayGeoRef.current = barangayGeo }, [barangayGeo])

  useEffect(() => {
    function handleOutside(e) { if (barangayDropRef.current && !barangayDropRef.current.contains(e.target)) setBarangayDropOpen(false) }
    function handleKey(e) {
      if (e.key === 'Escape') {
        setBarangayDropOpen(false)
      }
    }
    document.addEventListener('mousedown', handleOutside)
    document.addEventListener('keydown', handleKey)
    return () => {
      document.removeEventListener('mousedown', handleOutside)
      document.removeEventListener('keydown', handleKey)
    }
  }, [])

  function showToast(msg) { setToast(msg); setTimeout(() => setToast(null), 3500) }

  useEffect(() => {
    api.get('/api/barangays/')
      .then(r => setBarangays(Array.isArray(r.data) ? r.data : (r.data?.results || [])))
      .catch(console.error)
    fetch('/data/lucena_barangays.geojson').then(r => r.json()).then(setBarangayGeo).catch(console.error)
  }, [])

  const fetchSchedules = () => {
    setSchedLoading(true)
    api.get('/api/driver/collection-schedules/?paginate=false')
      .then(r => setSchedules(Array.isArray(r.data) ? r.data : (r.data?.results || [])))
      .catch(console.error)
      .finally(() => setSchedLoading(false))
  }
  const fetchCalendarEvents = () => {
    api.get('/api/driver/calendar-events/?paginate=false')
      .then(r => setCalendarEvents(Array.isArray(r.data) ? r.data : (r.data?.results || [])))
      .catch(console.error)
  }
  useEffect(() => {
    if (activeTab === 'builder') {
      refreshTrucks()
      refreshDrivers()
      refreshDumpsites()
      refreshHotspots()
      fetchWatcherSpots()
    }
    if (activeTab === 'list' || activeTab === 'calendar') { fetchSchedules(); if (activeTab === 'calendar') fetchCalendarEvents() }
  }, [activeTab, fetchWatcherSpots])

  useEffect(() => {
    fetchWatcherSpots()
  }, [fetchWatcherSpots])

  // ── Load Leaflet ─────────────────────────────────────────────────────────
  useEffect(() => {
    if (window.L) { setMapReady(true); return }
    const link = document.createElement('link'); link.rel = 'stylesheet'; link.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css'; document.head.appendChild(link)
    const s = document.createElement('script'); s.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js'; s.onload = () => setMapReady(true); document.head.appendChild(s)
  }, [])

  // ── Init map ─────────────────────────────────────────────────────────────
  useEffect(() => {
    if (activeTab !== 'builder') return
    if (!mapReady || !mapRef.current) return
    if (mapInst.current) {
      if (mapInst.current.getContainer() !== mapRef.current) { try { mapInst.current.remove() } catch { } mapInst.current = null }
      else return
    }
    const L = window.L
    const map = L.map(mapRef.current, { center: LUCENA_CENTER, zoom: 14, zoomControl: false })
    // Light-mode OSM tiles
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      attribution: '© OpenStreetMap contributors', maxZoom: 19,
    }).addTo(map)
    L.control.zoom({ position: 'topright' }).addTo(map)

    map.on('zoomend', () => {
      const fg = orsRouteLayer.current
      if (!fg) return
      const w = routeWeights(map.getZoom())
      fg.getLayers().forEach((layer, i) => {
        layer.setStyle({ weight: i % 2 === 0 ? w.casing : w.fill })
      })
    })

    map.on('click', e => {
      if (!addModeRef.current) return
      const { lat, lng } = e.latlng
      const detectedName = detectBarangay(lat, lng, barangayGeoRef.current)

      // Normalize names for robust matching (e.g. Gulang-Gulang vs Gulang-gulang, Kanlurang Mayao vs Mayao Kanluran)
      const matchName = (dbName, geoName) => {
        if (!geoName) return false
        const n1 = dbName.toLowerCase().trim()
        const n2 = geoName.toLowerCase().trim()
        if (n1 === n2) return true
        if (n1 === 'kanlurang mayao' && n2 === 'mayao kanluran') return true
        if (n1 === 'mayao kanluran' && n2 === 'kanlurang mayao') return true
        return false
      }

      if (selectedBarangaysRef.current.length > 0) {
        const matchedBarangay = barangaysRef.current.find(x => matchName(x.name, detectedName))
        if (!matchedBarangay || !selectedBarangaysRef.current.includes(matchedBarangay.id)) { showToast('Pin is outside the selected barangay area'); return }
      }

      let assignedBarangayId = null
      if (detectedName) {
        const b = barangaysRef.current.find(x => matchName(x.name, detectedName))
        if (b) {
          assignedBarangayId = b.id
          if (!selectedBarangaysRef.current.includes(b.id)) { setSelectedBarangays(prev => [...prev, b.id]); showToast(`Auto-added: ${b.name}`) }
        }
      } else {
        showToast('Warning: Stop is not inside any recognized barangay')
      }

      setStops(prev => [...prev, { stop_id: generateUUID(), lat, lng, label: '', barangay_id: assignedBarangayId }]); setAddMode(false)
    })
    mapInst.current = map
    setTimeout(() => { try { map.invalidateSize() } catch { } }, 200)
  }, [mapReady, activeTab])

  useEffect(() => { if (mapInst.current) try { mapInst.current.invalidateSize() } catch { } }, [mapReady, activeTab, showMap])
  useEffect(() => {
    const onResize = () => { if (mapInst.current) try { mapInst.current.invalidateSize() } catch { } }
    window.addEventListener('resize', onResize); return () => window.removeEventListener('resize', onResize)
  }, [])

  const buildOrsCoords = () => {
    if (!selectedDumpsite || stops.length === 0) return []
    const { closedLoopPoints } = buildClosedLoopWaypoints({ dumpsite: selectedDumpsite, stops })
    return closedLoopPoints.map(p => [Number(p.lng), Number(p.lat)])
  }

  useEffect(() => {
    if (!mapReady || activeTab !== 'builder') return
    const coords = buildOrsCoords()
    if (coords.length < 2) { setOrsData(null); return }
    if (orsAbortRef.current) orsAbortRef.current = false
    const token = {}; orsAbortRef.current = token; setOrsFetching(true)
    fetchOrsRoute(coords).then(route => {
      if (token !== orsAbortRef.current) return
      setOrsData(route)
      setOrsFetching(false)
      if (route?.geometry) {
        setRouteContract({
          route_geometry: route.geometry,
          route_distance_m: route.summary?.distance != null ? Math.round(route.summary.distance) : null,
          route_duration_s: route.summary?.duration != null ? Math.round(route.summary.duration) : null,
          route_signature: currentInputSignature,
          route_optimized_at: new Date().toISOString(),
        })
      }
    })
    return () => { orsAbortRef.current = false }
  }, [stops, dumpsite, mapReady, activeTab, currentInputSignature])

  const selectedTruck = trucks.find(t => String(t.id) === String(truck))
  const selectedDriverObj = drivers.find(d => String(d.id) === String(driver))

  // ── Redraw map layers ─────────────────────────────────────────────────────
  useEffect(() => {
    if (!mapInst.current) return
    const L = window.L, map = mapInst.current

    // Clear previous layers
    layersRef.current.forEach(l => { try { map.removeLayer(l) } catch { } }); layersRef.current = []
    if (orsRouteLayer.current) { try { map.removeLayer(orsRouteLayer.current) } catch { } orsRouteLayer.current = null }
    allBrgyLayersRef.current.forEach(l => { try { map.removeLayer(l) } catch { } }); allBrgyLayersRef.current = []

    const ds = dumpsites.find(d => String(d.id) === String(dumpsite))
    const toLL = ring => ring.map(([lng, lat]) => [lat, lng])

    // ── BARANGAY LAYERS ───────────────────────────────────────────────────
    // Strategy: if barangays selected → draw ALL barangays, dim unselected, highlight selected
    // If none selected → draw nothing (clean map)
    if (barangayGeo && selectedBarangays.length > 0) {
      const selNames = new Set(barangays.filter(b => selectedBarangays.includes(b.id)).map(b => b.name))

      barangayGeo.features.forEach(f => {
        const name = f.properties.brgy_name
        const isSelected = selNames.has(name)
        let polys = f.geometry.type === 'Polygon' ? [f.geometry.coordinates]
          : f.geometry.type === 'MultiPolygon' ? f.geometry.coordinates : []

        polys.forEach(poly => {
          const latlngs = poly.map(toLL)

          if (isSelected) {
            // Selected: bright green fill + solid border
            const fillLayer = L.polygon(latlngs, {
              color: '#16A34A',
              weight: 2.5,
              opacity: 0.9,
              fillColor: '#16A34A',
              fillOpacity: 0.12,
              interactive: false,
            }).addTo(map)
            fillLayer.bindTooltip(name, {
              permanent: false,
              className: 'leaflet-barangay-tooltip',
              direction: 'center',
            })
            allBrgyLayersRef.current.push(fillLayer)
          } else {
            // Unselected: dark desaturated overlay — darkens the map beneath
            const dimLayer = L.polygon(latlngs, {
              color: '#374151',
              weight: 1,
              opacity: 0.4,
              fillColor: '#1A1F2E',
              fillOpacity: 0.48,
              interactive: false,
            }).addTo(map)
            allBrgyLayersRef.current.push(dimLayer)
          }
        })
      })
    }

    // ── ASSIGNED DUMPSITE (Authoritative Origin & Final Return Base) ─────
    if (ds) {
      const dsIcon = L.divIcon({
        html: `<div style="position:relative;width:36px;height:36px;"><div style="background:#15803d;border:2.5px solid #ffffff;border-radius:50%;width:36px;height:36px;display:flex;align-items:center;justify-content:center;color:#ffffff;box-shadow:0 3px 10px rgba(21,128,61,.35);"><svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 20a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V8l-7 5V8l-7 5V4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z"/></svg></div></div>`,
        className: '', iconSize: [36, 36], iconAnchor: [18, 18],
      })
      const dm = L.marker([+ds.latitude, +ds.longitude], { icon: dsIcon }).addTo(map)
      dm.bindPopup(`<b>${ds.name}</b><br><span style="font-size:11px;color:#15803d;font-weight:700;">ASSIGNED DUMPSITE (START &amp; RETURN)</span>`)
      layersRef.current.push(dm)
    }

    // ── STOP markers ─────────────────────────────────────────────────────
    stops.forEach((stop, i) => {
      const isNullBarangay = stop.barangay_id === null;
      let borderColor = isNullBarangay ? '#DC2626' : '#16A34A';
      let textColor = isNullBarangay ? '#DC2626' : '#15803D';

      if (stop.is_hotspot) {
        if (stop.label?.includes('Watcher Spot')) {
          borderColor = '#2563eb';
          textColor = '#1d4ed8';
        } else {
          borderColor = '#f59e0b';
          textColor = '#d97706';
        }
      }

      const icon = L.divIcon({
        html: `<div style="background:#fff;border:2.5px solid ${borderColor};border-radius:50%;width:28px;height:28px;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:800;color:${textColor};font-family:system-ui,sans-serif;box-shadow:0 2px 8px rgba(0,0,0,.15);">${i + 1}</div>`,
        className: '', iconSize: [28, 28], iconAnchor: [14, 14],
      })
      const stopLat = Number(stop.lat)
      const stopLng = Number(stop.lng)
      const m = L.marker([stopLat, stopLng], { icon, draggable: !stop.is_hotspot }).addTo(map)
      const coordStr = (!isNaN(stopLat) && !isNaN(stopLng)) ? `${stopLat.toFixed(5)}, ${stopLng.toFixed(5)}` : ''
      m.bindPopup(`<b>Stop ${i + 1}${stop.label ? ': ' + stop.label : ''}</b><br><span style="font-size:11px;color:#6B7280;">${coordStr}</span>`)
      m.on('dragend', e => {
        const { lat, lng } = e.target.getLatLng()
        const detectedName = detectBarangay(lat, lng, barangayGeoRef.current)
        const b = barangaysRef.current.find(x => x.name === detectedName)
        const newBarangayId = b ? b.id : null
        setStops(p => p.map((s, idx) => idx === i ? { ...s, lat, lng, barangay_id: newBarangayId } : s))
      })
      layersRef.current.push(m)
    })

    // ── POTENTIAL HOTSPOTS (Not yet added) ───────────────────────────────
    if (hotspots && hotspots.length > 0 && selectedBarangays.length > 0) {
      const selectedBrgyObjs = barangays.filter(b => selectedBarangays.includes(b.id))
      const availableHotspots = hotspots.filter(h => {
        // Resolve true barangay from coordinates via geofence first, then fallback to db name
        const geoDetected = detectBarangay(Number(h.latitude), Number(h.longitude), barangayGeoRef.current)
        const effectiveName = geoDetected || h.barangay_name
        return selectedBrgyObjs.some(b => {
          if (!effectiveName) return false
          const n1 = b.name.toLowerCase().trim()
          const n2 = effectiveName.toLowerCase().trim()
          if (n1 === n2) return true
          if (n1 === 'kanlurang mayao' && n2 === 'mayao kanluran') return true
          if (n1 === 'mayao kanluran' && n2 === 'kanlurang mayao') return true
          return false
        })
      })

      availableHotspots.forEach(h => {
        // Skip if already added
        const isAdded = stops.some(s => Math.abs(Number(s.lat) - Number(h.latitude)) < 0.0001 && Math.abs(Number(s.lng) - Number(h.longitude)) < 0.0001)
        if (isAdded) return

        // Dashed circle marker
        const hIcon = L.divIcon({
          html: `<div style="border: 2.5px dashed #f59e0b; border-radius: 50%; width: 28px; height: 28px; box-sizing: border-box; background: rgba(245, 158, 11, 0.15); box-shadow: 0 0 10px rgba(245, 158, 11, 0.2);"></div>`,
          className: '', iconSize: [28, 28], iconAnchor: [14, 14],
        })
        const m = L.marker([parseFloat(h.latitude), parseFloat(h.longitude)], { icon: hIcon, interactive: false }).addTo(map)
        layersRef.current.push(m)
      })
    }

    // ── POTENTIAL WATCHER REPORTED SPOTS (Not yet added) ─────────────────────
    if (watcherSpots && watcherSpots.length > 0 && selectedBarangays.length > 0) {
      const selectedBrgyObjs = barangays.filter(b => selectedBarangays.includes(b.id))
      const availableWatcherSpots = watcherSpots.filter(ws => {
        const wsBrgyId = ws.barangay ?? ws.barangay_id
        const geoDetected = detectBarangay(Number(ws.latitude), Number(ws.longitude), barangayGeoRef.current)
        const effectiveName = geoDetected || ws.barangay_name
        return selectedBrgyObjs.some(b => {
          if (wsBrgyId && String(wsBrgyId) === String(b.id)) return true
          if (!effectiveName) return false
          const n1 = b.name.toLowerCase().trim()
          const n2 = effectiveName.toLowerCase().trim()
          if (n1 === n2) return true
          if (n1 === 'kanlurang mayao' && n2 === 'mayao kanluran') return true
          if (n1 === 'mayao kanluran' && n2 === 'kanlurang mayao') return true
          return false
        })
      })

      availableWatcherSpots.forEach(ws => {
        const isAdded = stops.some(s => Math.abs(Number(s.lat) - Number(ws.latitude)) < 0.0001 && Math.abs(Number(s.lng) - Number(ws.longitude)) < 0.0001)
        if (isAdded) return

        // Blue dotted circle marker for Watcher Reported Spot
        const wsIcon = L.divIcon({
          html: `<div style="border: 2.5px dotted #2563eb; border-radius: 50%; width: 28px; height: 28px; box-sizing: border-box; background: rgba(37, 99, 235, 0.15); box-shadow: 0 0 10px rgba(37, 99, 235, 0.3); display:flex; align-items:center; justify-content:center; color:#1d4ed8; font-size:10px; font-weight:800;">W${ws.report_count || 1}</div>`,
          className: '', iconSize: [28, 28], iconAnchor: [14, 14],
        })
        const m = L.marker([parseFloat(ws.latitude), parseFloat(ws.longitude)], { icon: wsIcon, interactive: false }).addTo(map)
        layersRef.current.push(m)
      })
    }

    // ── ROUTE polyline (Closed loop: Assigned Dumpsite -> Stops -> Same Assigned Dumpsite) ──
    if (orsData?.geometry) {
      const pts = decodePolyline(orsData.geometry)
      const tc = selectedTruck ? getTruckColor(selectedTruck.id) : { color: '#16A34A' }
      const w = routeWeights(map.getZoom())

      const layers = []
      const waypoints = orsData.way_points || [0, pts.length - 1]

      for (let i = 0; i < waypoints.length - 1; i++) {
        const startIdx = waypoints[i]
        const endIdx = waypoints[i + 1]
        const segmentPts = pts.slice(startIdx, endIdx + 1)

        layers.push(L.polyline(segmentPts, { color: shade(tc.color), weight: w.casing, opacity: 1, lineCap: 'butt', lineJoin: 'round', interactive: false }))
        layers.push(L.polyline(segmentPts, { color: tc.color, weight: w.fill, opacity: 1, lineCap: 'round', lineJoin: 'round', interactive: false }))
      }

      const fg = L.featureGroup(layers).addTo(map)
      orsRouteLayer.current = fg
      if (step >= 2 && (!prevGeometryRef.current || prevGeometryRef.current !== orsData.geometry)) {
        map.fitBounds(fg.getBounds(), { padding: [48, 48] })
        prevGeometryRef.current = orsData.geometry
      }
    } else if (stops.length > 0 && ds) {
      const { closedLoopPoints } = buildClosedLoopWaypoints({ dumpsite: ds, stops })
      const ptsKey = closedLoopPoints.map(p => `${p.lat},${p.lng}`).join('|')
      const line = L.polyline(closedLoopPoints.map(p => [p.lat, p.lng]), { color: '#16A34A', weight: 3, opacity: 0.35, dashArray: '8,6' }).addTo(map)
      layersRef.current.push(line)
      if (step >= 2 && prevGeometryRef.current !== ptsKey) {
        map.fitBounds(line.getBounds(), { padding: [48, 48] })
        prevGeometryRef.current = ptsKey
      }
    }
  }, [stops, dumpsite, mapReady, step, activeTab, orsData, selectedBarangays, barangayGeo, barangays, selectedTruck, hotspots, watcherSpots])

  useEffect(() => { if (!mapInst.current) return; mapInst.current.getContainer().style.cursor = addMode ? 'crosshair' : '' }, [addMode])


  function removeStop(i) { setStops(prev => prev.filter((_, idx) => idx !== i)) }

  const scheduleConflicts = useMemo(() => {
    if (step < 1) return []
    return detectConflicts(
      { truck, driver, days, start_time: time, end_time: endTime, editId },
      safeSchedules
    )
  }, [step, truck, driver, days, time, endTime, editId, safeSchedules])

  function canNext() {
    if (step === 0) return Boolean(truck && driver && selectedBarangays.length > 0)
    if (step === 1) return Boolean(days.length > 0 && time && endTime && time < endTime && scheduleConflicts.length === 0)
    if (step === 2) return Boolean(dumpsite && selectedDumpsite)
    if (step === 3) return Boolean(dumpsite && selectedDumpsite && stops.length > 0)
    return true
  }
  function handleCancel() {
    prevGeometryRef.current = null
    setStep(0); setEditId(null); setTruck(''); setDriver(''); setSelectedBarangays([]); setDays([])
    setStops([]); setDumpsite(''); setSaved(false); setOrsData(null); setRouteContract(null); setAddMode(false)
    setActiveTab('list')
  }
  async function handleSave() {
    const readiness = validateScheduleReadinessForSave({
      truck,
      driver,
      selectedBarangays,
      days,
      startTime: time,
      endTime,
      dumpsite: selectedDumpsite,
      stops,
    })
    if (!readiness.isValid) {
      if (readiness.errors.includes('missing_dumpsite')) {
        showToast('Select an Assigned Dumpsite before saving this route.')
      } else if (readiness.errors.includes('missing_stops')) {
        showToast('Add at least one collection stop before saving this route.')
      } else {
        showToast('Complete all required route fields before saving.')
      }
      return
    }

    try {
      let activeContract = routeContract
      if (!activeContract || activeContract.route_signature !== currentInputSignature) {
        activeContract = await runRouteOptimization({ applyOrder: false })
      }
      const { waypoints } = buildClosedLoopWaypoints({
        dumpsite: selectedDumpsite,
        stops,
      })

      const payload = {
        truck: truck || null,
        driver: driver || null,
        dumpsite: Number(dumpsite),
        barangays: selectedBarangays,
        days: [...new Set(days.map(d => String(d).trim().slice(0, 3)))].join(', '),
        start_time: time,
        end_time: endTime,
        waypoints,
        route_geometry: activeContract?.route_geometry || orsData?.geometry || '',
        route_distance_m:
          activeContract?.route_distance_m ??
          (orsData?.summary?.distance != null ? Math.round(orsData.summary.distance) : null),
        route_duration_s:
          activeContract?.route_duration_s ??
          (orsData?.summary?.duration != null ? Math.round(orsData.summary.duration) : null),
        route_signature: activeContract?.route_signature || currentInputSignature,
        route_optimized_at: activeContract?.route_optimized_at || new Date().toISOString(),
      }
      const msg = `Route ${editId ? 'updated' : 'saved'}!`

      if (editId) await updateCollectionSchedule(editId, payload)
      else await createCollectionSchedule(payload)

      await refreshTrucks()
      await refreshDrivers()

      setSaved(true)
      showToast(msg)
      setTimeout(() => {
        setStep(0); setEditId(null); setTruck(''); setDriver('')
        setSelectedBarangays([]); setDays([]); setStops([])
        setDumpsite(''); setSaved(false); setRouteContract(null)
        setOrsData(null); setActiveTab('list')
      }, 2000)
    } catch (err) {
      const detail = err.response?.data
      const errorMsg = typeof detail === 'object'
        ? Object.entries(detail)
          .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
          .join(' | ')
        : String(detail || 'Unknown error')
      showToast(`Save failed: ${errorMsg}`)
      console.error('Save error:', err.response?.status, detail)
    }
  }

  function handleEdit(s) {
    setActiveTab('builder')
    setStep(2) // Confirm Dumpsite first before editing stops
    setEditId(s.id)
    prevGeometryRef.current = null
    setTruck(s.truck ? String(s.truck) : '')
    setDriver(s.driver ? String(s.driver) : '')
    setSelectedBarangays(s.barangays || [])
    const FULL = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
    setDays(s.days
      ? [...new Set(s.days.split(',').map(t =>
        FULL.find(f => f.slice(0, 3).toLowerCase() === t.trim().slice(0, 3).toLowerCase())
      ).filter(Boolean))]
      : [])
    setTime(s.start_time ? s.start_time.slice(0, 5) : '06:00')
    setEndTime(s.end_time ? s.end_time.slice(0, 5) : '14:00')
    setDumpsite(s.dumpsite ? String(s.dumpsite) : '')

    const parsedStops = resolveScheduleStops(s)
    setStops(parsedStops)
    if (s.route_geometry) {
      setRouteContract({
        route_geometry: s.route_geometry,
        route_distance_m: s.route_distance_m ?? null,
        route_duration_s: s.route_duration_s ?? null,
        route_signature: s.route_signature || '',
        route_optimized_at: s.route_optimized_at || null,
      })
      setOrsData({
        geometry: s.route_geometry,
        summary: {
          distance: s.route_distance_m ?? 0,
          duration: s.route_duration_s ?? 0,
        },
      })
    } else {
      setRouteContract(null)
      setOrsData(null)
    }
    setTimeout(() => { try { mapInst.current?.invalidateSize() } catch { } }, 300)
  }

  function undoDelete(id, item) {
    const t = pendingDeletesRef.current[id]
    if (t) { clearTimeout(t); delete pendingDeletesRef.current[id]; setSchedules(p => [item, ...p]); showToast('Undone') }
  }
  function handleDelete(s) {
    setSchedules(p => p.filter(x => x.id !== s.id))
    setToast(
      <span style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
        Route deleted
        <button onClick={() => undoDelete(s.id, s)} style={{ background: 'rgba(217,119,6,0.1)', color: '#D97706', border: '1px solid rgba(217,119,6,0.25)', padding: '3px 10px', borderRadius: 6, fontWeight: 700, cursor: 'pointer', fontSize: 12 }}>Undo</button>
      </span>
    )
    setTimeout(() => setToast(null), 5000)
    const t = setTimeout(async () => { try { await api.delete(`/api/driver/collection-schedules/${s.id}/`) } catch { showToast('Server delete failed') } delete pendingDeletesRef.current[s.id] }, 5000)
    pendingDeletesRef.current[s.id] = t
  }
  const handleCreateEvent = async (e) => {
    e.preventDefault()
    try { await api.post('/api/driver/calendar-events/', newEvent); showToast('Event created!'); setShowEventModal(false); setNewEvent({ title: '', date: '', location: '', assigned_to: '' }); fetchCalendarEvents() }
    catch { showToast('Failed to create event') }
  }
  function openCalDayModal(d, dateStr, cellDayName, daySched, dayEvts) {
    const today = new Date()
    const label = `${today.toLocaleString('default', { month: 'long' })} ${d}, ${today.getFullYear()}`
    setCalDayModal({ d, dateStr, cellDayName, label, routes: daySched, events: dayEvts })
  }

  const orsStats = orsData?.summary ? { distKm: (orsData.summary.distance / 1000).toFixed(1), durationMin: Math.round(orsData.summary.duration / 60) } : null

  // ── Calendar helpers ─────────────────────────────────────────────────────

  const calNavPrev = () => { if (calMonth === 0) { setCalMonth(11); setCalYear(y => y - 1) } else { setCalMonth(m => m - 1) } }
  const calNavNext = () => { if (calMonth === 11) { setCalMonth(0); setCalYear(y => y + 1) } else { setCalMonth(m => m + 1) } }

  const renderCalendar = () => {
    const today = new Date()
    const cm = calMonth, cy = calYear
    const isCurrentMonth = today.getMonth() === cm && today.getFullYear() === cy
    const dim = new Date(cy, cm + 1, 0).getDate(); const fdom = new Date(cy, cm, 1).getDay()
    const cells = []; for (let i = 0; i < fdom; i++) cells.push(null); for (let i = 1; i <= dim; i++) cells.push(i)
    const dayFull = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
    const dayShort = ['S', 'M', 'T', 'W', 'T', 'F', 'S']
    const dayAbbr = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    const monthLabel = new Date(cy, cm, 1).toLocaleString('default', { month: 'long', year: 'numeric' })

    // Unique trucks in schedule list
    const uniqueTrucks = []
    const seenTruck = new Set()
    safeSchedules.forEach(s => {
      if (!seenTruck.has(String(s.truck))) {
        seenTruck.add(String(s.truck))
        uniqueTrucks.push({ id: s.truck, plate: s.truck_plate || `Truck ${s.truck}`, colorIdx: getTruckColorIdx(s.truck) })
      }
    })

    return (
      <div className="cal-wrapper">
        {/* Header */}
        <div className="cal-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <button className="cal-nav-btn" onClick={calNavPrev}>‹</button>
              <button className="cal-nav-btn" onClick={calNavNext}>›</button>
            </div>
            <span className="cal-month-label">{monthLabel}</span>
            {!isCurrentMonth && (
              <button onClick={() => { setCalMonth(today.getMonth()); setCalYear(today.getFullYear()) }}
                style={{ fontSize: 10, fontWeight: 700, color: 'var(--accent)', background: 'var(--accent-light)', border: '1px solid rgba(22,163,74,.2)', borderRadius: 20, padding: '2px 9px', cursor: 'pointer' }}>
                Today
              </button>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12, cursor: 'pointer', color: 'var(--text-muted)', userSelect: 'none' }}>
              <input type="checkbox" checked={showSchedulesOnCalendar} onChange={e => setShowSchedulesOnCalendar(e.target.checked)} style={{ accentColor: 'var(--accent)', width: 13, height: 13 }} />
              Show routes
            </label>
          </div>
        </div>

        {/* Day-of-week headers */}
        <div className="cal-day-header">
          {dayAbbr.map((d, i) => (
            <div key={d} className="cal-day-header-cell">
              <span className="full">{d}</span>
              <span className="short">{dayShort[i]}</span>
            </div>
          ))}
        </div>

        {/* Grid */}
        <div className="cal-grid">
          {cells.map((d, cellIdx) => {
            if (!d) return <div key={cellIdx} className="cal-cell empty" />
            const isToday = isCurrentMonth && d === today.getDate()
            const cellDayName = dayFull[new Date(cy, cm, d).getDay()]
            const dateStr = `${cy}-${String(cm + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`
            const daySched = showSchedulesOnCalendar
              ? safeSchedules.filter(s => {
                const dayMatch = s.days?.toLowerCase().includes(cellDayName.slice(0, 3).toLowerCase())
                const truckMatch = calTruckFilter === null || String(s.truck) === String(calTruckFilter)
                return dayMatch && truckMatch
              })
              : []
            const dayEvts = safeCalendarEvents.filter(e => e.date === dateStr)
            const total = daySched.length + dayEvts.length

            const cellStyle = dayEvts.length > 0 ? { background: '#FFFBEB', borderColor: '#FDE68A' } : {}

            return (
              <div
                key={cellIdx}
                className={`cal-cell${isToday ? ' today' : ''}`}
                style={cellStyle}
                onClick={() => openCalDayModal(d, dateStr, cellDayName, daySched, dayEvts)}
              >
                {/* Date row */}
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 5 }}>
                  <span className="cal-date-num">{d}</span>
                  {total > 0 && <span className="cal-count">{total}</span>}
                </div>

                {/* Event chips (hidden on mobile → dots shown instead) */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                  {daySched.slice(0, 2).map(s => {
                    const ci = getTruckColorIdx(s.truck)
                    const tc = TRUCK_COLORS[ci]
                    return (
                      <div key={'s' + s.id} className="cal-event-chip"
                        style={{ background: tc.bg, borderLeftColor: tc.color, color: tc.color }}>
                        <IcoTruck size={7} color={tc.color} />
                        <span>{s.barangay_names || s.truck_plate}</span>
                      </div>
                    )
                  })}
                  {dayEvts.slice(0, 1).map(ev => (
                    <div key={'e' + ev.id} className="cal-event-chip event-type">
                      <IcoCal size={7} color="#D97706" />
                      <span>{ev.title}</span>
                    </div>
                  ))}
                  {total > 3 && <span className="cal-more-link">+{total - 3} more</span>}
                </div>

                {/* Dots (mobile only) */}
                <div className="cal-dots-row">
                  {daySched.map(s => {
                    const tc = TRUCK_COLORS[getTruckColorIdx(s.truck)]
                    return <div key={'dot' + s.id} className="cal-dot-sm" style={{ background: tc.color }} />
                  })}
                  {dayEvts.map(ev => <div key={'dot' + ev.id} className="cal-dot-sm" style={{ background: '#D97706' }} />)}
                </div>
              </div>
            )
          })}
        </div>

        {/* Truck legend + filter */}
        <div className="cal-legend">
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginRight: 4 }}>
            <IcoLayers size={13} color="var(--text-muted)" />
            <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '.06em' }}>Filter</span>
          </div>

          {/* All trucks */}
          <button
            className={`cal-legend-item${calTruckFilter === null ? ' active' : ''}`}
            style={calTruckFilter === null ? { borderColor: 'var(--accent)', color: 'var(--accent)' } : {}}
            onClick={() => setCalTruckFilter(null)}
          >
            <div className="cal-legend-dot" style={{ background: 'var(--accent)' }} />
            All routes
          </button>

          {/* Per-truck */}
          {uniqueTrucks.map(t => {
            const tc = TRUCK_COLORS[t.colorIdx]
            const isActive = String(calTruckFilter) === String(t.id)
            return (
              <button key={t.id}
                className={`cal-legend-item${isActive ? ' active' : ''}`}
                style={isActive ? { borderColor: tc.color, color: tc.color } : { color: tc.color }}
                onClick={() => setCalTruckFilter(isActive ? null : t.id)}
              >
                <div className="cal-legend-dot" style={{ background: tc.color }} />
                {t.plate}
              </button>
            )
          })}

          {/* Calendar events */}
          <button className="cal-legend-item" style={{ color: '#D97706', borderColor: 'transparent' }}>
            <div className="cal-legend-dot" style={{ background: '#D97706' }} />
            Events
          </button>

          <span style={{ marginLeft: 'auto', fontSize: 11, color: 'var(--text-light)', display: 'flex', alignItems: 'center', gap: 4 }}>
            <IcoPin size={11} color="var(--text-light)" /> Tap a date for details
          </span>
        </div>
      </div>
    )
  }

  // ── Styles (Meta Business Suite Aesthetic) ────────────────────────────────
  const css = `
    @keyframes rbFadeUp  { from { opacity:0; transform:translateY(4px) } to { opacity:1; transform:translateY(0) } }
    @keyframes rbModalIn { from { opacity:0; transform:scale(.98) translateY(4px) } to { opacity:1; transform:scale(1) translateY(0) } }
    @keyframes rbSpin    { to { transform:rotate(360deg) } }
    @keyframes rbToastIn { from { opacity:0; transform:translateX(-50%) translateY(-10px) } to { opacity:1; transform:translateX(-50%) translateY(0) } }

    /* ── Page layout ── */
    .rb-page { height: calc(100vh - 60px); display: flex; flex-direction: column; overflow: hidden; background: #f0f2f5; font-family: var(--font-body); }

    /* ── Tabs (Segmented Control) ── */
    .rb-tabs { display:flex; background:#e4e6eb; padding:3px; border-radius:8px; gap:2px; border:none; overflow-x:auto; scrollbar-width:none; }
    .rb-tabs::-webkit-scrollbar { display:none; }
    .rb-tab { padding:6px 14px; border-radius:6px; border:none; font-size:12px; font-weight:600; cursor:pointer; transition:all .14s; white-space:nowrap; font-family:var(--font-body); }
    .rb-tab.active { background:#ffffff; color:#1c1e21; box-shadow:0 1px 2px rgba(0,0,0,0.08); font-weight:700; }
    .rb-tab:not(.active) { background:transparent; color:#65676b; }
    .rb-tab:not(.active):hover { color:#1c1e21; background:rgba(0,0,0,0.04); }

    /* ── Stepper ── */
    .rb-stepper { display:flex; align-items:center; gap:0; background:#ffffff; border:1px solid #e4e6eb; border-radius:8px; padding:10px 16px; box-shadow:0 1px 2px rgba(0,0,0,0.04); overflow-x:auto; scrollbar-width:none; }
    .rb-stepper::-webkit-scrollbar { display:none; }
    .rb-step { display:flex; flex-direction:column; align-items:center; gap:4px; cursor:pointer; flex-shrink:0; }
    .rb-step-dot { width:24px; height:24px; border-radius:50%; display:flex; align-items:center; justify-content:center; font-size:10px; font-weight:700; transition:all .15s; border:1.5px solid; }
    .rb-step-dot.done    { background:#16a34a; border-color:#16a34a; color:#fff; }
    .rb-step-dot.active  { background:#fff; border-color:#16a34a; color:#16a34a; box-shadow:0 0 0 3px rgba(22,163,74,.12); }
    .rb-step-dot.pending { background:#f0f2f5; border-color:#ced0d4; color:#65676b; }
    .rb-step-label { font-size:9px; font-weight:700; letter-spacing:.05em; text-transform:uppercase; white-space:nowrap; }
    .rb-step-conn { height:2px; width:24px; margin:0 4px; margin-bottom:12px; flex-shrink:0; border-radius:1px; transition:background .2s; }

    /* ── Builder grid ── */
    .rb-builder-grid { display:flex; flex:1; min-height:0; overflow:hidden; position:relative; }
    .rb-map-wrap { flex:1; height:100%; position:relative; min-width:0; background:#e4e6eb; }
    .rb-map-toggle { display:none; }

    /* ── Panel card ── */
    .rb-panel { background:#ffffff; border:none; padding:0; animation:rbFadeUp .18s; }
    .rb-panel-title { font-family:var(--font-head); font-size:15px; font-weight:700; color:#1c1e21; margin:0 0 2px; }
    .rb-panel-sub   { font-size:12px; color:#65676b; margin:0 0 16px; }

    /* ── Form ── */
    .rb-label { display:block; font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:.05em; color:#65676b; margin-bottom:5px; }
    .rb-input, .rb-select { width:100%; height:36px; background:#ffffff; border:1px solid #ced0d4; border-radius:6px; padding:0 12px; font-size:13px; color:#1c1e21; transition:border-color .14s,box-shadow .14s; outline:none; box-sizing:border-box; font-family:var(--font-body); }
    .rb-input:focus, .rb-select:focus { border-color:#16a34a; box-shadow:0 0 0 2px rgba(22,163,74,.15); }
    .rb-input::placeholder { color:#8a8d91; }
    .rb-select option { background:#fff; color:#1c1e21; }

    /* ── Chip ── */
    .rb-chip { display:inline-flex; align-items:center; gap:5px; background:#e7f5eb; color:#15803d; border:1px solid #bbf7d0; border-radius:4px; padding:3px 8px; font-size:11px; font-weight:700; white-space:nowrap; }
    .rb-chip-x { cursor:pointer; opacity:.7; font-size:14px; line-height:1; padding:0 2px; transition:opacity .1s; }
    .rb-chip-x:hover { opacity:1; }

    /* ── Day pills ── */
    .rb-day-pill { padding:5px 12px; border-radius:6px; border:1px solid #ced0d4; font-size:12px; font-weight:600; cursor:pointer; transition:all .13s; background:#ffffff; color:#65676b; font-family:var(--font-body); }
    .rb-day-pill.on { background:#e7f5eb; border-color:#16a34a; color:#15803d; font-weight:700; }
    .rb-day-pill:hover:not(.on) { border-color:#8a8d91; color:#1c1e21; background:#f0f2f5; }

    /* ── Stat tiles ── */
    .rb-stat { flex:1; background:#f8fafc; border-radius:6px; padding:10px 12px; text-align:center; border:1px solid #e2e8f0; }
    .rb-stat-val { font-size:15px; font-weight:700; color:#16a34a; }
    .rb-stat-lbl { font-size:10px; color:#65676b; margin-top:2px; text-transform:uppercase; letter-spacing:.05em; font-weight:600; }

    /* ── Stop row ── */
    .rb-stop-row { display:flex; align-items:center; gap:8px; padding:8px 0; border-bottom:1px solid #e4e6eb; }
    .rb-stop-num { width:24px; height:24px; border-radius:50%; background:#ffffff; border:1.5px solid #16a34a; display:flex; align-items:center; justify-content:center; font-size:10px; font-weight:700; color:#16a34a; flex-shrink:0; }

    /* ── Dumpsite card ── */
    .rb-ds-card { border-radius:8px; padding:12px 14px; margin-bottom:8px; display:flex; align-items:center; gap:12px; cursor:pointer; transition:all .13s; border:1px solid #e4e6eb; background:#ffffff; }
    .rb-ds-card:hover { border-color:#16a34a; background:#f0fdf4; }
    .rb-ds-card.sel { border-color:#16a34a; background:#f0fdf4; }

    /* ── Buttons ── */
    .rb-btn-primary { background:#16a34a; color:#fff; border:none; border-radius:6px; padding:8px 16px; height:36px; font-size:13px; font-weight:600; cursor:pointer; transition:all .14s; display:inline-flex; align-items:center; justify-content:center; gap:6px; font-family:var(--font-body); }
    .rb-btn-primary:hover { background:#15803d; }
    .rb-btn-primary:active { transform:scale(.98); }
    .rb-btn-primary:disabled { opacity:.45; cursor:not-allowed; transform:none; }
    .rb-btn-ghost { background:#ffffff; color:#1c1e21; border:1px solid #ced0d4; border-radius:6px; padding:8px 16px; height:36px; font-size:13px; font-weight:600; cursor:pointer; transition:all .14s; display:inline-flex; align-items:center; justify-content:center; gap:6px; font-family:var(--font-body); }
    .rb-btn-ghost:hover { background:#f0f2f5; border-color:#8a8d91; }
    .rb-btn-sm { padding:4px 10px; font-size:12px; height:28px; border-radius:6px; }
    .rb-btn-edit  { background:#ffffff; color:#1877f2; border:1px solid #ced0d4; border-radius:6px; padding:4px 10px; font-size:12px; font-weight:600; cursor:pointer; transition:all .13s; display:inline-flex; align-items:center; gap:5px; font-family:var(--font-body); }
    .rb-btn-edit:hover { background:#f0f2f5; border-color:#1877f2; }
    .rb-btn-del   { background:#ffffff; color:#dc2626; border:1px solid #ced0d4; border-radius:6px; padding:4px 10px; font-size:12px; font-weight:600; cursor:pointer; transition:all .13s; display:inline-flex; align-items:center; gap:5px; font-family:var(--font-body); }
    .rb-btn-del:hover { background:#fef2f2; border-color:#dc2626; }

    /* ── Table ── */
    .rb-tbl-row  { display:flex; flex-direction:column; gap:12px; padding:16px 20px; border-bottom:1px solid #e4e6eb; background:#ffffff; transition:background .12s; }
    .rb-tbl-row:last-child { border-bottom:none; }
    .rb-tbl-row:hover { background:#f8fafc; }

    /* ── Badge tiny ── */
    .rb-badge { font-size:10px; font-weight:700; background:#e7f5eb; color:#15803d; border:1px solid #bbf7d0; border-radius:4px; padding:2px 6px; }

    /* ── Dropdown ── */
    .rb-dropdown { position:absolute; top:calc(100% + 4px); left:0; right:0; z-index:800; background:#ffffff; border:1px solid #e4e6eb; border-radius:6px; max-height:200px; overflow-y:auto; box-shadow:0 4px 16px rgba(0,0,0,0.1); }
    .rb-dropdown-item { display:flex; align-items:center; gap:10px; padding:8px 12px; cursor:pointer; font-size:12px; font-weight:500; color:#1c1e21; transition:background .1s; }
    .rb-dropdown-item:hover { background:#f0f2f5; }
    .rb-dropdown-item.on { background:#e7f5eb; color:#15803d; font-weight:700; }

    /* ── Map overlays ── */
    .rb-map-legend { position:absolute; bottom:14px; left:14px; z-index:400; background:rgba(255,255,255,.96); backdrop-filter:blur(6px); border-radius:6px; padding:8px 12px; border:1px solid #e4e6eb; font-size:11px; color:#65676b; box-shadow:0 1px 3px rgba(0,0,0,0.06); }
    .rb-ors-pill { display:inline-flex; align-items:center; gap:5px; position:absolute; top:12px; right:52px; z-index:400; background:rgba(255,255,255,.96); backdrop-filter:blur(4px); border-radius:6px; padding:4px 10px; font-size:11px; font-weight:600; letter-spacing:.02em; border:1px solid #e4e6eb; box-shadow:0 1px 3px rgba(0,0,0,0.06); color:#65676b; }
    .rb-add-btn { position:absolute; top:12px; left:12px; z-index:400; border-radius:6px; padding:6px 12px; font-weight:600; font-size:12px; cursor:pointer; transition:all .13s; border:1px solid; font-family:var(--font-body); }

    /* ── Toast ── */
    .rb-toast { position:fixed; top:70px; left:50%; transform:translateX(-50%); background:#ffffff; color:#1c1e21; padding:10px 18px; border-radius:6px; z-index:9999; font-size:13px; font-weight:600; border:1px solid #e4e6eb; border-left:4px solid #16a34a; white-space:nowrap; animation:rbToastIn .2s; box-shadow:0 4px 16px rgba(0,0,0,0.1); }

    /* ── Info row ── */
    .rb-info-row { display:flex; justify-content:space-between; padding:7px 0; border-bottom:1px solid #e4e6eb; gap:8px; }

    /* ── Alerts ── */
    .rb-alert-badge { display:inline-flex; align-items:center; gap:5px; background:#fffbeb; color:#b45309; border:1px solid #fde68a; border-radius:4px; padding:2px 6px; font-size:10px; font-weight:700; }
    .rb-alert-dot { width:6px; height:6px; border-radius:50%; background:#d97706; animation:rbPulseAlert 2s infinite ease-in-out; }
    @keyframes rbPulseAlert { 0%, 100% { opacity: 1; transform: scale(1); } 50% { opacity: 0.4; transform: scale(1.3); } }
    .rb-info-key { font-size:11px; color:#65676b; font-weight:700; text-transform:uppercase; letter-spacing:.05em; flex-shrink:0; }
    .rb-info-val { font-size:12px; font-weight:600; color:#1c1e21; text-align:right; }

    /* ── Autofill badge ── */
    .rb-autofill { display:inline-flex; align-items:center; gap:5px; background:#e7f5eb; color:#15803d; border:1px solid #bbf7d0; border-radius:4px; padding:2px 6px; font-size:10px; font-weight:700; animation:rbFadeUp .18s; }

    /* ── Spinner ── */
    .rb-spinner { width:12px; height:12px; border-radius:50%; border:2px solid #e4e6eb; border-top-color:#16a34a; animation:rbSpin .75s linear infinite; flex-shrink:0; }

    /* ── Modal overlay ── */
    .rb-modal-ov { position:fixed; inset:0; background:rgba(0,0,0,.4); z-index:9998; display:flex; align-items:center; justify-content:center; padding:16px; backdrop-filter:blur(2px); }
    .rb-modal    { background:#ffffff; border:1px solid #e4e6eb; border-radius:8px; padding:24px; width:100%; max-width:440px; max-height:85vh; overflow-y:auto; animation:rbModalIn .18s; box-shadow:0 4px 24px rgba(0,0,0,0.15); }
    .rb-modal::-webkit-scrollbar { width:4px; }
    .rb-modal::-webkit-scrollbar-thumb { background:#ced0d4; border-radius:2px; }

    /* ── Geofence notice ── */
    .rb-geo-notice { display:flex; align-items:center; gap:8px; padding:8px 12px; background:#f0fdf4; border:1px solid #bbf7d0; border-radius:6px; font-size:11px; color:#15803d; }

    /* ── Empty state ── */
    .rb-empty { padding:56px 24px; text-align:center; background:#ffffff; }
    .rb-empty-title { font-size:14px; font-weight:700; color:#65676b; margin:12px 0 4px; }
    .rb-empty-sub   { font-size:12px; color:#8a8d91; }

    /* ── Mobile list ── */
    .rb-list-desktop { display:block; }
    .rb-list-mobile  { display:none; }

    /* ── Review path ── */
    .rb-path { background:#f8fafc; border-radius:6px; padding:12px 14px; font-size:12px; color:#65676b; line-height:1.8; border:1px solid #e2e8f0; }

    /* ── Checkbox ── */
    .rb-check { display:flex; align-items:center; gap:7px; cursor:pointer; user-select:none; font-size:12px; color:#65676b; }
    .rb-check input { accent-color:#16a34a; width:14px; height:14px; cursor:pointer; }

    /* ── Cal day header responsive ── */
    .cal-day-header-cell .short { display:none; }
    .cal-day-header-cell .full  { display:inline; }

    /* ── Calendar wrapper ── */
    .cal-wrapper { background:#ffffff; border:1px solid #e4e6eb; border-radius:8px; overflow:hidden; box-shadow:0 1px 2px rgba(0,0,0,0.04); }

    /* ── Calendar header ── */
    .cal-header { display:flex; justify-content:space-between; align-items:center; padding:14px 18px; border-bottom:1px solid #e4e6eb; gap:10px; flex-wrap:wrap; background:#ffffff; }
    .cal-month-label { font-family:var(--font-head); font-size:16px; font-weight:700; color:#1c1e21; }
    .cal-nav-btn { width:32px; height:32px; border-radius:6px; border:1px solid #ced0d4; background:#ffffff; color:#1c1e21; font-size:15px; cursor:pointer; display:flex; align-items:center; justify-content:center; transition:all .12s; }
    .cal-nav-btn:hover { background:#f0f2f5; border-color:#8a8d91; }

    /* ── Calendar day-of-week header ── */
    .cal-day-header { display:grid; grid-template-columns:repeat(7,1fr); border-bottom:1px solid #e4e6eb; background:#f8fafc; }
    .cal-day-header-cell { text-align:center; padding:9px 4px; font-size:11px; font-weight:700; text-transform:uppercase; letter-spacing:.06em; color:#65676b; }

    /* ── Calendar grid ── */
    .cal-grid { display:grid; grid-template-columns:repeat(7,1fr); }
    .cal-cell { min-height:88px; padding:7px 6px 5px; border-right:1px solid #e4e6eb; border-bottom:1px solid #e4e6eb; cursor:pointer; transition:background .12s; position:relative; background:#ffffff; }
    .cal-cell:nth-child(7n) { border-right:none; }
    .cal-cell.empty { background:#f8fafc; cursor:default; }
    .cal-cell:hover:not(.empty) { background:#f0fdf4; }
    .cal-cell.today { background:#f0fdf4; }
    .cal-cell.today .cal-date-num { background:#16a34a; color:#fff; }

    /* ── Date number badge ── */
    .cal-date-num { display:inline-flex; align-items:center; justify-content:center; width:22px; height:22px; border-radius:50%; font-size:12px; font-weight:700; color:#1c1e21; }

    /* ── Event count badge ── */
    .cal-count { font-size:10px; font-weight:700; background:#16a34a; color:#fff; border-radius:4px; padding:1px 5px; line-height:1.4; }

    /* ── Event chips ── */
    .cal-event-chip { display:flex; align-items:center; gap:3px; font-size:10px; font-weight:700; border-radius:4px; padding:2px 6px; border-left:3px solid; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; max-width:100%; }
    .cal-event-chip.event-type { background:#fef3c7; border-left-color:#d97706; color:#92400e; }
    .cal-more-link { font-size:10px; font-weight:700; color:#65676b; padding-left:2px; }

    /* ── Mobile dots ── */
    .cal-dots-row { display:none; flex-wrap:wrap; gap:3px; margin-top:4px; }
    .cal-dot-sm { width:5px; height:5px; border-radius:50%; }

    /* ── Legend ── */
    .cal-legend { display:flex; align-items:center; flex-wrap:wrap; gap:6px; padding:10px 16px; border-top:1px solid #e4e6eb; background:#f8fafc; }
    .cal-legend-item { display:inline-flex; align-items:center; gap:5px; font-size:11px; font-weight:600; color:#65676b; background:#ffffff; border:1px solid #ced0d4; border-radius:4px; padding:3px 8px; cursor:pointer; transition:all .12s; }
    .cal-legend-item:hover { border-color:#8a8d91; color:#1c1e21; }
    .cal-legend-item.active { border-color:#16a34a; color:#15803d; font-weight:700; }
    .cal-legend-dot { width:7px; height:7px; border-radius:50%; flex-shrink:0; }

    @media (max-width:900px) {
      .rb-builder-grid { grid-template-columns:1fr; }
      .rb-map-wrap { height:300px; display:none; }
      .rb-map-wrap.vis { display:block; }
      .rb-map-toggle { display:flex; width:100%; align-items:center; justify-content:center; gap:8px; padding:10px; margin-bottom:12px; border-radius:6px; border:1px solid #ced0d4; background:#ffffff; font-size:13px; font-weight:600; color:#1c1e21; cursor:pointer; }
      .rb-step-label { display:none; }
      .rb-step-conn { width:16px !important; }
      .cal-cell { min-height:60px; }
      .cal-event-chip { display:none; }
      .cal-dots-row { display:flex; }
    }
    @media (max-width:680px) {
      .rb-list-desktop { display:none !important; }
      .rb-list-mobile  { display:flex !important; }
    }
    @media (max-width:480px) {
      .cal-day-header-cell .short { display:inline; }
      .cal-day-header-cell .full  { display:none; }
      .cal-cell { min-height:48px; padding:4px 3px; }
      .cal-date-num { width:18px; height:18px; font-size:10px; }
    }
  `

  return (
    <DashboardLayout>
      <style>{css}</style>

      {/* Toast */}
      {toast && <div className="rb-toast">{toast}</div>}

      <div className="rb-page">

        {/* ── Top Slim Header Toolbar ── */}
        <div style={{
          height: 56,
          background: '#ffffff',
          borderBottom: '1px solid #e4e6eb',
          padding: '0 20px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexShrink: 0,
          zIndex: 10,
          gap: 16
        }}>
          {/* Left: Title & Role */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div style={{ width: 32, height: 32, borderRadius: 6, background: '#e7f5eb', color: '#15803d', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
              <IcoTruck size={17} color="#15803d" />
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <h1 style={{ fontSize: 16, fontWeight: 700, margin: 0, color: '#1c1e21', whiteSpace: 'nowrap' }}>Route Management</h1>
              <span style={{ background: '#e7f5eb', color: '#15803d', border: '1px solid #bbf7d0', fontSize: 10, fontWeight: 700, padding: '1px 6px', borderRadius: 4, letterSpacing: '.05em' }}>ADMIN</span>
            </div>
          </div>

          {/* Center: Tabs */}
          <div className="rb-tabs">
            {[{ key: 'builder', label: 'Build Route' }, { key: 'list', label: 'Scheduled Routes' }, { key: 'calendar', label: 'Calendar' }].map(t => (
              <button key={t.key} className={`rb-tab${activeTab === t.key ? ' active' : ''}`} onClick={() => {
                setActiveTab(t.key)
              }}>{t.label}</button>
            ))}
          </div>

          {/* Right: Stepper (if builder) or Action/Count */}
          <div>
            {activeTab === 'builder' ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                {STEP_LABELS.map((label, i) => (
                  <div key={i} style={{ display: 'flex', alignItems: 'center' }}>
                    <div
                      onClick={() => i < step && setStep(i)}
                      title={label}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 5,
                        cursor: i < step ? 'pointer' : 'default',
                        padding: '3px 8px',
                        borderRadius: 6,
                        background: i === step ? '#e7f5eb' : 'transparent',
                        color: i <= step ? '#15803d' : '#65676b',
                        fontWeight: i === step ? 700 : 500,
                        fontSize: 11
                      }}
                    >
                      <div style={{
                        width: 18,
                        height: 18,
                        borderRadius: '50%',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        fontSize: 9,
                        fontWeight: 700,
                        background: i < step ? '#16a34a' : i === step ? '#ffffff' : '#f0f2f5',
                        color: i < step ? '#fff' : i === step ? '#16a34a' : '#65676b',
                        border: `1.5px solid ${i <= step ? '#16a34a' : '#ced0d4'}`
                      }}>
                        {i < step ? <IcoCheck size={10} color="#fff" sw={3} /> : i + 1}
                      </div>
                      <span className="rb-step-label">{label}</span>
                    </div>
                    {i < STEP_LABELS.length - 1 && (
                      <div style={{ width: 14, height: 1.5, background: i < step ? '#16a34a' : '#e4e6eb', margin: '0 2px' }} />
                    )}
                  </div>
                ))}
              </div>
            ) : activeTab === 'list' ? (
              <div style={{ fontSize: 11, fontWeight: 700, color: '#65676b', background: '#f0f2f5', padding: '4px 10px', borderRadius: 6 }}>
                Total: {safeSchedules.length} Routes
              </div>
            ) : (
              <button
                className="rb-btn-primary"
                style={{ height: 32, fontSize: 12, padding: '0 12px' }}
                onClick={() => setShowEventModal(true)}
              >
                + Create Event
              </button>
            )}
          </div>
        </div>

        {/* ══ BUILDER ══════════════════════════════════════════════════════ */}
        {activeTab === 'builder' && (
          <div className="rb-builder-grid">

            {/* ── LEFT COMMAND PANEL (Width: 380px) ── */}
            <div style={{
              width: 380,
              minWidth: 380,
              maxWidth: 380,
              background: '#ffffff',
              borderRight: '1px solid #e4e6eb',
              display: 'flex',
              flexDirection: 'column',
              overflow: 'hidden',
              zIndex: 2
            }}>
              <div style={{ flex: 1, overflowY: 'auto', padding: '16px 18px', display: 'flex', flexDirection: 'column', gap: 12 }}>

                {/* Step 0 — Config */}
                {step === 0 && (
                  <div className="rb-panel">
                    <p className="rb-panel-title">Truck & Driver</p>
                    <p className="rb-panel-sub">Assign a vehicle and driver to this route.</p>

                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 14 }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <select className="rb-select" value={truckFirst ? truck : driver} onChange={e => truckFirst ? handleTruckChange(e.target.value) : handleDriverChange(e.target.value)} style={{ width: '100%', textOverflow: 'ellipsis' }}>
                          <option value="">— {truckFirst ? 'Truck' : 'Driver'} —</option>
                          {truckFirst ? (
                            trucks
                              .filter(t => t.status === 'active' || String(t.id) === String(truck))
                              .filter(t => !driver || t.drivers?.includes(parseInt(driver)))
                              .map(t => <option key={t.id} value={t.id}>{t.plate_number} · {t.model}</option>)
                          ) : (
                            drivers
                              .filter(d => {
                                if (!truck) return true;
                                const t = trucks.find(tObj => String(tObj.id) === String(truck));
                                return !t || t.drivers?.includes(d.id);
                              })
                              .map(d => <option key={d.id} value={d.id}>{d.full_name || d.username || d.email}</option>)
                          )}
                        </select>
                      </div>

                      <button onClick={() => setTruckFirst(!truckFirst)} title="Swap order" style={{ flexShrink: 0, background: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: '50%', width: 28, height: 28, display: 'flex', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', color: 'var(--text-muted)' }}>
                        <IcoSwitch size={14} />
                      </button>

                      <div style={{ flex: 1, minWidth: 0 }}>
                        <select className="rb-select" value={truckFirst ? driver : truck} onChange={e => truckFirst ? handleDriverChange(e.target.value) : handleTruckChange(e.target.value)} style={{ width: '100%', textOverflow: 'ellipsis' }}>
                          <option value="">— {truckFirst ? 'Driver' : 'Truck'} —</option>
                          {truckFirst ? (
                            drivers
                              .filter(d => {
                                if (!truck) return true;
                                const t = trucks.find(tObj => String(tObj.id) === String(truck));
                                return !t || t.drivers?.includes(d.id);
                              })
                              .map(d => <option key={d.id} value={d.id}>{d.full_name || d.username || d.email}</option>)
                          ) : (
                            trucks
                              .filter(t => t.status === 'active' || String(t.id) === String(truck))
                              .filter(t => !driver || t.drivers?.includes(parseInt(driver)))
                              .map(t => <option key={t.id} value={t.id}>{t.plate_number} · {t.model}</option>)
                          )}
                        </select>
                      </div>
                    </div>
                    {truck && !selectedDriverObj && <p style={{ margin: '-5px 0 14px', fontSize: 11, color: 'var(--text-muted)' }}>No assigned driver — select manually or assign in Truck Management.</p>}

                    <div ref={barangayDropRef} style={{ position: 'relative' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 5 }}>
                        <label className="rb-label" style={{ margin: 0 }}>Barangays</label>
                        <span style={{ fontSize: 10, color: 'var(--text-muted)', fontWeight: 500 }}>Auto-detected · Geofenced</span>
                      </div>
                      <div onClick={() => setBarangayDropOpen(v => !v)} style={{ minHeight: 40, background: 'var(--surface)', border: `1.5px solid ${barangayDropOpen ? 'var(--accent)' : 'var(--border)'}`, borderRadius: 9, padding: '5px 9px', cursor: 'text', display: 'flex', flexWrap: 'wrap', gap: 5, alignItems: 'center', transition: 'border-color .14s', boxShadow: 'var(--shadow-xs)' }}>
                        {barangays.filter(b => selectedBarangays.includes(b.id)).map(b => (
                          <span key={b.id} className="rb-chip">
                            {b.name}
                            <span className="rb-chip-x" onClick={e => { e.stopPropagation(); setSelectedBarangays(p => p.filter(x => x !== b.id)) }}>×</span>
                          </span>
                        ))}
                        <input value={barangaySearch} onChange={e => { setBarangaySearch(e.target.value); setBarangayDropOpen(true) }}
                          onFocus={() => setBarangayDropOpen(true)} onClick={e => e.stopPropagation()}
                          placeholder={selectedBarangays.length === 0 ? 'Search barangays…' : ''}
                          style={{ flex: 1, minWidth: 90, background: 'none', border: 'none', outline: 'none', color: 'var(--text)', fontSize: 12, padding: '2px 4px' }} />
                        <IcoChevron size={12} color="var(--text-muted)" />
                      </div>
                      {barangayDropOpen && (
                        <div className="rb-dropdown">
                          {barangays.filter(b => b.name.toLowerCase().includes(barangaySearch.toLowerCase())).map(b => {
                            const on = selectedBarangays.includes(b.id)
                            return (
                              <div key={b.id} className={`rb-dropdown-item${on ? ' on' : ''}`} onClick={() => { setSelectedBarangays(p => on ? p.filter(x => x !== b.id) : [...p, b.id]); setBarangaySearch('') }}>
                                <div style={{ width: 15, height: 15, borderRadius: 4, border: `2px solid ${on ? 'var(--accent)' : 'var(--border)'}`, background: on ? 'var(--accent)' : 'transparent', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                                  {on && <IcoCheck size={9} color="#fff" sw={3} />}
                                </div>
                                {b.name}
                              </div>
                            )
                          })}
                          {barangays.filter(b => b.name.toLowerCase().includes(barangaySearch.toLowerCase())).length === 0 && (
                            <div style={{ padding: '13px', fontSize: 12, color: 'var(--text-muted)', textAlign: 'center' }}>No results</div>
                          )}
                        </div>
                      )}
                    </div>

                    {selectedBarangays.length > 0 && (
                      <div className="rb-geo-notice" style={{ marginTop: 10 }}>
                        <div style={{ width: 13, height: 8, border: '1.5px solid var(--accent)', borderRadius: 2, background: 'rgba(22,163,74,.1)', flexShrink: 0 }} />
                        Geofence active — stops outside selected zones blocked. Unselected areas dimmed on map.
                      </div>
                    )}

                    {truck && driver && selectedBarangays.length > 0 && (
                      <div style={{ marginTop: 13, background: 'rgba(22,163,74,.05)', border: '1px solid rgba(22,163,74,.18)', borderRadius: 10, padding: '11px 13px' }}>
                        <div style={{ fontWeight: 700, fontSize: 13, color: 'var(--text)', marginBottom: 2 }}>{selectedTruck?.plate_number} — {selectedTruck?.model}</div>
                        <div style={{ fontSize: 12, color: 'var(--text-muted)', marginBottom: 1 }}>Driver: {selectedDriverObj?.full_name}</div>
                        <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>Zones: {barangays.filter(b => selectedBarangays.includes(b.id)).map(b => b.name).join(', ')}</div>
                      </div>
                    )}
                  </div>
                )}

                {/* Step 1 — Schedule */}
                {step === 1 && (
                  <div className="rb-panel">
                    <p className="rb-panel-title">Schedule</p>
                    <p className="rb-panel-sub">Set collection days and operating hours.</p>
                    <label className="rb-label">Collection Days</label>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 18 }}>
                      {DAYS.map(d => (
                        <button key={d} className={`rb-day-pill${days.includes(d) ? ' on' : ''}`} onClick={() => setDays(p => days.includes(d) ? p.filter(x => x !== d) : [...p, d])}>{d.slice(0, 3)}</button>
                      ))}
                    </div>
                    <div>
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 11 }}>
                        <div><label className="rb-label">Start Time</label><input className="rb-input" type="time" value={time} onChange={e => setTime(e.target.value)} /></div>
                        <div><label className="rb-label">End Time</label><input className="rb-input" type="time" value={endTime} onChange={e => setEndTime(e.target.value)} /></div>
                      </div>
                      {time && endTime && endTime <= time && <div style={{ color: '#ef4444', fontSize: 11, marginTop: 4 }}>End time must be after start time.</div>}
                    </div>
                    {days.length > 0 && scheduleConflicts.length === 0 && (
                      <div style={{ marginTop: 12, padding: '9px 12px', background: 'rgba(22,163,74,.05)', border: '1px solid rgba(22,163,74,.15)', borderRadius: 9, fontSize: 12, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 7 }}>
                        <IcoClock size={12} color="var(--accent)" />
                        {days.map(d => d.slice(0, 3)).join(', ')} · {formatTime12h(time)} – {formatTime12h(endTime)}
                      </div>
                    )}

                    {scheduleConflicts.length > 0 && (
                      <div style={{ marginTop: 12, padding: '10px 14px', background: '#FEF2F2', border: '1px solid rgba(239,68,68,.3)', borderRadius: 9, fontSize: 12, color: '#991B1B' }}>
                        <div style={{ fontWeight: 700, marginBottom: 6, display: 'flex', alignItems: 'center', gap: 6 }}>
                          <span style={{ display: 'inline-block', width: 15, height: 15, borderRadius: '50%', background: '#EF4444', color: '#fff', textAlign: 'center', lineHeight: '15px', fontSize: 10 }}>!</span>
                          Scheduling Conflict Detected
                        </div>
                        <ul style={{ margin: 0, paddingLeft: 22, marginTop: 4, display: 'flex', flexDirection: 'column', gap: 4 }}>
                          {scheduleConflicts.map((c, i) => (
                            <li key={i}>
                              {c.type === 'truck' ? `Truck ${c.truckPlate}` : c.type === 'driver' ? `Driver ${c.driverName}` : `Truck ${c.truckPlate} and Driver ${c.driverName}`} is already scheduled on <strong>{c.sharedDays.join(', ')}</strong> ({c.existingTime}).
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                )}

                {/* Step 2 — Assigned Dumpsite (Origin & Return Destination) */}
                {step === 2 && (() => {
                  const activeDumpsites = dumpsites.filter(d => (d.fill_percent || 0) < 100)
                  const recommended = activeDumpsites[0] || null
                  const otherDumpsites = dumpsites.filter(d => String(d.id) !== String(recommended?.id))

                  return (
                    <div className="rb-panel">
                      <p className="rb-panel-title">Select Assigned Dumpsite</p>
                      <p className="rb-panel-sub">
                        Authoritative operational base: the truck departs from and returns to this exact dumpsite.
                      </p>

                      {!dumpsite && (
                        <div style={{ marginBottom: 12, padding: '9px 12px', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 8, fontSize: 11.5, color: '#92400e', display: 'flex', alignItems: 'center', gap: 7 }}>
                          <IcoAlertTriangle size={14} color="#d97706" />
                          <span>Select a dumpsite before placing or optimizing stops.</span>
                        </div>
                      )}

                      {dumpsites.length === 0 && (
                        <div style={{ padding: '16px 12px', textAlign: 'center', fontSize: 12, color: '#65676b', background: '#f8fafc', borderRadius: 8, border: '1px solid #e2e8f0' }}>
                          No dumpsites configured yet. Create a dumpsite in Dumpsite Management first.
                        </div>
                      )}

                      {recommended && (
                        <div style={{ marginBottom: 16 }}>
                          <p style={{ fontSize: 11, fontWeight: 700, color: '#16a34a', textTransform: 'uppercase', letterSpacing: '.05em', marginBottom: 6, display: 'flex', alignItems: 'center', gap: 5 }}>
                            <IcoStar size={13} color="#d97706" /> Available Dumpsite
                          </p>
                          <div className={`rb-ds-card${String(dumpsite) === String(recommended.id) ? ' sel' : ''}`} onClick={() => setDumpsite(String(recommended.id))} style={{ marginBottom: 0, borderColor: String(dumpsite) === String(recommended.id) ? '#16a34a' : '#e4e6eb', background: String(dumpsite) === String(recommended.id) ? '#f0fdf4' : '#ffffff' }}>
                            <div style={{ width: 36, height: 36, borderRadius: 6, background: String(dumpsite) === String(recommended.id) ? '#e7f5eb' : '#f0f2f5', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                              <IcoFactory size={18} color={String(dumpsite) === String(recommended.id) ? '#16a34a' : '#65676b'} />
                            </div>
                            <div style={{ flex: 1 }}>
                              <div style={{ fontWeight: 700, fontSize: 13, color: '#1c1e21', marginBottom: 1 }}>{recommended.name}</div>
                              <div style={{ fontSize: 11, color: '#65676b' }}>
                                {(+recommended.latitude).toFixed(4)}, {(+recommended.longitude).toFixed(4)} • {recommended.fill_percent || 0}% full
                              </div>
                            </div>
                            {String(dumpsite) === String(recommended.id) && (
                              <div style={{ width: 20, height: 20, borderRadius: '50%', background: '#16a34a', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                                <IcoCheck size={11} color="#fff" sw={3} />
                              </div>
                            )}
                          </div>
                        </div>
                      )}

                      {otherDumpsites.length > 0 && (
                        <>
                          <p style={{ fontSize: 11, fontWeight: 700, color: '#65676b', textTransform: 'uppercase', letterSpacing: '.05em', marginBottom: 6, display: 'flex', alignItems: 'center', gap: 5 }}>
                            Other Dumpsites
                          </p>
                          {otherDumpsites.map(ds => (
                            <div key={ds.id} className={`rb-ds-card${String(dumpsite) === String(ds.id) ? ' sel' : ''}`} onClick={() => setDumpsite(String(ds.id))}>
                              <div style={{ width: 36, height: 36, borderRadius: 6, background: String(dumpsite) === String(ds.id) ? '#e7f5eb' : '#f0f2f5', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                                <IcoFactory size={18} color={String(dumpsite) === String(ds.id) ? '#16a34a' : '#65676b'} />
                              </div>
                              <div style={{ flex: 1 }}>
                                <div style={{ fontWeight: 700, fontSize: 13, color: '#1c1e21', marginBottom: 1 }}>{ds.name}</div>
                                <div style={{ fontSize: 11, color: '#65676b' }}>
                                  {(+ds.latitude).toFixed(4)}, {(+ds.longitude).toFixed(4)} • {ds.fill_percent || 0}% full
                                </div>
                              </div>
                              {String(dumpsite) === String(ds.id) && (
                                <div style={{ width: 20, height: 20, borderRadius: '50%', background: '#16a34a', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                                  <IcoCheck size={11} color="#fff" sw={3} />
                                </div>
                              )}
                            </div>
                          ))}
                        </>
                      )}
                    </div>
                  )
                })()}

                {/* Step 3 — Stops (Ordered between Dumpsite Origin and Dumpsite Return) */}
                {step === 3 && (
                  <div className="rb-panel">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 14, gap: 8 }}>
                      <div>
                        <p className="rb-panel-title" style={{ margin: 0 }}>Route Stops</p>
                        <p style={{ margin: 0, fontSize: 12, color: 'var(--text-muted)' }}>{stops.length} stop{stops.length !== 1 ? 's' : ''} placed</p>
                      </div>
                      <div style={{ display: 'flex', gap: 6 }}>
                        {stops.length > 1 && selectedDumpsite && (
                          <button
                            type="button"
                            className="rb-btn-ghost rb-btn-sm"
                            disabled={optimizingRoute}
                            onClick={() => runRouteOptimization({ applyOrder: true })}
                            title="Optimize closed-loop stop order"
                          >
                            <IcoRoute size={12} color="#16a34a" />
                            {optimizingRoute ? 'Optimizing...' : 'Optimize'}
                          </button>
                        )}
                        <button className="rb-btn-primary rb-btn-sm" onClick={() => { setAddMode(true); setShowMap(true); setTimeout(() => { try { mapInst.current?.invalidateSize() } catch { } }, 50) }}>
                          <IcoPlus size={12} color="#fff" /> Add Stop
                        </button>
                      </div>
                    </div>

                    {stops.length === 0 && <div style={{ textAlign: 'center', padding: '16px 0', fontSize: 12, color: 'var(--text-muted)' }}>Tap "+ Add Stop", then click the map to place points.</div>}

                    {orsStats && stops.length > 0 && (
                      <div style={{ display: 'flex', gap: 7, marginBottom: 13 }}>
                        <div className="rb-stat"><div className="rb-stat-val">{orsStats.distKm} km</div><div className="rb-stat-lbl">Loop Distance</div></div>
                        <div className="rb-stat"><div className="rb-stat-val" style={{ color: 'var(--text)' }}>{orsStats.durationMin} min</div><div className="rb-stat-lbl">Est. Time</div></div>
                        <div className="rb-stat"><div className="rb-stat-val" style={{ color: 'var(--text)' }}>{stops.length}</div><div className="rb-stat-lbl">Stops</div></div>
                      </div>
                    )}
                    {(orsFetching || optimizingRoute) && stops.length > 0 && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginBottom: 10, fontSize: 11, color: 'var(--warning)' }}>
                        <div className="rb-spinner" style={{ borderTopColor: 'var(--warning)' }} /> Calculating closed-loop dumpsite route…
                      </div>
                    )}

                    {/* Authoritative Origin: Assigned Dumpsite */}
                    {selectedDumpsite && (
                      <div style={{ padding: '9px 10px', borderRadius: 8, background: '#f0fdf4', border: '1px solid #bbf7d0', marginBottom: 8, display: 'flex', alignItems: 'center', gap: 8 }}>
                        <div style={{ width: 26, height: 26, background: '#15803d', borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, color: '#fff' }}>
                          <IcoFactory size={12} color="#fff" />
                        </div>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: 12, fontWeight: 700, color: '#14532d' }}>{selectedDumpsite.name}</div>
                          <div style={{ fontSize: 10, color: '#15803d', fontWeight: 600 }}>Origin Base (Departure)</div>
                        </div>
                        <span style={{ fontSize: 9, color: '#15803d', fontWeight: 800, flexShrink: 0, letterSpacing: '.05em' }}>START</span>
                      </div>
                    )}

                    {stops.map((s, i) => (
                      <div key={s.stop_id || i} className="rb-stop-row">
                        <div className="rb-stop-num" style={s.is_hotspot ? { borderColor: '#f59e0b', color: '#d97706' } : {}}>{i + 1}</div>
                        <input className="rb-input" value={s.label} onChange={e => setStops(p => p.map((x, idx) => idx === i ? { ...x, label: e.target.value } : x))} style={{ flex: 1, padding: '5px 9px', fontSize: 12 }} placeholder="Label (optional)…" disabled={s.is_hotspot} />
                        <button onClick={() => {
                          if (mapInst.current) {
                            mapInst.current.flyTo([s.lat, s.lng], 17);
                            setShowMap(true);
                            setTimeout(() => { try { mapInst.current?.invalidateSize() } catch { } }, 50);
                          }
                        }} style={{ background: 'none', border: 'none', color: 'var(--text-light)', cursor: 'pointer', padding: '2px 4px', transition: 'color .1s', display: 'flex', alignItems: 'center' }} onMouseEnter={e => e.currentTarget.style.color = 'var(--info)'} onMouseLeave={e => e.currentTarget.style.color = 'var(--text-light)'} title="View on map"><IcoPin size={15} /></button>
                        <button onClick={() => removeStop(i)} style={{ background: 'none', border: 'none', color: 'var(--text-light)', cursor: 'pointer', padding: '2px 4px', transition: 'color .1s', display: 'flex', alignItems: 'center' }} onMouseEnter={e => e.currentTarget.style.color = 'var(--danger)'} onMouseLeave={e => e.currentTarget.style.color = 'var(--text-light)'} title="Remove stop"><IcoX size={14} /></button>
                      </div>
                    ))}

                    {/* Authoritative Return Destination: Same Assigned Dumpsite */}
                    {selectedDumpsite && (
                      <div style={{ padding: '9px 10px', borderRadius: 8, background: '#f0fdf4', border: '1px solid #bbf7d0', marginTop: 8, marginBottom: 10, display: 'flex', alignItems: 'center', gap: 8 }}>
                        <div style={{ width: 26, height: 26, background: '#15803d', borderRadius: '50%', display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0, color: '#fff' }}>
                          <IcoFactory size={12} color="#fff" />
                        </div>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: 12, fontWeight: 700, color: '#14532d' }}>{selectedDumpsite.name}</div>
                          <div style={{ fontSize: 10, color: '#15803d', fontWeight: 600 }}>Final Return Destination</div>
                        </div>
                        <span style={{ fontSize: 9, color: '#15803d', fontWeight: 800, flexShrink: 0, letterSpacing: '.05em' }}>RETURN</span>
                      </div>
                    )}

                    {stops.length > 1 && (
                      <div style={{ marginTop: 4, marginBottom: 10, padding: '6px 10px', background: 'rgba(22,163,74,.04)', border: '1px solid rgba(22,163,74,.12)', borderRadius: 7, fontSize: 11, color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 6 }}>
                        <IcoRoute size={11} color="var(--accent)" /> Closed-loop order anchored to {selectedDumpsite?.name || 'Assigned Dumpsite'}
                      </div>
                    )}

                    {/* Hotspots Section */}
                    {(() => {
                      const selectedBrgyObjs = barangays.filter(b => selectedBarangays.includes(b.id));
                      const availableHotspots = (hotspots || []).filter(h => {
                        const geoDetected = detectBarangay(Number(h.latitude), Number(h.longitude), barangayGeoRef.current);
                        const effectiveName = geoDetected || h.barangay_name;
                        return selectedBrgyObjs.some(b => {
                          if (!effectiveName) return false;
                          const n1 = b.name.toLowerCase().trim();
                          const n2 = effectiveName.toLowerCase().trim();
                          if (n1 === n2) return true;
                          if (n1 === 'kanlurang mayao' && n2 === 'mayao kanluran') return true;
                          if (n1 === 'mayao kanluran' && n2 === 'kanlurang mayao') return true;
                          return false;
                        });
                      });

                      if (availableHotspots.length > 0) {
                        return (
                          <div style={{ marginBottom: 15, padding: '10px 12px', background: 'var(--surface-2)', borderRadius: 10, border: '1px solid var(--border)' }}>
                            <p style={{ fontSize: 11, fontWeight: 700, color: 'var(--text)', marginBottom: 8, textTransform: 'uppercase', letterSpacing: '.05em' }}>
                              Reported Hotspots in Area
                            </p>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 150, overflowY: 'auto', scrollbarWidth: 'none' }}>
                              {availableHotspots.map(h => {
                                const isAdded = stops.some(s => Math.abs(s.lat - h.latitude) < 0.0001 && Math.abs(s.lng - h.longitude) < 0.0001);
                                return (
                                  <div key={h.id}
                                    onClick={() => {
                                      if (mapInst.current) {
                                        mapInst.current.flyTo([parseFloat(h.latitude), parseFloat(h.longitude)], 17);
                                        setShowMap(true);
                                        setTimeout(() => { try { mapInst.current?.invalidateSize() } catch { } }, 50);
                                      }
                                    }}
                                    style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '6px 10px', background: 'var(--surface)', borderRadius: 6, border: '1px solid var(--border)', cursor: 'pointer', transition: 'border-color .15s' }}
                                    onMouseEnter={e => e.currentTarget.style.borderColor = 'var(--accent)'}
                                    onMouseLeave={e => e.currentTarget.style.borderColor = 'var(--border)'}
                                  >
                                    <div>
                                      <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text)' }}>
                                        {h.count > 1 ? `${h.type} Cluster (${h.count})` : h.type}
                                      </div>
                                      <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                                        {detectBarangay(Number(h.latitude), Number(h.longitude), barangayGeoRef.current) || h.barangay_name}
                                      </div>
                                    </div>
                                    <button
                                      disabled={isAdded}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setStops(prev => [...prev, { stop_id: generateUUID(), lat: parseFloat(h.latitude), lng: parseFloat(h.longitude), label: `Hotspot: ${h.type}`, barangay_id: barangays.find(b => b.name === h.barangay_name)?.id, is_hotspot: true }]);
                                        if (mapInst.current) { mapInst.current.panTo([parseFloat(h.latitude), parseFloat(h.longitude)]); setShowMap(true); setTimeout(() => { try { mapInst.current?.invalidateSize() } catch { } }, 50) }
                                        showToast('Hotspot added to route');
                                      }}
                                      style={{
                                        padding: '4px 10px', fontSize: 10, fontWeight: 700, borderRadius: 5, cursor: isAdded ? 'default' : 'pointer',
                                        background: isAdded ? 'rgba(22,163,74,.1)' : 'var(--accent)', color: isAdded ? 'var(--accent)' : '#fff', border: 'none'
                                      }}>
                                      {isAdded ? 'Added' : '+ Add'}
                                    </button>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        );
                      }
                      return null;
                    })()}

                    {/* Watcher Reported Spots Section */}
                    {(() => {
                      const selectedBrgyObjs = barangays.filter(b => selectedBarangays.includes(b.id));
                      const availableWatcherSpots = (watcherSpots || []).filter(ws => {
                        const wsBrgyId = ws.barangay ?? ws.barangay_id;
                        const geoDetected = detectBarangay(Number(ws.latitude), Number(ws.longitude), barangayGeoRef.current);
                        const effectiveName = geoDetected || ws.barangay_name;
                        return selectedBrgyObjs.some(b => {
                          if (wsBrgyId && String(wsBrgyId) === String(b.id)) return true;
                          if (!effectiveName) return false;
                          const n1 = b.name.toLowerCase().trim();
                          const n2 = effectiveName.toLowerCase().trim();
                          if (n1 === n2) return true;
                          if (n1 === 'kanlurang mayao' && n2 === 'mayao kanluran') return true;
                          if (n1 === 'mayao kanluran' && n2 === 'kanlurang mayao') return true;
                          return false;
                        });
                      });

                      return (
                        <div style={{ marginBottom: 15, padding: '10px 12px', background: 'rgba(37, 99, 235, 0.04)', borderRadius: 10, border: '1.5px solid rgba(37, 99, 235, 0.25)' }}>
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                              <div style={{ width: 10, height: 10, borderRadius: '50%', border: '2px dotted #2563eb', background: 'rgba(37, 99, 235, 0.2)' }} />
                              <p style={{ fontSize: 11, fontWeight: 700, color: '#2563eb', marginBottom: 0, textTransform: 'uppercase', letterSpacing: '.05em' }}>
                                Watcher Reported Spots in Area
                              </p>
                            </div>
                            <span style={{ fontSize: 10, fontWeight: 700, color: '#2563eb', background: 'rgba(37, 99, 235, 0.1)', padding: '2px 8px', borderRadius: 10 }}>
                              {availableWatcherSpots.length}
                            </span>
                          </div>

                          {availableWatcherSpots.length > 0 ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 160, overflowY: 'auto', scrollbarWidth: 'none' }}>
                              {availableWatcherSpots.map(ws => {
                                const isAdded = stops.some(s => Math.abs(s.lat - ws.latitude) < 0.0001 && Math.abs(s.lng - ws.longitude) < 0.0001);
                                return (
                                  <div key={ws.id}
                                    onClick={() => {
                                      if (mapInst.current) {
                                        mapInst.current.flyTo([parseFloat(ws.latitude), parseFloat(ws.longitude)], 17);
                                        setShowMap(true);
                                        setTimeout(() => { try { mapInst.current?.invalidateSize() } catch { } }, 50);
                                      }
                                    }}
                                    style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '6px 10px', background: 'var(--surface)', borderRadius: 6, border: '1px solid var(--border)', cursor: 'pointer', transition: 'border-color .15s' }}
                                    onMouseEnter={e => e.currentTarget.style.borderColor = '#2563eb'}
                                    onMouseLeave={e => e.currentTarget.style.borderColor = 'var(--border)'}
                                  >
                                    <div style={{ minWidth: 0, flex: 1, marginRight: 8 }}>
                                      <div style={{ fontSize: 11, fontWeight: 600, color: 'var(--text)', display: 'flex', alignItems: 'center', gap: 6 }}>
                                        <span>Watcher Spot ({ws.report_count} reps)</span>
                                        {ws.latest_report?.issue_type && (
                                          <span style={{ fontSize: 9, fontWeight: 600, color: '#2563eb', background: 'rgba(37, 99, 235, 0.08)', padding: '1px 5px', borderRadius: 4, textTransform: 'capitalize' }}>
                                            {ws.latest_report.issue_type}
                                          </span>
                                        )}
                                      </div>
                                      <div style={{ fontSize: 10, color: 'var(--text-muted)' }}>
                                        {detectBarangay(Number(ws.latitude), Number(ws.longitude), barangayGeoRef.current) || ws.barangay_name || 'Unassigned'}
                                      </div>
                                    </div>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                      <button
                                        disabled={isAdded}
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          const brgyObj = barangays.find(b => b.name === ws.barangay_name || b.id === ws.barangay);
                                          setStops(prev => [...prev, {
                                            stop_id: generateUUID(),
                                            lat: parseFloat(ws.latitude),
                                            lng: parseFloat(ws.longitude),
                                            label: `Watcher Spot (${ws.report_count} reps)`,
                                            barangay_id: brgyObj?.id,
                                            is_hotspot: true
                                          }]);
                                          api.post(`/api/watcher/spots/${ws.id}/add_to_route/`).catch(() => {});
                                          if (mapInst.current) {
                                            mapInst.current.panTo([parseFloat(ws.latitude), parseFloat(ws.longitude)]);
                                            setShowMap(true);
                                            setTimeout(() => { try { mapInst.current?.invalidateSize() } catch { } }, 50);
                                          }
                                          showToast('Watcher Spot added to route');
                                        }}
                                        style={{
                                          padding: '4px 9px', fontSize: 10, fontWeight: 700, borderRadius: 5,
                                          cursor: isAdded ? 'default' : 'pointer',
                                          background: isAdded ? 'rgba(37, 99, 235, 0.1)' : '#2563eb',
                                          color: isAdded ? '#2563eb' : '#fff', border: 'none'
                                        }}>
                                        {isAdded ? 'Added' : '+ Add'}
                                      </button>
                                      <button
                                        title="Dismiss / Reject spot"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          if (window.confirm('Reject and dismiss this Watcher Reported Spot?')) {
                                            api.post(`/api/watcher/spots/${ws.id}/reject/`, { reason: 'Dismissed by Admin' })
                                              .then(() => {
                                                showToast('Watcher spot dismissed');
                                                fetchWatcherSpots();
                                              })
                                              .catch(err => {
                                                showToast(err.response?.data?.error || 'Failed to dismiss spot');
                                              });
                                          }
                                        }}
                                        style={{
                                          padding: '4px 7px', fontSize: 10, fontWeight: 700, borderRadius: 5,
                                          cursor: 'pointer', background: 'transparent',
                                          color: '#ef4444', border: '1px solid rgba(239, 68, 68, 0.3)'
                                        }}>
                                        Dismiss
                                      </button>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          ) : (
                            <div style={{ padding: '8px 6px', textAlign: 'center', color: '#64748b', fontSize: 11 }}>
                              No Watcher reported spots for the selected barangay yet.
                            </div>
                          )}
                        </div>
                      );
                    })()}
                  </div>
                )}

                {/* Step 4 — Review */}
                {step === 4 && (
                  <div className="rb-panel">
                    <p className="rb-panel-title">Route Summary</p>
                    <p className="rb-panel-sub">Review closed-loop dumpsite route before saving.</p>

                    {orsStats && (
                      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginBottom: 16 }}>
                        <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 6, padding: '10px', textAlign: 'center' }}>
                          <div style={{ fontSize: 18, fontWeight: 700, color: '#16a34a' }}>{orsStats.distKm} km</div>
                          <div style={{ fontSize: 10, color: '#65676b', marginTop: 1, textTransform: 'uppercase', letterSpacing: '.05em', fontWeight: 600 }}>Total distance</div>
                        </div>
                        <div style={{ background: '#f8fafc', border: '1px solid #e2e8f0', borderRadius: 6, padding: '10px', textAlign: 'center' }}>
                          <div style={{ fontSize: 18, fontWeight: 700, color: '#1877f2' }}>{orsStats.durationMin} min</div>
                          <div style={{ fontSize: 10, color: '#65676b', marginTop: 1, textTransform: 'uppercase', letterSpacing: '.05em', fontWeight: 600 }}>Estimated time</div>
                        </div>
                      </div>
                    )}
                    {(orsFetching || optimizingRoute) && <div style={{ display: 'flex', alignItems: 'center', gap: 7, marginBottom: 11, fontSize: 11, color: '#d97706' }}><div className="rb-spinner" style={{ borderTopColor: '#d97706' }} /> Calculating…</div>}
                    {!orsData && !orsFetching && stops.length > 0 && !ORS_API_KEY && (
                      <div style={{ marginBottom: 13, padding: '8px 11px', background: '#fffbeb', border: '1px solid #fde68a', borderRadius: 6, fontSize: 11, color: '#b45309', display: 'flex', alignItems: 'center', gap: 6 }}>
                        <IcoAlertTriangle size={14} color="#b45309" /> <span>Add <code>VITE_ORS_API_KEY</code> to enable road routing</span>
                      </div>
                    )}

                    <div style={{ marginBottom: 14 }}>
                      {[
                        { label: 'Truck', value: `${selectedTruck?.plate_number} — ${selectedTruck?.model}` },
                        { label: 'Driver', value: selectedDriverObj?.full_name },
                        { label: 'Days', value: days.join(', ') },
                        { label: 'Time', value: `${time} – ${endTime}` },
                        { label: 'Origin Base', value: selectedDumpsite?.name || 'Missing Dumpsite' },
                        { label: 'Stops', value: `${stops.length} collection points` },
                        { label: 'Return Base', value: selectedDumpsite?.name || 'Missing Dumpsite' },
                      ].map(r => (
                        <div key={r.label} className="rb-info-row">
                          <span className="rb-info-key">{r.label}</span>
                          <span className="rb-info-val">{r.value || '—'}</span>
                        </div>
                      ))}
                    </div>

                    <div className="rb-path" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontWeight: 700, color: '#15803d' }}>
                        <IcoFactory size={14} color="#15803d" /> {selectedDumpsite?.name || 'Assigned Dumpsite'} (Start)
                      </span>
                      {stops.map((s, i) => (
                        <span key={i} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                          <span style={{ color: '#8a8d91' }}>→</span>
                          <span style={{ color: '#16a34a', fontWeight: 700 }}>#{i + 1}</span> {s.label || `Stop ${i + 1}`}
                        </span>
                      ))}
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontWeight: 700, color: '#15803d' }}>
                        <span style={{ color: '#8a8d91' }}>→</span>
                        <IcoFactory size={14} color="#15803d" /> {selectedDumpsite?.name || 'Assigned Dumpsite'} (Return)
                      </span>
                    </div>

                    {saved && (
                      <div style={{ marginTop: 14, background: '#e7f5eb', border: '1px solid #bbf7d0', borderRadius: 6, padding: '10px 14px', fontSize: 13, fontWeight: 700, color: '#15803d', textAlign: 'center', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}>
                        <IcoCheck size={15} color="#15803d" sw={2.5} /> Route saved successfully!
                      </div>
                    )}
                  </div>
                )}

              </div>

              {/* Sticky Bottom Navigation Controls */}
              <div style={{
                padding: '12px 18px',
                borderTop: '1px solid #e4e6eb',
                background: '#ffffff',
                display: 'flex',
                gap: 8,
                flexShrink: 0
              }}>
                <button className="rb-btn-ghost rb-btn-sm" onClick={handleCancel}>Cancel</button>
                {step > 0 && <button className="rb-btn-ghost" style={{ flex: 1 }} onClick={() => { setStep(s => s - 1); setSaved(false) }}>← Back</button>}
                {step < 4
                  ? <button className="rb-btn-primary" style={{ flex: 1, opacity: canNext() ? 1 : .45 }} disabled={!canNext()} onClick={() => setStep(s => s + 1)}>Next →</button>
                  : <button className="rb-btn-primary" style={{ flex: 1 }} onClick={handleSave} disabled={saved}>
                    {saved ? <><IcoCheck size={14} /> Saved</> : <><IcoSave size={14} /> Save Route</>}
                  </button>
                }
              </div>
            </div>

            {/* ── CENTER/RIGHT EXPANSIVE CANVAS: LEAFLET MAP ── */}
            <div className="rb-map-wrap">
              <div ref={mapRef} style={{ position: 'absolute', inset: 0, zIndex: 1 }} />
              {!mapReady && (
                <div style={{ position: 'absolute', inset: 0, zIndex: 5 }}>
                  <MapSkeleton height="100%" dark label="Loading Route Editor Map..." />
                </div>
              )}
              {stops.length > 0 && (
                <div className="rb-ors-pill">
                  {orsFetching
                    ? <><div className="rb-spinner" style={{ borderTopColor: 'var(--warning)' }} /> Routing…</>
                    : orsData
                      ? <><span style={{ width: 7, height: 7, borderRadius: '50%', background: selectedTruck ? getTruckColor(selectedTruck.id).color : 'var(--accent)', display: 'inline-block' }} /> Road route</>
                      : <><span style={{ width: 7, height: 7, borderRadius: '50%', background: 'var(--text-light)', display: 'inline-block' }} /> Straight line</>
                  }
                </div>
              )}

              {/* Pre-loaded Stops Panel */}
              {activeTab === 'builder' && step < 3 && stops.length > 0 && (
                <div style={{ position: 'absolute', top: 12, left: '50%', transform: 'translateX(-50%)', zIndex: 1000, background: 'rgba(255, 255, 255, 0.95)', padding: '6px 14px', borderRadius: 20, boxShadow: '0 4px 12px rgba(0,0,0,0.15)', display: 'flex', alignItems: 'center', gap: 12, backdropFilter: 'blur(4px)', border: '1px solid var(--border)' }}>
                  <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--accent)', letterSpacing: '.03em' }}>{stops.length} Pre-loaded Stop{stops.length > 1 ? 's' : ''}</span>
                  <button onClick={() => {
                    if (mapInst.current && stops[stops.length - 1]) mapInst.current.flyTo([stops[stops.length - 1].lat, stops[stops.length - 1].lng], 16)
                  }} style={{ background: 'transparent', border: 'none', color: 'var(--text-muted)', fontSize: 11, fontWeight: 700, cursor: 'pointer', padding: 0 }}>View</button>
                  <button onClick={() => setStops([])} style={{ background: '#fef2f2', border: '1px solid #fca5a5', color: '#ef4444', padding: '2px 8px', borderRadius: 10, fontSize: 10, fontWeight: 800, cursor: 'pointer' }}>Cancel</button>
                </div>
              )}

              {/* Map legend */}
              <div className="rb-map-legend">
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 3 }}><span style={{ color: '#15803d', display: 'flex' }}><IcoFactory size={14} /></span> <span>Dumpsite (Start &amp; Return)</span></div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 3 }}>
                  <div style={{ width: 18, height: 18, borderRadius: '50%', background: '#fff', border: '2px solid var(--accent)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--accent)', fontSize: 8, fontWeight: 800 }}>1</div>
                  <span>Stop</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 3 }}>
                  <div style={{ width: 18, height: 2, background: selectedTruck ? getTruckColor(selectedTruck.id).color : 'var(--accent)', borderRadius: 1 }} /><span>Closed-Loop Route</span>
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 3 }}>
                  <div style={{ width: 14, height: 14, borderRadius: '50%', border: '2px dotted #2563eb', background: 'rgba(37,99,235,0.15)', boxSizing: 'border-box' }} />
                  <span>Watcher Spot</span>
                </div>
                {selectedBarangays.length > 0 && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <div style={{ width: 14, height: 9, border: '1.5px solid var(--accent)', borderRadius: 2, background: 'rgba(22,163,74,.1)' }} />
                    <span>Selected zone</span>
                  </div>
                )}
                {selectedBarangays.length > 0 && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginTop: 2 }}>
                    <div style={{ width: 14, height: 9, borderRadius: 2, background: 'rgba(26,31,46,.45)', border: '1px solid #374151' }} />
                    <span>Dimmed areas</span>
                  </div>
                )}
              </div>

              {step === 3 && (
                <button className="rb-add-btn" onClick={() => setAddMode(a => !a)}
                  style={{ background: addMode ? '#D97706' : 'rgba(255,255,255,.92)', color: addMode ? '#fff' : 'var(--accent)', borderColor: addMode ? '#D97706' : 'rgba(22,163,74,.4)', backdropFilter: 'blur(4px)', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  {addMode ? <><IcoX size={12} color="#fff" /> Click map to add stop</> : '+ Add Stop'}
                </button>
              )}
            </div>

          </div>
        )}

        {/* ══ LIST ══════════════════════════════════════════════════════════ */}
        {activeTab === 'list' && (() => {
          const filteredSchedules = safeSchedules.filter(s => {
            if (listTruckFilter && String(s.truck) !== String(listTruckFilter)) return false
            if (listDriverFilter && String(s.driver) !== String(listDriverFilter)) return false
            if (listDayFilter && !s.days?.toLowerCase().includes(listDayFilter.slice(0, 3).toLowerCase())) return false
            if (listStatusFilter) {
              const t = safeTrucks.find(x => String(x.id) === String(s.truck))
              if (!t || String(t.status || 'active').toLowerCase() !== listStatusFilter.toLowerCase()) return false
            }
            if (listSearch) {
              const q = listSearch.toLowerCase()
              const matchText = [s.barangay_names, s.start_time, s.end_time].join(' ').toLowerCase()
              if (!matchText.includes(q)) return false
            }
            return true
          })

          return (
            <div style={{ background: '#ffffff', border: '1px solid #e4e6eb', borderRadius: 8, overflow: 'hidden', boxShadow: '0 1px 2px rgba(0,0,0,0.04)', display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0, margin: '16px 20px' }}>

              {/* Filter Bar */}
              <div style={{ padding: '12px 16px', borderBottom: '1px solid #e4e6eb', display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', background: '#f8fafc' }}>
                <input className="rb-input" style={{ flex: 1, minWidth: 160, padding: '0 12px', fontSize: 13, borderRadius: 6, height: 36 }} placeholder="Search barangays or time..." value={listSearch} onChange={e => setListSearch(e.target.value)} />
                <select className="rb-select" style={{ width: 'auto', padding: '0 28px 0 12px', fontSize: 13, borderRadius: 6, height: 36 }} value={listTruckFilter} onChange={e => setListTruckFilter(e.target.value)}>
                  <option value="">All Trucks</option>
                  {safeTrucks.map(t => <option key={t.id} value={t.id}>{t.plate_number}</option>)}
                </select>
                <select className="rb-select" style={{ width: 'auto', padding: '0 28px 0 12px', fontSize: 13, borderRadius: 6, height: 36 }} value={listDriverFilter} onChange={e => setListDriverFilter(e.target.value)}>
                  <option value="">All Drivers</option>
                  {safeDrivers.map(d => <option key={d.id} value={d.id}>{d.full_name || d.username || d.email}</option>)}
                </select>
                <select className="rb-select" style={{ width: 'auto', padding: '0 28px 0 12px', fontSize: 13, borderRadius: 6, height: 36 }} value={listDayFilter} onChange={e => setListDayFilter(e.target.value)}>
                  <option value="">All Days</option>
                  {DAYS.map(d => <option key={d} value={d}>{d}</option>)}
                </select>
                <select className="rb-select" style={{ width: 'auto', padding: '0 28px 0 12px', fontSize: 13, borderRadius: 6, height: 36 }} value={listStatusFilter} onChange={e => setListStatusFilter(e.target.value)}>
                  <option value="">All Statuses</option>
                  <option value="active">Active</option>
                  <option value="maintenance">Maintenance</option>
                  <option value="inactive">Inactive</option>
                </select>
              </div>

              <div className="rb-list-desktop" style={{ flex: 1, overflowY: 'auto' }}>
                {schedLoading && safeSchedules.length === 0 ? (
                  <div style={{ padding: 16 }}><FeedCardSkeleton count={3} compact /></div>
                ) : safeSchedules.length === 0 ? (
                  <div className="rb-empty"><IcoRoute size={30} color="var(--text-light)" /><div className="rb-empty-title">No scheduled routes yet</div><div className="rb-empty-sub">Create one in the Build Route tab.</div></div>
                ) : filteredSchedules.length === 0 ? (
                  <div className="rb-empty"><IcoRoute size={30} color="var(--text-light)" /><div className="rb-empty-title">No matching routes</div><div className="rb-empty-sub">Try adjusting your filters.</div></div>
                ) : filteredSchedules.slice((listPage - 1) * 10, listPage * 10).map((s, idx) => {
                  const tc = TRUCK_COLORS[getTruckColorIdx(s.truck)]
                  return (
                    <div key={s.id} className="rb-tbl-row" style={(!s.driver_name || !s.truck) ? { background: '#FEF2F2', borderLeft: '3px solid #EF4444' } : {}}>

                      {/* Top Section: Quick Stats & Actions */}
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 16 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                            {s.truck ? (
                              <>
                                <div style={{ width: 8, height: 8, borderRadius: '50%', background: tc.color, flexShrink: 0 }} />
                                <span style={{ fontSize: 13, fontWeight: 800, color: 'var(--text)' }}>{s.truck_plate || '—'}</span>
                              </>
                            ) : (
                              <span style={{ fontSize: 13, fontWeight: 800, color: '#EF4444' }}>No Truck</span>
                            )}
                          </div>
                          <div style={{ fontSize: 12, color: s.driver_name ? 'var(--text)' : '#EF4444', fontWeight: s.driver_name ? 600 : 800, display: 'flex', alignItems: 'center', gap: 4 }}>
                            <IcoUser size={12} color={s.driver_name ? "var(--text-muted)" : "#EF4444"} />
                            {s.driver_name || 'No Driver'}
                          </div>
                          <div style={{ fontSize: 12, color: 'var(--text)', fontWeight: 600, display: 'flex', alignItems: 'center', gap: 4 }}>
                            <IcoClock size={12} color="var(--text-muted)" />
                            {s.start_time ? `${formatTime12h(s.start_time)} – ${formatTime12h(s.end_time)}` : '—'}
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 4, background: tc.bg, color: tc.color, borderRadius: 20, padding: '2px 8px', fontSize: 11, fontWeight: 800 }}>
                            <IcoPin size={10} color={tc.color} /> {resolveScheduleStops(s).length} Stops
                          </div>
                          {!s.dumpsite && (
                            <span style={{ fontSize: 10, fontWeight: 800, background: '#fef2f2', color: '#dc2626', border: '1px solid #fecaca', borderRadius: 6, padding: '2px 7px' }}>
                              Missing Dumpsite
                            </span>
                          )}
                        </div>
                        <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
                          <button className="rb-btn-edit" onClick={() => handleEdit(s)}><IcoEdit size={12} /> Edit</button>
                          <button className="rb-btn-del" onClick={() => handleDelete(s)}><IcoTrash size={12} /> Delete</button>
                        </div>
                      </div>

                      {/* Bottom Section: Barangays and Days */}
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 2 }}>
                        <div>
                          <span style={{ fontSize: 10, fontWeight: 800, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '.06em', display: 'block', marginBottom: 5 }}>Routed Barangays</span>
                          <div style={{ fontWeight: 600, fontSize: 14, color: 'var(--text)', lineHeight: 1.45 }}>
                            {s.barangay_names || '—'}
                          </div>
                        </div>
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                          {(s.days || '').split(', ').filter(Boolean).map(day => <span key={day} className="rb-badge">{{ 'Sunday': 'Su', 'Monday': 'M', 'Tuesday': 'T', 'Wednesday': 'W', 'Thursday': 'Th', 'Friday': 'F', 'Saturday': 'S' }[day] || day}</span>)}
                        </div>
                      </div>
                    </div>
                  )
                })}
                {filteredSchedules.length > 10 && (
                  <div style={{ padding: '12px 20px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'var(--surface)', borderTop: '1px solid var(--border)', position: 'sticky', bottom: 0, zIndex: 10 }}>
                    <button className="rb-btn-ghost rb-btn-sm" disabled={listPage === 1} onClick={() => setListPage(p => p - 1)}>← Previous</button>
                    <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)' }}>Page {listPage} of {Math.ceil(filteredSchedules.length / 10)}</span>
                    <button className="rb-btn-ghost rb-btn-sm" disabled={listPage >= Math.ceil(filteredSchedules.length / 10)} onClick={() => setListPage(p => p + 1)}>Next →</button>
                  </div>
                )}
              </div>

              {/* Mobile list */}
              <div className="rb-list-mobile" style={{ flexDirection: 'column', flex: 1, overflowY: 'auto' }}>
                {schedLoading && safeSchedules.length === 0 ? (
                  <div style={{ padding: 14 }}><FeedCardSkeleton count={3} compact /></div>
                ) : safeSchedules.length === 0 ? (
                  <div className="rb-empty"><div className="rb-empty-title">No routes yet.</div><div className="rb-empty-sub">Build one first.</div></div>
                ) : filteredSchedules.length === 0 ? (
                  <div className="rb-empty"><div className="rb-empty-title">No matches.</div><div className="rb-empty-sub">Try adjusting your filters.</div></div>
                ) : filteredSchedules.slice((listPage - 1) * 10, listPage * 10).map((s, idx) => {
                  const tc = TRUCK_COLORS[getTruckColorIdx(s.truck)]
                  return (
                    <div key={s.id} style={{ padding: 16, borderBottom: idx < filteredSchedules.length - 1 ? '1px solid var(--border)' : 'none', background: (!s.driver_name || !s.truck) ? '#FEF2F2' : 'transparent', borderLeft: (!s.driver_name || !s.truck) ? '3px solid #EF4444' : 'none' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 9, gap: 8 }}>
                        <div style={{ fontWeight: 700, fontSize: 14, color: 'var(--text)', lineHeight: 1.35, flex: 1, display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                          {s.barangay_names || '—'}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 4, background: tc.bg, color: tc.color, borderRadius: 20, padding: '3px 10px', fontSize: 11, fontWeight: 800, flexShrink: 0, border: `1px solid ${tc.color}33` }}>
                          <IcoPin size={10} color={tc.color} />{resolveScheduleStops(s).length}
                        </div>
                      </div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 11 }}>
                        {[{ Icon: IcoTruck, val: s.truck_plate || 'No Truck', missing: !s.truck }, { Icon: IcoUser, val: s.driver_name || 'No Driver', missing: !s.driver_name }, { Icon: IcoClock, val: s.start_time && `${formatTime12h(s.start_time)} – ${formatTime12h(s.end_time)}` }].filter(m => m.val).map(({ Icon: I, val, missing }, mi) => (
                          <span key={mi} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, background: missing ? 'rgba(239,68,68,0.1)' : 'var(--surface-2)', border: missing ? '1px solid rgba(239,68,68,0.3)' : '1px solid var(--border)', borderRadius: 20, padding: '4px 10px', fontSize: 11, color: missing ? '#EF4444' : 'var(--text-muted)', fontWeight: missing ? 800 : 600 }}>
                            <I size={10} color={missing ? '#EF4444' : 'var(--text-muted)'} />{val}
                          </span>
                        ))}
                        {(s.days || '').split(', ').filter(Boolean).map(day => <span key={day} className="rb-badge" style={{ padding: '4px 9px' }}>{{ 'Sunday': 'Su', 'Monday': 'M', 'Tuesday': 'T', 'Wednesday': 'W', 'Thursday': 'Th', 'Friday': 'F', 'Saturday': 'S' }[day] || day}</span>)}
                      </div>
                      <div style={{ display: 'flex', gap: 8 }}>
                        <button className="rb-btn-edit" style={{ flex: 1, justifyContent: 'center', padding: 9, fontSize: 12, borderRadius: 9 }} onClick={() => handleEdit(s)}><IcoEdit size={12} /> Edit</button>
                        <button className="rb-btn-del" style={{ flex: 1, justifyContent: 'center', padding: 9, fontSize: 12, borderRadius: 9 }} onClick={() => handleDelete(s)}><IcoTrash size={12} /> Delete</button>
                      </div>
                    </div>
                  )
                })}
                {filteredSchedules.length > 10 && (
                  <div style={{ padding: '12px 20px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', background: 'var(--surface)', borderTop: '1px solid var(--border)', position: 'sticky', bottom: 0, zIndex: 10 }}>
                    <button className="rb-btn-ghost rb-btn-sm" disabled={listPage === 1} onClick={() => setListPage(p => p - 1)}>← Previous</button>
                    <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)' }}>Page {listPage} of {Math.ceil(filteredSchedules.length / 10)}</span>
                    <button className="rb-btn-ghost rb-btn-sm" disabled={listPage >= Math.ceil(filteredSchedules.length / 10)} onClick={() => setListPage(p => p + 1)}>Next →</button>
                  </div>
                )}
              </div>
            </div>
          )
        })()}

        {/* ══ CALENDAR ══════════════════════════════════════════════════════ */}
        {activeTab === 'calendar' && (
          <div style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '16px 20px' }}>
            {schedLoading && safeSchedules.length === 0 ? <CalendarSkeleton /> : renderCalendar()}
          </div>
        )}

      </div>

      {/* ── ADD EVENT MODAL ── */}
      {showEventModal && (
        <div className="rb-modal-ov">
          <div className="rb-modal">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 18 }}>
              <h3 style={{ margin: 0, fontSize: 17, fontWeight: 800, color: 'var(--text)', fontFamily: 'var(--font-head)' }}>Create Event</h3>
              <button onClick={() => setShowEventModal(false)} style={{ background: 'var(--surface-2)', border: '1px solid var(--border)', borderRadius: 8, padding: '5px 7px', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex', alignItems: 'center' }}><IcoX size={13} /></button>
            </div>
            <form onSubmit={handleCreateEvent} style={{ display: 'flex', flexDirection: 'column', gap: 13 }}>
              <div><label className="rb-label">Event Title</label><input required className="rb-input" value={newEvent.title} onChange={e => setNewEvent({ ...newEvent, title: e.target.value })} placeholder="e.g. Clean-up Drive" /></div>
              <div><label className="rb-label">Date</label><input required type="date" className="rb-input" value={newEvent.date} onChange={e => setNewEvent({ ...newEvent, date: e.target.value })} /></div>
              <div><label className="rb-label">Location (Optional)</label><input className="rb-input" value={newEvent.location} onChange={e => setNewEvent({ ...newEvent, location: e.target.value })} placeholder="e.g. Quezon Park" /></div>
              <div>
                <label className="rb-label">Assign Personnel (Optional)</label>
                <select className="rb-select" value={newEvent.assigned_to} onChange={e => setNewEvent({ ...newEvent, assigned_to: e.target.value })}>
                  <option value="">— No specific assignment —</option>
                  {drivers.map(d => <option key={d.id} value={d.id}>{d.full_name || d.username || d.email}</option>)}
                </select>
              </div>
              <div style={{ display: 'flex', gap: 9, marginTop: 4 }}>
                <button type="button" className="rb-btn-ghost" style={{ flex: 1 }} onClick={() => setShowEventModal(false)}>Cancel</button>
                <button type="submit" className="rb-btn-primary" style={{ flex: 1 }}>Save Event</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ── CALENDAR DAY DETAIL MODAL ── */}
      {calDayModal && (
        <div className="rb-modal-ov" onClick={e => { if (e.target === e.currentTarget) setCalDayModal(null) }} style={{ alignItems: 'flex-end', padding: '0', background: 'rgba(0,0,0,0.4)' }}>
          <style>{`
            @keyframes sheetUp { from { transform: translateY(100%); opacity: 0.5 } to { transform: translateY(0); opacity: 1 } }
            .sheet-modal { background: #fff; width: 100%; max-width: 600px; border-radius: 24px 24px 0 0; padding: 12px 0 0 0; animation: sheetUp 0.25s cubic-bezier(0.1, 0.9, 0.2, 1); box-shadow: 0 -4px 24px rgba(0,0,0,0.1); max-height: 90vh; display: flex; flex-direction: column; margin: 0 auto; overflow: hidden; }
            .sheet-grid-container { flex: 1; overflow-y: auto; overflow-x: hidden; position: relative; background: #fff; }
            .sheet-vl { position: absolute; top: 0; bottom: 0; left: 64px; width: 1px; background: #E5E7EB; z-index: 1; }
            .sheet-hour { position: absolute; left: 0; right: 0; height: 1px; z-index: 1; }
            .sheet-hour-line { position: absolute; left: 64px; right: 0; top: 0; height: 1px; background: #E5E7EB; }
            .sheet-hour-label { position: absolute; top: -7px; left: 12px; font-size: 11px; color: #6B7280; width: 40px; text-align: right; background: #fff; padding-right: 4px; }
          `}</style>
          <div className="sheet-modal" onClick={e => e.stopPropagation()}>
            {/* Drag Handle */}
            <div style={{ width: 36, height: 4, background: '#E5E7EB', borderRadius: 4, margin: '0 auto 16px' }} />

            {/* Header */}
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', padding: '0 24px 16px' }}>
              <div>
                <h3 style={{ margin: '0 0 4px', fontSize: 24, fontWeight: 400, color: '#111827', fontFamily: 'var(--font-head)' }}>
                  {calDayModal.label.split(',')[0]}
                </h3>
                <div style={{ fontSize: 14, color: '#4B5563' }}>
                  {calDayModal.cellDayName.substring(0, 3)}, {calDayModal.label}
                </div>
              </div>
              <button onClick={() => { setCalDayModal(null); setCalDayExpanded(null); }} style={{ background: '#F3F4F6', border: 'none', padding: 8, borderRadius: '50%', cursor: 'pointer', color: '#4B5563', display: 'flex', alignItems: 'center' }}>
                <IcoX size={18} sw={2} />
              </button>
            </div>

            {(() => {
              const timeToMins = (t) => {
                if (!t) return 0;
                const [h, m] = t.split(':');
                return parseInt(h, 10) * 60 + parseInt(m, 10);
              };
              const hours = Array.from({ length: 24 }, (_, i) => i); // 12 AM to 11 PM

              // Group routes by start time (in minutes) to render them in horizontal rows
              const routesByTime = {};
              calDayModal.routes.forEach(r => {
                const startMins = Math.max(0, timeToMins(r.start_time));
                const endMins = timeToMins(r.end_time || r.start_time);

                if (endMins <= startMins) {
                  if (!routesByTime[startMins]) routesByTime[startMins] = [];
                  routesByTime[startMins].push(r);
                } else {
                  // Repeat the route pill for every hour slot it covers
                  for (let m = startMins; m < endMins; m += 60) {
                    if (!routesByTime[m]) routesByTime[m] = [];
                    routesByTime[m].push(r);
                  }
                }
              });

              return (
                <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
                  {/* All Day Events Section */}
                  {calDayModal.events.length > 0 && (
                    <div style={{ padding: '12px 16px 12px 72px', display: 'flex', flexDirection: 'column', gap: 6, borderTop: '1px solid #E5E7EB', borderBottom: '1px solid #E5E7EB', position: 'relative', background: '#F9FAFB' }}>
                      <div style={{ position: 'absolute', left: 16, top: 16, fontSize: 11, color: '#6B7280', fontWeight: 600 }}>All-day</div>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                        {calDayModal.events.map(ev => (
                          <div key={ev.id} style={{ position: 'relative' }}>
                            <span
                              style={{ background: '#fef3c7', color: '#92400e', padding: '2px 8px', borderRadius: 4, fontSize: 11, fontWeight: 700, borderLeft: '3px solid #d97706', cursor: 'pointer', display: 'inline-block' }}
                              onClick={(e) => { e.stopPropagation(); setCalDayExpanded(calDayExpanded === ev.id ? null : ev.id); }}
                            >
                              {ev.title}
                            </span>

                            {calDayExpanded === ev.id && (
                              <div onClick={e => e.stopPropagation()} style={{ position: 'absolute', top: 24, left: 0, background: '#ffffff', border: '1px solid #e4e6eb', borderRadius: 6, padding: 12, boxShadow: '0 4px 16px rgba(0,0,0,0.12)', minWidth: 200, zIndex: 11 }}>
                                <div style={{ fontWeight: 700, fontSize: 13, color: '#1c1e21', marginBottom: 4 }}>{ev.title}</div>
                                {ev.location && <div style={{ fontSize: 12, color: '#65676b', marginBottom: 2, display: 'flex', alignItems: 'center', gap: 4 }}><IcoPin size={11} color="#65676b" /> {ev.location}</div>}
                                {ev.assigned_to_name && <div style={{ fontSize: 12, color: '#65676b', display: 'flex', alignItems: 'center', gap: 4 }}><IcoUser size={11} color="#65676b" /> {ev.assigned_to_name}</div>}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                  {calDayModal.events.length === 0 && calDayModal.routes.length > 0 && (
                    <div style={{ borderTop: '1px solid #E5E7EB' }} />
                  )}

                  {/* Scrollable Timeline Grid */}
                  <div className="sheet-grid-container" onClick={() => setCalDayExpanded(null)} style={{ background: '#F9FAFB' }}>
                    {calDayModal.routes.length === 0 && calDayModal.events.length === 0 ? (
                      <div style={{ padding: '40px 0', textAlign: 'center', color: '#6B7280' }}>
                        <IcoCal size={32} color="#D1D5DB" />
                        <div style={{ marginTop: 12, fontWeight: 600 }}>Nothing scheduled for this day.</div>
                      </div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', flex: 1, background: '#fff' }}>
                        {(() => {
                          const hourBuckets = Array.from({ length: 24 }, () => []);
                          calDayModal.routes.forEach(r => {
                            const startMins = Math.max(0, timeToMins(r.start_time));
                            const endMins = timeToMins(r.end_time || r.start_time);

                            if (endMins <= startMins) {
                              const bucket = Math.floor(startMins / 60);
                              if (bucket >= 0 && bucket < 24) {
                                hourBuckets[bucket].push(r);
                              }
                            } else {
                              const startBucket = Math.floor(startMins / 60);
                              const endBucket = Math.floor(endMins / 60);
                              for (let b = startBucket; b <= endBucket; b++) {
                                if (b >= 0 && b < 24) {
                                  if (!hourBuckets[b].some(existing => existing.id === r.id)) {
                                    hourBuckets[b].push(r);
                                  }
                                }
                              }
                            }
                          });

                          return hours.map(h => {
                            const routes = hourBuckets[h];
                            return (
                              <div key={h} style={{ display: 'flex', minHeight: 64, borderBottom: '1px solid #E5E7EB', position: 'relative' }}>
                                {/* Hour Label */}
                                <div style={{ width: 72, flexShrink: 0, borderRight: '1px solid #E5E7EB', padding: '12px 12px 12px 0', textAlign: 'right', fontSize: 11, color: '#6B7280', background: '#F9FAFB' }}>
                                  {h === 0 ? '12 AM' : h === 12 ? '12 PM' : h > 12 ? `${h - 12} PM` : `${h} AM`}
                                </div>

                                {/* Routes Container */}
                                <div style={{ flex: 1, padding: '12px', display: 'flex', flexWrap: 'wrap', gap: '6px 8px', alignContent: 'flex-start' }}>
                                  {routes.map(s => {
                                    const tc = TRUCK_COLORS[getTruckColorIdx(s.truck)];
                                    return (
                                      <div
                                        key={s.id}
                                        style={{ display: 'flex', cursor: 'pointer', transition: 'transform 0.1s' }}
                                        onClick={(e) => { e.stopPropagation(); setCalDayExpanded(calDayExpanded === h ? null : h); }}
                                        onMouseEnter={e => e.currentTarget.style.transform = 'scale(1.02)'}
                                        onMouseLeave={e => e.currentTarget.style.transform = 'scale(1)'}
                                      >
                                        <span style={{ background: tc.color, color: '#fff', padding: '4px 10px', borderRadius: 12, fontSize: 11, fontWeight: 600, boxShadow: '0 1px 2px rgba(0,0,0,0.1)' }}>
                                          {formatTime12h(s.start_time)} - {s.end_time ? formatTime12h(s.end_time) : ''} | {s.truck_plate || 'Truck'} • {s.driver_name || 'Driver'}
                                        </span>
                                      </div>
                                    )
                                  })}
                                </div>

                                {/* Expanded Popover */}
                                {calDayExpanded === h && (
                                  <div onClick={e => e.stopPropagation()} style={{ position: 'absolute', top: 40, left: 84, background: '#fff', border: '1px solid #E5E7EB', borderRadius: 12, padding: 16, boxShadow: '0 10px 40px rgba(0,0,0,0.2)', minWidth: 320, zIndex: 100, cursor: 'default' }}>
                                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderBottom: '1px solid #E5E7EB', paddingBottom: 12, marginBottom: 16 }}>
                                      <h4 style={{ margin: 0, fontSize: 16, fontWeight: 600, color: '#111827' }}>
                                        {h === 0 ? '12:00 AM' : h === 12 ? '12:00 PM' : h > 12 ? `${h - 12}:00 PM` : `${h}:00 AM`}
                                      </h4>
                                      <button onClick={() => setCalDayExpanded(null)} style={{ background: '#F3F4F6', border: 'none', padding: 6, borderRadius: '50%', cursor: 'pointer', color: '#4B5563', display: 'flex', alignItems: 'center' }}>
                                        <IcoX size={16} sw={2} />
                                      </button>
                                    </div>
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: 16, maxHeight: '50vh', overflowY: 'auto', paddingRight: 4 }}>
                                      {routes.map(s => {
                                        const tc = TRUCK_COLORS[getTruckColorIdx(s.truck)];
                                        return (
                                          <div key={s.id}>
                                            <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 4, color: '#111827' }}>{s.barangay_names || 'Route Assignment'}</div>
                                            <div style={{ fontSize: 12, color: '#6B7280', marginBottom: 8, display: 'flex', alignItems: 'center', gap: 4 }}>
                                              <IcoCal size={12} /> {formatTime12h(s.start_time)} – {s.end_time ? formatTime12h(s.end_time) : ''}
                                            </div>
                                            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                                              <span style={{ background: tc.bg, color: tc.color, padding: '2px 8px', borderRadius: 6, fontSize: 11, fontWeight: 700 }}>{s.truck_plate}</span>
                                              <span style={{ background: '#EFF6FF', color: '#2563EB', padding: '2px 8px', borderRadius: 6, fontSize: 11, fontWeight: 700 }}>{s.driver_name}</span>
                                              <span style={{ background: '#F3F4F6', color: '#4B5563', padding: '2px 8px', borderRadius: 6, fontSize: 11, fontWeight: 700 }}>{resolveScheduleStops(s).length} stops</span>
                                            </div>
                                          </div>
                                        )
                                      })}
                                    </div>
                                  </div>
                                )}
                              </div>
                            )
                          });
                        })()}
                      </div>
                    )}
                  </div>
                </div>
              )
            })()}

            <div style={{ height: 10 }} />
          </div>
        </div>
      )}

    </DashboardLayout>
  )
}
