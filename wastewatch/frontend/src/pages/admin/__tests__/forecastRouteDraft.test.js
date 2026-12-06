import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const read = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8')
const draft = read('ForecastRouteDraft.jsx')
const builder = read('RouteBuilder.jsx')

describe('Forecast route review stays advisory', () => {
  it('only calls the read-only route-draft endpoint', () => {
    const calls = [...draft.matchAll(/api\.(get|post|put|patch|delete)\(\s*([^,)]+)/g)]
    assert.ok(calls.length >= 2)
    for (const [, method, target] of calls) {
      assert.equal(method, 'post')
      assert.equal(target.trim(), 'ENDPOINT')
    }
    assert.match(draft, /const ENDPOINT = '\/api\/analytics\/forecasts\/route-draft\/'/)
  })

  it('never imports schedule, dispatch or assignment APIs', () => {
    const imports = draft.split('\n').filter(line => /^import /.test(line)).join('\n')
    assert.match(imports, /import api from '\.\.\/\.\.\/api\/client'/)
    assert.doesNotMatch(imports, /driverWorkflowApi|Schedule|dispatch|assign|hotspot/i)
    assert.doesNotMatch(draft, /createCollectionSchedule|updateCollectionSchedule|optimizeScheduleRoute/)
  })

  it('freezes the draft request when the page opens', () => {
    assert.match(draft, /const \[draft\] = useState\(\(\) => \(\{ source: input\?\.source, date: input\?\.date, barangay_id: input\?\.barangay_id \}\)\)/)
  })

  it('sends only accepted, reviewed stop ids with the review token', () => {
    assert.match(draft, /review: review\.review, dumpsite_id: site\.id, stop_ids: chosen\.map\(s => s\.stop_id\)/)
  })
})

describe('Route Builder integration', () => {
  it('renders the review for forecastDraft state and the builder otherwise', () => {
    assert.match(builder, /import ForecastRouteDraft from '\.\/ForecastRouteDraft'/)
    assert.match(builder, /if \(state\?\.forecastDraft\) return <DashboardLayout>/)
    assert.match(builder, /return <ScheduleBuilder \/>/)
  })

  it('loads reviewed stops into a new draft without saving it', () => {
    const start = builder.indexOf('location.state?.forecastRoute')
    assert.ok(start > 0)
    const handler = builder.slice(start, builder.indexOf('}, [location, navigate])', start))
    assert.match(handler, /setEditId\(null\)/)
    assert.match(handler, /setStep\(0\)/)
    assert.doesNotMatch(handler, /createCollectionSchedule|updateCollectionSchedule|handleSave|api\./)
    // Crew fields differ between builder versions (truck/driver vs team); the hand-off leaves them alone.
    assert.doesNotMatch(handler, /setTruck|setDriver|setDefaultTeam|setDays/)
  })
})
