# WasteWatch: Forecasts Phase 1 Completion Report

Date: 2026-12-06 (Asia/Manila)
Branch: `codex-recovered`
Builds on: `CODEX_REPOSITORY_RECOVERY_REPORT.md` (recovery checkpoint `5ce54be`)

## 1. Implementation summary

The recovered Forecasts Phase 1 work is complete on `codex-recovered`:

- `ForecastRouteDraft.jsx`, the forecast route review screen that Codex imported but never wrote, is implemented.
- The Route Builder integration that recovery commit `e848d25` had removed is restored (the new commit reverts it), and the hand-off from the review into the normal Route Builder is added.
- The failing backend test is fixed at its root cause (a test fixture defect, not an application defect) and two regression tests extend coverage of the route-draft endpoint.
- No backend application code, migration, setting or dependency changed. Leaflet 1.9.4 (approved) and the lockfile are unchanged. `FORECAST_ML_ENABLED` remains unset, so the code default `False` applies.

Data used for browser verification was synthetic and lived only in the worktree's own SQLite file. This is not live verification against real operational data.

## 2. Completed route review functionality

Behaviour was derived from `docs/FORECASTS_PHASE_1_PLAN.md` ("Proposed Admin Route Builder connection"), the Codex session's final patch (which passed `input` and `decode={decodePolyline}` to the component), `ObservedReportsCard.jsx` (which sends `{source: 'observed', barangay_id, date}` as `forecastDraft` navigation state) and the existing backend contract in `analytics/route_draft.py`.

Flow:

1. On the Forecasts map, in **Open later** mode, an Admin selects a barangay and a forecast day from 1 to 28. The existing **Review route stops** button opens `/admin/routes` with `forecastDraft` state. Timeline and map gestures make no route-draft or optimizer requests.
2. `RouteBuilder` renders `ForecastRouteDraft` for that state (Codex's original integration). The component freezes the date and barangay on mount, so later timeline movement cannot change the draft.
3. It sends `POST /api/analytics/forecasts/route-draft/` with only `source`, `date` and `barangay_id`. The server checks Admin access, recomputes the forecast from real records, and returns verified stops near forecast zones, available dumpsites and a review token signed with the server key (15 minutes).
4. The screen shows:
   - an advisory notice: nothing is scheduled, assigned or dispatched from this page; zone centers are estimates; report counts do not establish truck load;
   - evidence: whether the forecast is projected, the zone count, the stop count, and per stop the zone, expected open reports, past reports, distance from the zone center and last verified collection;
   - explicit empty states: insufficient history, no zone above the threshold, and no verified stop within 300 m (with a suggestion to inspect instead of changing routes).
5. The Admin accepts or dismisses each stop (none accepted by default) and chooses a dumpsite (preselected when only one has capacity). **Preview route** sends the accepted stop IDs, the dumpsite and the review token. The server rejects stops it did not suggest, duplicates, expired tokens and changed evidence. The ordered loop is shown on a Leaflet map with distance and duration; without road routing, the straight-line ordering is labelled and drawn dashed. A `409` offers **Refresh suggestions**.
6. **Continue in Route Builder** opens the normal builder at step 1 with the barangay, dumpsite and ordered stops prefilled. Crew, days, shift, the existing schedule-conflict check and the explicit save remain with the Admin. **Back to forecasts** and **Cancel** return without side effects.

Files: `wastewatch/frontend/src/pages/admin/ForecastRouteDraft.jsx`, `ForecastRouteDraft.css` (neutral styling, Lucide icons, keyboard-focus outlines, single-column layout under 900 px).

## 3. Backend test failure: root cause and resolution

Test: `analytics.tests.test_forecasts_phase_one.ForecastPhaseOneTests.test_forecast_route_preview_is_verified_scoped_and_read_only`
Error: `IntegrityError: UNIQUE constraint failed: watcher_stopvalidation.schedule_id, stop_order, collection_date`

Root cause, a test fixture defect, not an application defect:

1. `CollectionSchedule.save()` calls `sync_pickup_statuses()`, which calls `watcher.stop_validation_service.ensure_stop_validations_for_schedule()`. That creates one `PENDING_INSPECTION` `StopValidation` per `waypoints[1..]` for the active day. A schedule without `date` or `days` is active every day. This is intended application behaviour.
2. The test patches `analytics.forecast_reports.timezone.now`. That attribute is Django's `timezone` module, so the patch replaces `django.utils.timezone.now` globally and `timezone.localdate()` returns the mocked date as well.
3. The save hook therefore created `(schedule, 1, 2026-12-01)`, and the test then inserted the same key.
4. The fixture also did not follow the application's waypoint convention, where `waypoints[0]` is the dumpsite origin and `stop_order = N` maps to `waypoints[N]`.

Resolution (test only, constraint untouched, every original assertion kept):

- Waypoints use the real shape: `[dumpsite origin, stop a, stop b, stop c]`.
- Outcomes are recorded on the auto-created rows with `update_or_create` on the real unique key.
- Added a scope case: stop `c` is verified but belongs to another barangay in the schedule's waypoints; it must not be suggested, and requesting it is rejected (`400`).

New test `test_route_draft_rejects_bad_requests_handles_thin_data_and_never_writes` verifies:

| Requirement | Coverage |
|---|---|
| Authentication | Anonymous request refused |
| Authorization | watcher, driver, citizen, barangay official, dumpsite operator: `403` |
| Invalid requests | extra field, string or boolean barangay ID, today, day 29, invalid date, unknown barangay, missing source, empty or invalid optimize fields, non-object body, query parameters: `400`; forged review token: `409` |
| Insufficient data | Barangay with 3 approvals: `200`, `eligible: false`, no stops, no zones, review token present |
| No caching | `Cache-Control: private, no-store` |
| Read-only | Row counts of schedules, stop validations, pickup statuses, reports, report status history and dumpsites unchanged after all calls |

The existing test continues to verify the driver `403`, demo-source and out-of-range rejection, that only verified stops in scope are suggested, stop tampering and duplicates, an unchanged schedule after preview, and `409` when the underlying evidence changes.

## 4. Files changed

Commit `7c54ee5` "feat(forecasts): complete forecast route review and fix route-draft test" (5 files, +487/-8):

| File | Change |
|---|---|
| `wastewatch/frontend/src/pages/admin/ForecastRouteDraft.jsx` | New: review screen (300 lines) |
| `wastewatch/frontend/src/pages/admin/ForecastRouteDraft.css` | New: styles |
| `wastewatch/frontend/src/pages/admin/RouteBuilder.jsx` | Restores Codex's `forecastDraft` integration (reverts `e848d25`); adds the `forecastRoute` hand-off effect beside the existing `suggestedWaypoint` one |
| `wastewatch/frontend/src/pages/admin/__tests__/forecastRouteDraft.test.js` | New: guards the advisory contract and the hand-off |
| `wastewatch/backend/analytics/tests/test_forecasts_phase_one.py` | Fixture fix, scope case, new regression test |

Plus this report.

The hand-off deliberately uses only builder setters that exist both on this branch and on the team-centered Route Builder in the main workspace (see section 9).

## 5. Test results

All on the recovery worktree unless stated. SQLite runs use Django's in-memory test database.

| Check | Result |
|---|---|
| `manage.py check` | No issues |
| `manage.py makemigrations --check --dry-run` | No changes detected |
| `test analytics.tests.test_forecasts_phase_one` (SQLite) | 15/15 pass |
| `test analytics forecasting` (PostgreSQL 17.5) | 72/72 pass |
| `test analytics forecasting driver watcher` (SQLite) | 383 tests: 378 pass, 4 skipped, 1 failure (`watcher.tests.Step40A11DValidationTests.test_vote_identifier_and_type_validation`, 403 instead of 200; fails identically on base `fc6e4cb`, see section 10) |
| Route and schedule driver tests on PostgreSQL (`test_schedule_api`, `test_shift_schedule_guards`, `test_shift_schedule_resolution`, `test_public_schedule_api`) | 31 pass, 13 errors, all in `test_shift_schedule_guards` (pre-existing, see section 10) |
| Frontend `node --test` (utils, analytics, all page test folders) | 183/183 pass |
| Frontend production build (`vite build`) | Succeeds |
| `FORECAST_ML_ENABLED` | Unset; the 7-day weight card shows "Baseline fallback ... FORECAST_ML_ENABLED=False" |

## 6. Browser verification results

Method: headless Microsoft Edge driven over the Chrome DevTools Protocol by a Node 22 script with no added dependencies. Backend on 127.0.0.1:8010 and Vite on 3010 (proxy to 8010), both from the worktree. Signed in as a throwaway Admin through the app's session and CSRF flow. Synthetic data (marked `[recovery-smoke]`) in the worktree database: barangays Cotta and Isabang, 18 approvals in Cotta from September to November 2026 (9 resolved), one dumpsite, one schedule with a verified stop.

24/24 checks passed, 0 browser console errors:

| Area | Verified |
|---|---|
| Forecasts tab | Report map renders; 7-day weight forecast card renders (baseline fallback) |
| Report modes | New approvals, Open later, Open now (observed snapshot) |
| Barangay table | Selecting Cotta from the keyboard-accessible table |
| Calendar pins and holiday comparison | Christmas Day pin opens date details with the holiday comparison ("No adjustment ... 0 of 4 required years matched", correct for 3 months of data) |
| Timeline | Slider moved by keyboard from day 19 to day 7; route button changes from "Choose days 1–28" to enabled "Review route stops" |
| No premature requests | Zero route-draft or optimizer requests during map and timeline interaction |
| Forecast route review | Opens; shows the verified stop with evidence and the advisory notice; Preview disabled until a stop is accepted; dumpsite preselected; preview returned; straight-line fallback explained (no routing key) |
| Read-only | Schedule count unchanged after review, preview and hand-off (1 → 1) |
| Mobile | No horizontal page overflow at 390 px; the table scrolls within its panel |
| Route Builder integration | Hand-off loads the reviewed stop, Cotta and the dumpsite at step 1 with an empty crew; plain `/admin/routes` still renders the normal builder |
| Stale review | A forged review token is rejected with `409` |

Note: in development React `StrictMode` mounts effects twice, so the review page sends two identical read-only review requests on open. The component discards the superseded response. Production builds send one.

Not verified in a browser: report zones heatmap detail, past-dots layer, route ordering with road geometry (no routing key configured), screen readers.

## 7. PostgreSQL verification results

A throwaway PostgreSQL 17.5 cluster was created with `initdb` in a temporary folder, listening only on 127.0.0.1:55434 with a test-only role and trust authentication. It held only Django's `test_postgres` database. The existing PostgreSQL service on 5432 and all existing data were not touched; no `migrate` ran against any non-test database.

| Run | Result |
|---|---|
| Recovery branch: `analytics forecasting` | 72/72 pass, including both route-draft tests |
| Recovery branch: route and schedule driver tests | 31 pass; 13 pre-existing errors in `test_shift_schedule_guards` |
| Merged trial tree: `analytics forecasting sms` | 99/99 pass |
| Merged trial tree: `accounts.tests_phone_concurrency` | 19/19 pass |

## 8. GitHub branch and commit SHA

| Item | Value |
|---|---|
| Repository | `ImongMama45/WasteWatch-A-Progressive-Web-Based-Solid-Waste-Management-System` (public) |
| Branch | `codex-recovered` |
| Implementation commit | `7c54ee5` |
| Branch tip (this report) | compare `git rev-parse codex-recovered` with `git ls-remote origin refs/heads/codex-recovered` |

Pushed without force. `main` and `codex-refactored` were not modified.

## 9. Integration readiness assessment

State of `codex-refactored` (inspected read-only):

- Local branch at `3fbad99`, two commits ahead of the checkpoint and not yet pushed (`origin/codex-refactored` is still `fc6e4cb`): `3fecc8d` SMS Stage 1 foundation and Stage 2 phone management, and `3fbad99` canonical phone uniqueness (adds the unapplied migration `accounts/0017`).
- Those commits share no files with `codex-recovered`.
- The main workspace also has large uncommitted work (team-centered routes, readiness, notifications, CSRF and others). It was not incorporated.

Trial merge (isolated detached worktree `D:\Coding\ww-integration-trial` at `3fbad99`, `git merge --no-commit --no-ff codex-recovered`):

| Check | Result |
|---|---|
| Merge | Automatic, no conflicts (42 files) |
| `manage.py check`, `makemigrations --check` | No issues; no changes |
| Backend on SQLite: `analytics forecasting sms accounts` | 251 tests: 232 pass; the 19 failures are all `PostgresPhoneConcurrencyTests`, which fail on SQLite by design |
| Same 19 on PostgreSQL | 19/19 pass |
| Backend on PostgreSQL: `analytics forecasting sms` | 99/99 pass |
| Frontend tests and production build | 105/105 pass; build succeeds |

Overlap with the uncommitted main-workspace files (scratch three-way merge, base `fc6e4cb`, nothing written to either workspace):

| File | Result |
|---|---|
| `analytics/services.py` | Clean; merged file compiles |
| `driver/views.py` | Clean; merged file compiles; `preview_route` present once and `optimize-route` still delegates to it |
| `public/sw.js` | Clean; the workspace's hardening already makes non-allowlisted `/api/` network-only, so the forecasts exclusion is redundant and harmless |
| `admin/RouteBuilder.jsx` | Two insertion conflicts: the import block (keep `SetupGuide` and `ForecastRouteDraft`) and the effects block (keep the workspace's "Route Team Selection" section and the forecast hand-off effect) |
| `package.json`, lockfile, `analytics/views.py` | Not changed in the workspace |

Compatibility:

- Team-centered Route Builder: the workspace builder replaced driver selection with teams (`setDriver` no longer exists; step 1 requires a team). The hand-off therefore does not touch crew fields and uses only setters present in both versions (`setActiveTab`, `setEditId`, `setSelectedBarangays`, `setDumpsite`, `setStops`, `setRouteContract`, `setOrsData`, `setSaved`, `setStep`, `showToast`). A guard test enforces this.
- CSRF: the workspace's `api/client.js` still default-exports the Axios client that sends `X-CSRFToken`; the review's POSTs use it.
- SMS: no shared files, settings or models. SMS settings defaults (`SMS_ENABLED=False`, allowlist-only) are unaffected.
- Migrations: the branch adds none. `accounts/0017` comes from `codex-refactored` and must stay unapplied until release authorization.

Recommended procedure (run by the owner of the main workspace):

1. Commit or otherwise settle the in-progress workstreams in `D:\Coding\Waste Watch` first. Git refuses a merge that would overwrite uncommitted changes to `RouteBuilder.jsx`, `analytics/services.py`, `driver/views.py` or `sw.js`, and that refusal is the safe outcome.
2. Merge in a separate worktree, not the active one:

   ```bash
   cd "D:/Coding/Waste Watch"
   git fetch origin
   # codex-refactored is checked out in the main workspace, so use a detached worktree
   git worktree add --detach D:/Coding/ww-merge codex-refactored
   cd D:/Coding/ww-merge
   git merge --no-ff origin/codex-recovered -m "Merge codex-recovered: Forecasts Phase 1"
   # if RouteBuilder.jsx conflicts: keep both sides of each hunk, then git add and git commit
   git rev-parse HEAD   # note the merge commit SHA
   ```

3. Run in that worktree (with its own `.env` and SQLite test database; PostgreSQL tests against a throwaway cluster):

   ```bash
   ./venv/Scripts/python.exe manage.py check
   ./venv/Scripts/python.exe manage.py makemigrations --check --dry-run
   ./venv/Scripts/python.exe manage.py test analytics forecasting sms accounts driver watcher --noinput
   node --test src/utils/__tests__/*.test.js src/pages/analytics/*.test.mjs src/pages/*/__tests__/*.test.js
   npx vite build --outDir <temporary folder> --emptyOutDir
   ```

4. Browser check as Admin: Forecasts tab, Open later, select a barangay, choose a day from 1 to 28, Review route stops, accept a stop, Preview route, Continue in Route Builder; confirm the team step is required and that nothing is saved until **Save**.
5. In the main workspace, once its tree is clean: `git merge --ff-only <merge commit SHA>`, then push without force. Remove the merge worktree with `git worktree remove D:/Coding/ww-merge`. Do not apply `accounts/0017` to any database without release authorization.

Integration tests to add or keep running after the merge: the frontend guard `forecastRouteDraft.test.js`, the route-draft backend tests, `routeBuilderTeamFlow.test.js` from the main workspace, and a browser pass of the hand-off on the team-centered builder.

## 10. Remaining limitations

1. The plan's later Route Builder items are not implemented: retaining mandatory stops, comparing the draft with an existing route, priority-aware arrival times, and logging the forecast source version and Admin decisions on save. Overlapping schedules are still checked by the builder's existing schedule step.
2. `route_draft.py` runs `node analytics/route_zones.mjs`, which imports `frontend/src/pages/analytics/*.js`. The backend host therefore needs Node and the frontend source tree. Otherwise the endpoint returns `503` (safe failure). Not verified on Render.
3. Without `ORS_API_KEY`, preview ordering is straight-line nearest-neighbour; road geometry with a key was not exercised.
4. Pre-existing, unrelated: on PostgreSQL, the 13 tests in `driver.tests.test_shift_schedule_guards` error in `setUp` because the fixture writes `days='Mon,Tue,Wed,Thu,Fri,Sat,Sun'` (27 characters) into a `varchar(10)` column. SQLite does not enforce the length. The file and model are unchanged since before this work.
5. Pre-existing, unrelated: `watcher.tests.Step40A11DValidationTests.test_vote_identifier_and_type_validation` fails with `403 != 200` on SQLite. It fails identically on the base commit `fc6e4cb` in a clean worktree; the watcher app is unchanged by this work.
6. Browser verification used synthetic data in an isolated database; real-data verification has not been performed.
7. The approved `leaflet` dependency is used only by the recovered analytics maps and this review screen; Route Builder continues to use its existing map loading.
