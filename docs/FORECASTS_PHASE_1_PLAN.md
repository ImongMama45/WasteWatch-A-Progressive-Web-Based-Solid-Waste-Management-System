# WasteWatch Forecasts implementation plan

## Phase 1 contract and release scope

Phase 1 adds the Analytics Forecasts tab, moves the existing 7-Day Weight Forecast, and shows a current snapshot of open reports. Report predictions, historical backlog, scenarios, and demo layers are deferred.

### API and role access

- `GET /api/analytics/forecasts/observed-reports/` serves schema version 1. The server derives the scope from the authenticated account. Query parameters do not change map scope or the snapshot date.
- The response contains `schema_version`, `as_of` (ISO 8601 with offset), `timezone` (Asia/Manila), `period` (current_snapshot), `metric` (open_approved_reports), `provenance` (observed), `scope` (citywide or barangay), `minimum_visible_count`, and `barangays`. Each row contains `barangay_id`, `name`, `geometry_code` (nullable), `status` (observed, zero, or suppressed), and `value` (integer or null). Unmatched map boundaries are shown as unavailable, outside scope, or both. Rows with missing boundaries remain available in the table.
- Administrators have citywide access with exact aggregates. Barangay officials have exact aggregates for their assigned barangay. Watchers and drivers have citywide access, with counts of one or two suppressed. Citizens have access to their assigned barangay with the same suppression. Scoped accounts without a barangay and unrelated roles receive HTTP 403. The endpoint never serves individual report or crew information, totals that could reveal suppressed values, or a shared cache response.
- Count one stored, approved, non-archived garbage report at its assigned barangay. Pending, rejected, resolved, unassigned, personnel, and staff-only watcher-spot reports are excluded. These aggregates count report records, so several reports can describe one incident. Forecast demo records must live outside the production report table, which has no synthetic-provenance field. Synthetic weighbridge fixtures flow through neither this endpoint nor the existing production weight forecast.
- `GET /api/analytics/forecasts/weight/?barangay_id=all|<id>` returns schema version 1, the effective barangay scope and the existing `forecast` object. Barangay requests follow the Analytics role rules, with authorization before lookup. A model failure returns an unavailable forecast card. The legacy `forecast` key remains in `/api/analytics/live/`.
- Reconcile the shipped Lucena boundaries with database names on the server and join UI aggregates to GeoJSON by the stable boundary code. Verify both geometry copies have the same code and name pairs. Missing matches remain explicit.

### Delivery and acceptance

1. Verify authorization, scope, suppression, report filtering, geography reconciliation, legacy compatibility, and weight failure isolation in API tests.
2. Add the lazy Forecasts tab, link to it from Overview, and preserve the weight forecast display and barangay allocation note. Date controls for historical Analytics stay separate from the live map.
3. Show Lucena's boundaries, a text legend, a current snapshot timestamp, and a selected-barangay explanation with a keyboard-accessible table. Let users scroll the page normally on mobile. Confirm the chart and map fail independently, and verify the mobile layout and table/map selection.

## Follow-up implementation · Report forecast preview

The default map estimates cumulative first approvals beginning tomorrow in Manila. Open now displays the Phase 1 snapshot. Planning scenarios from six months to two years assume a stable approval rate.

- `GET /api/analytics/forecasts/report-history/` returns 12 complete Manila calendar months, oldest first. It uses the observed map's role scope and report exclusions, including resolved records in the history. The earliest recorded approval transition takes precedence over the legacy approval timestamp. Missing dates are excluded. Any small positive monthly bucket suppresses the entire series for restricted roles.
- The browser fits a daily rate from the first active month onward, requiring 12 approvals and at least three active months. With six or more months of history, it compares expanding and trailing three-month rates on three successive monthly holdouts. The recent window needs 12 approvals and over 10% lower absolute error. A rough range includes count dispersion and rate uncertainty. The same calculator processes independent development fixtures.
- Eligible rows with at least nine months since the first active month include optional `factors`. Visits, team-linked dispatches and rainfall span 13 complete months, with a one-month lag relative to the 12 approval buckets. Event days cover the same months as approvals. Upcoming published event days are offsets from today through day 28. Overlapping days count once. Historical events must have existed before the target month started. Small positive service counts suppress the affected series for restricted roles.
- Visits use distinct collection route/day pairs. Dispatches require an acknowledged or completed hotspot assignment on a truck with a team-linked shift at dispatch time. Rainfall uses one citywide point from the Open-Meteo historical precipitation API for non-commercial use. Only public weather is cached. Incomplete weather records disable that predictor.
- The browser fits standardized rates jointly using ridge regression. The factor model must improve the three monthly holdouts by more than 10% over the selected baseline. Signed contributions compare recent inputs with their typical levels in the baseline window. The combined absolute adjustment is limited to 40% of the baseline over the first 28 days. Subsequent days use the baseline alone. The demo supplies its own synthetic histories and event calendar.
- Open later estimates the stock of approved open reports on the horizon date. History rows include a scoped `backlog` with status, visible open count and estimated mean days to resolution when available. Suppressed inputs withhold the breakdown. The last 365 days of eligible reports contribute open time from the latest approval cycle, including ongoing cases. At least five valid closures are required. Undated or inconsistent cycles are excluded from the rate.
- The forecast assumes a constant per-report closure rate and uniform arrivals within each of two phases. Adjusted approvals apply for up to 28 days, then the baseline applies. The displayed expected resolutions reconcile the rounded ending stock with current open reports and the rounded new-approval forecast. Future reopenings and capacity changes are outside the model.
- The comparison uses today's eligible records and can reflect later edits or archival. Holdout months also inform baseline selection. Accuracy, interval coverage and associations require prospective validation by horizon. Future work includes incident deduplication and historical status reconstruction.

## Proposed Admin Route Builder connection

This is a future integration. Scrolling, playback and pin selection must never create schedules or dispatch teams.

1. After choosing a service date and barangay, an Admin could open **Review suggested stops**. Freeze the selected Manila date, barangay, zone references and forecast version in a draft. Subsequent timeline movement must leave the draft unchanged.
2. A read-only server endpoint should check Admin access and geographic scope, recompute or verify the forecast against real records, and reject demo, stale or suppressed inputs. Do not trust browser estimates or coordinates. Limit operational suggestions to the next 28 days initially.
3. Rank existing, truck-accessible collection stops near supported zones by expected open reports and recent verified service. Display the evidence, uncertainty and added travel. A grid center is an estimated area. Zones without verified stops or based only on neighboring zones should go to inspection review. Report counts cannot establish truck load.
4. Let the Admin accept or dismiss each suggestion and retain mandatory stops. Deduplicate by stop ID. Send only accepted stops and the assigned dumpsite to the existing `optimizeScheduleRoute({ dumpsite_id, stops })` in `driverWorkflowApi.js`. It orders the closed loop. Priority-aware arrival times would require a separate optimizer contract.
5. Compare the draft with the original route, flag local heuristic fallback, and verify shift time, vehicle capacity, access and overlapping schedules before explicit save. Preserve the existing dispatch authorization and log the source version and Admin decisions.

Acceptance checks should cover role and demo rejection on the server, stale drafts, duplicate stops, infeasible routes, unchanged schedules after cancel, and zero optimizer calls during timeline gestures.
