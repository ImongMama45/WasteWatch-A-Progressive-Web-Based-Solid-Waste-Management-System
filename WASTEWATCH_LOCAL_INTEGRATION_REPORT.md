# WasteWatch: Local Repository Integration Report

Date: 2026-12-06 (Asia/Manila)
Integration branch: `codex-integration`
Verdict: **INTEGRATION VALIDATED — PRIMARY BRANCH PROMOTION DEFERRED** (section 14)

Scope: local development only. No deployment, hosting configuration, production database or production migration was touched.

## 1. Initial repository state

| Item | State at start |
|---|---|
| Primary workspace | `D:\Coding\Waste Watch`, branch `codex-refactored` at `3fbad99` |
| `codex-refactored` | Two local commits ahead of GitHub (`origin/codex-refactored` still `fc6e4cb`): `3fecc8d` SMS Stage 1 foundation and Stage 2 phone management; `3fbad99` canonical phone uniqueness (adds unapplied migration `accounts/0017`) |
| Uncommitted work in the primary workspace | 85 modified and 142 untracked files: team-centered routes and Route Builder, Team Workspace, Operational Readiness, SetupGuide, notifications, CSRF enforcement, health endpoint, migrations `driver/0051` and `0052`, tests and reports |
| `codex-recovered` | `f75fada` on GitHub (Forecasts Phase 1 complete) |
| Other activity | During this work another session was active in the primary workspace (its own servers on port 8010 and the default Vite port, and a new `thesis-screenshots` tool downloading a Playwright browser). It was not interrupted. |

## 2. Integration summary

1. Created branch `codex-integration` from committed `codex-refactored` (`3fbad99`) in an isolated worktree, `D:\Coding\ww-integration`, and merged `codex-recovered` (`f75fada`). The merge was automatic with no conflicts: merge commit `2b5289e`.
2. Uncommitted, unfinished and approval-restricted work in the primary workspace was not committed or incorporated.
3. To prove the merge also works with that uncommitted work, a separate throwaway worktree (`D:\Coding\ww-integration-overlay`, never committed) laid a point-in-time snapshot of the primary workspace's uncommitted files over `2b5289e`. Its four overlapping files were three-way merged and `RouteBuilder.jsx` was resolved semantically (section 4). This overlay was tested and browser-verified.
4. `codex-integration` was pushed to GitHub. `codex-refactored` was not changed or pushed because its workspace is not clean and is in active use.

## 3. Branch and commit information

| Ref | Commit | Notes |
|---|---|---|
| `codex-refactored` (local) | `3fbad99` | Unchanged; 2 commits ahead of `origin/codex-refactored` (`fc6e4cb`), not pushed by this work |
| `codex-recovered` | `f75fada` | Unchanged |
| `codex-integration` | merge `2b5289e`, then this report | Parents: `3fbad99` and `f75fada` |
| `main` | `749d8b1` | Unchanged |

Publishing `codex-integration` also publishes the two SMS commits (`3fecc8d`, `3fbad99`) for the first time. They were scanned before pushing: no credentials, SMSGate details or private addresses; the only phone numbers are synthetic `0917000xxxx` test values; emails use `example.test`.

## 4. Conflict resolutions

Committed branches (`3fbad99` + `f75fada`): no conflicts.

Overlay with the uncommitted primary workspace (base `3fbad99`, workspace versus `2b5289e`):

| File | Result |
|---|---|
| `wastewatch/backend/analytics/services.py` | Clean |
| `wastewatch/backend/driver/views.py` | Clean (`preview_route` intact; `optimize-route` delegates to it) |
| `wastewatch/frontend/public/sw.js` | Clean (the workspace's API hardening already keeps forecast responses out of the cache) |
| `wastewatch/frontend/src/pages/admin/RouteBuilder.jsx` | Two conflicts, resolved semantically |

`RouteBuilder.jsx`:

1. Imports: keep both `SetupGuide` (workspace) and `ForecastRouteDraft` (Forecasts).
2. Effects block: keep the Forecasts hand-off effect, then the workspace's "Route Team Selection" section. The Forecasts side also carried the old "Intertwined Truck & Driver Selection" handlers (`handleTruckChange`, `handleDriverChange`, which call `setDriver`); the workspace had deliberately removed them when it moved to team-centered routes, and `setDriver` no longer exists there. They were **not** reintroduced.

The resolved file equals the workspace file plus exactly three additions: the `ForecastRouteDraft` import, the `forecastDraft` wrapper, and the hand-off effect. The hand-off sets only barangay, dumpsite, stops and the step; it never sets a team, truck, driver, days or shift. The resolved files are saved locally at `D:\Coding\WasteWatch_Recovery_Backups\2026-12-06\integration-resolution\` for reuse during promotion.

## 5. Preserved functionality

| Area | How it was confirmed |
|---|---|
| Forecasts (weight, observed reports, history, zones, holiday comparison, calendar pins, timeline) | Backend tests; browser on committed-only and overlay trees |
| Forecast route review and hand-off | Backend tests; frontend guard test; browser |
| Team-based Route Builder, SetupGuide | Overlay: `routeBuilderTeamFlow.test.js`, driver tests, browser (team mandatory and manual) |
| Manual route creation and other builder tabs | Overlay browser: plain builder, Scheduled Routes, Calendar |
| SMS and phone management | `sms` and `accounts` suites; PostgreSQL phone concurrency |
| Authentication and CSRF | `csrfClient.test.js`; browser sign-in through the CSRF token endpoint; CSRF origin allowlist enforced (section 7) |
| Collection schedules | Schedule, shift and public schedule tests; overlay driver suite |
| Governance | `FORECAST_ML_ENABLED=False`; `SMS_ENABLED=False`; `SMS_SANDBOX_ALLOWLIST_ONLY=True`; empty allowlist |

## 6. Backend and frontend test results

SQLite runs use Django's in-memory test database. PostgreSQL runs use a throwaway cluster (section 8). "By design" means `PostgresPhoneConcurrencyTests`, which assert PostgreSQL and fail on SQLite.

Committed integration (`2b5289e`):

| Check | Result |
|---|---|
| `manage.py check` | No issues |
| `makemigrations --check --dry-run` | No changes detected |
| SQLite: `analytics forecasting sms accounts` + `driver` schedule, shift-resolution and public-schedule tests | 268 tests: 249 pass, 19 by design |
| PostgreSQL: `analytics forecasting sms accounts.tests_phone_concurrency accounts.tests_phone_uniqueness` | 167/167 pass |
| Frontend `node --test` (utils, analytics, all page test folders) | 183/183 pass |
| Production build | Succeeds |

Overlay (committed integration + uncommitted primary workspace):

| Check | Result |
|---|---|
| `manage.py check`; `makemigrations --check` | No issues; no changes (includes `driver/0051`, `0052`, `accounts/0017`) |
| SQLite: `analytics forecasting sms accounts driver notifications news watcher wastewatch` | 855 tests, 22 failures, 25 skips. 21 are PostgreSQL-only tests that assert PostgreSQL (19 phone-concurrency, 2 notification concurrency) and pass on PostgreSQL. 1 is driver test_critical_invariants test_5 (400 != 201), which also fails on the pre-Forecasts baseline. No failure is attributable to the integration. |
| PostgreSQL: `driver.tests.test_pg_concurrency`, `test_pg_team_lock_order`, `news.tests_publication_postgres`, `accounts.test_reset_pg_sequences`, `analytics`, `forecasting`, `sms` | 128 tests: 127 pass, 1 SQLite-only skip (run together with the phone tests, which then erred from test ordering; see below) |
| PostgreSQL: `accounts.tests_phone_concurrency` alone | 19/19 pass |
| Frontend `node --test` (utils, analytics, page, API and news test folders, including `routeBuilderTeamFlow`, `csrfClient` and the forecast guard) | 331/331 pass |
| Production build | Succeeds |

Pre-existing failures, unrelated to the integration (each reproduced without the Forecasts merge):

- `driver.tests.test_critical_invariants.CriticalInvariantsRound2TestCase.test_5_allocation_and_override_viewsets_enforce_service_validation`: `400 != 201`. Fails identically on `3fbad99` plus the same uncommitted snapshot. This is the open issue already recorded in `CLAUDE.md` ("one driver test fails against an uncommitted team rule").
- Test isolation on PostgreSQL: when the uncommitted `driver.tests.test_pg_*` modules run in the same process before `accounts.tests_phone_concurrency`, they leave committed `Worker` and team rows behind and the phone tests' cleanup raises `ProtectedError` (38 errors). Run separately, both pass.
- From earlier reports: `watcher.tests.Step40A11DValidationTests.test_vote_identifier_and_type_validation` (`403 != 200`, also on `fc6e4cb`); 13 PostgreSQL errors in `driver.tests.test_shift_schedule_guards` (fixture writes 27 characters into `varchar(10)`).

## 7. Browser verification results

Method: headless Microsoft Edge over the Chrome DevTools Protocol (Node 22, no added dependencies). Isolated database per tree (new SQLite file, migrated from scratch). Synthetic data marked `[recovery-smoke]`: barangays Cotta and Isabang, 18 approvals in Cotta from September to November 2026, one dumpsite, one schedule with a verified stop, one ready driver-led team (`SMK-A`; migration `0039` also seeds six baseline teams without members). Throwaway Admin and driver accounts.

Overlay (team-based builder), backend on 127.0.0.1:8020, Vite on 3020: **34/34 checks passed, 0 console errors.**

| Requested step | Result |
|---|---|
| 1. Sign in as Administrator | Through the app's CSRF token endpoint and session login |
| 2–5. Forecasts tab, Open later, barangay, forecast date | Map, weight card (baseline fallback, ML disabled), report modes, barangay table, holiday pin with comparison; timeline moved by keyboard to day 7 |
| 6. Review suggested stops | Review screen with evidence and advisory notice; no route-draft or optimizer requests during map and timeline gestures |
| 7. Accept stops | Preview disabled until a stop is accepted |
| 8. Preview the route | Ordered loop returned; straight-line fallback labelled (no routing key) |
| 9. Continue into Route Builder | Opens the normal builder |
| 10. Prefilled barangay, dumpsite and stops | Cotta chip; dumpsite selected on the Dumpsite step; "Cotta market corner" on the Stops step |
| 11. Team selection manual and mandatory | No team preselected (even with exactly one ready team); Next disabled until a team is chosen; manual choice enables Next |
| 12. No operational records before save | Schedule count 1 → 1 after review, preview, hand-off and stepping through the builder |
| Ordinary Route Builder | Plain builder (no team preselected, Next disabled), Scheduled Routes and Calendar tabs render |
| Stale review | Forged review token rejected with `409` |

Mobile layout of the review screen (390 px) has no page overflow. Screenshots and `results.json` are saved at `D:\Coding\WasteWatch_Recovery_Backups\2026-12-06\integration-resolution\browser-run-final\`.

The committed-only integration code was browser-verified earlier on `codex-recovered` (24/24, see `FORECASTS_PHASE_1_COMPLETION_REPORT.md`); the merge added no Forecasts code changes.

CSRF finding (expected behaviour, not a defect): with the workspace's CSRF enforcement, local session login is only accepted from the trusted origin list, which is port 3000 locally. The test frontend on port 3020 was rejected (`403`) until a test-only settings module outside the repository added `http://127.0.0.1:3020`. Running the frontend on another port locally therefore needs that origin trusted.

## 8. Local PostgreSQL compatibility

- A throwaway PostgreSQL 17.5 cluster (`initdb` in a temporary folder, 127.0.0.1:55434, test-only role, trust authentication) held only Django test databases. The existing PostgreSQL 17 service on 5432 and its data were not touched, and no `migrate` ran against any non-test database. The cluster is stopped.
- Results are in section 6. PostgreSQL-specific suites (phone concurrency, team lock order, schedule concurrency, news publication, sequence reset) pass on PostgreSQL.
- No local PostgreSQL credentials exist in the workspace configuration (`DATABASE_URL` is unset; SQLite is the local default). To use a local PostgreSQL database, set `DATABASE_URL` in the worktree's `.env` (value not recorded here).

## 9. Local workspace locations

| Location | Purpose |
|---|---|
| `D:\Coding\Waste Watch` | Primary workspace (`codex-refactored` + uncommitted work). Unchanged by this integration. |
| `D:\Coding\ww-integration` | `codex-integration` worktree. Gitignored `.env` with a development-only `SECRET_KEY` and `DEBUG=True`; `node_modules` is a junction to the recovery worktree's install; the backend uses the recovery worktree's virtualenv (identical requirements). |
| `D:\Coding\ww-codex-recovered` | `codex-recovered` worktree with its own venv and `node_modules` |
| `D:\Coding\ww-integration-overlay` | Throwaway overlay proof (detached, uncommitted). Contains a snapshot of the primary workspace's uncommitted files; safe to remove after promotion (`git worktree remove`; unlink its `node_modules` junction first). |
| `D:\Coding\ww-workspace-baseline` | Throwaway baseline used to classify the pre-existing driver failure; same removal notes |
| `D:\Coding\WasteWatch_Recovery_Backups\2026-12-06` | Recovery backups, plus `integration-resolution\` (resolved files, browser evidence) |

## 10. Application startup instructions

Runtime: Python 3.13 (virtualenv), Node.js 22 on `PATH` (required by the forecast route review, which runs `node analytics/route_zones.mjs`).

Integration branch, until promotion (stop the primary workspace's servers first, or use other ports; see the CSRF note in section 7):

```bash
# backend, from D:\Coding\ww-integration\wastewatch\backend
D:/Coding/ww-codex-recovered/wastewatch/backend/venv/Scripts/python.exe manage.py runserver 127.0.0.1:8000

# frontend, from D:\Coding\ww-integration\wastewatch\frontend
npm run dev    # port 3000, proxies /api to 127.0.0.1:8000
```

The integration worktree has no database yet. Its code includes migration `accounts/0017` (from `codex-refactored`), which is unapplied in the primary workspace's `db.sqlite3` and needs release authorization. Do not point the integrated code at that database or migrate it. For local work, create a separate database in the worktree (`manage.py migrate` against the worktree's own new `db.sqlite3`) or use a copy, and create accounts with `manage.py createsuperuser`.

After promotion into the primary workspace: `npm ci` in `wastewatch/frontend` (Leaflet 1.9.4 is new), then the usual `./venv/Scripts/python.exe manage.py runserver` and `npm run dev`.

Environment variables read by the code (names only):

- Backend core: `SECRET_KEY` (required), `DEBUG`, `DATABASE_URL` (unset = SQLite), `FRONTEND_URL`, `ALLOWED_HOSTS`, `ENABLE_SANITATION_TEAMS`
- Media and email: `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`, `EMAIL_BACKEND`, `EMAIL_HOST`, `EMAIL_PORT`, `EMAIL_USE_TLS`, `EMAIL_HOST_USER`, `EMAIL_HOST_PASSWORD`, `DEFAULT_FROM_EMAIL`
- Routing: `ORS_API_KEY` (backend, optional; without it routes are ordered by straight-line distance), `VITE_ORS_API_KEY` (frontend, optional)
- SMS (keep defaults): `SMS_ENABLED` (False), `SMS_SANDBOX_ALLOWLIST_ONLY` (True), `SMS_SANDBOX_ALLOWLIST` (empty)
- Development tools: `WASTEWATCH_DEMO_PASSWORD` (only for `seed_demo_accounts`), `DJANGO_SUPERUSER_PHONE_NUMBER` (optional, `createsuperuser`)
- Hosting-only (not needed locally): `RENDER`, `RENDER_EXTERNAL_HOSTNAME`, `VERCEL_FRONTEND_URL`, `VITE_API_URL`; frontend optional `VITE_CENRO_FB_PAGE_URL`

## 11. GitHub synchronization results

| Branch | Local | Remote | Action |
|---|---|---|---|
| `codex-integration` | see final commit | must match | Pushed (new branch, no force) |
| `codex-refactored` | `3fbad99` | `fc6e4cb` | Not pushed (not updated by this work) |
| `codex-recovered` | `f75fada` | `f75fada` | Unchanged |
| `main` | `749d8b1` | `749d8b1` | Unchanged |

Verify: `git rev-parse codex-integration` equals `git ls-remote origin refs/heads/codex-integration`.

## 12. Remaining integration blockers

1. **Primary workspace not clean and in active use.** Promotion into `codex-refactored` must wait until its owner commits the in-progress workstreams. Procedure:

   ```bash
   # 1. In D:\Coding\Waste Watch, after the workstreams are committed and the tree is clean:
   git status --short                       # must be empty
   # 2. Merge the integration branch into codex-refactored in a detached worktree:
   git worktree add --detach D:/Coding/ww-promote codex-refactored
   cd D:/Coding/ww-promote
   git merge --no-ff codex-integration -m "Merge codex-integration: Forecasts Phase 1"
   # RouteBuilder.jsx conflicts: use the resolution in section 4
   # (reference copy: D:\Coding\WasteWatch_Recovery_Backups\2026-12-06\integration-resolution\)
   # 3. Validate there (section 6 commands), then in D:\Coding\Waste Watch:
   git merge --ff-only <merge commit SHA>
   cd wastewatch/frontend && npm ci
   # 4. Push codex-refactored without force when the owner decides to publish it.
   git worktree remove D:/Coding/ww-promote
   ```

2. **Migration `accounts/0017`** must remain unapplied to existing databases until release authorization (already true of committed `codex-refactored`).
3. **Local disk space on C:** C: was full during this work (an unrelated Playwright download was in progress). Tool caches and temporary files on C: affect builds and tests; free space there before heavy work.

## 13. Deferred development tasks (not implemented)

- Render deployment compatibility of the Node-based forecast route computation (backend host needs Node and the frontend source tree; otherwise the endpoint returns `503`)
- Production infrastructure and environment configuration
- Backend Node.js architectural refactoring
- Mandatory stop retention in forecast drafts
- Comparison with an existing route
- Priority-aware arrival times
- Audit logging of forecast source version and Admin decisions
- Production road routing verification (`ORS_API_KEY`)
- Pre-existing backend test defects listed in section 6

## 14. Final integration verdict

**INTEGRATION VALIDATED — PRIMARY BRANCH PROMOTION DEFERRED**

The committed branches merge cleanly, and the merged code passes its checks on SQLite and PostgreSQL, the frontend tests and the build. Combined with the primary workspace's uncommitted work, the integration also builds, passes the relevant suites (except pre-existing failures reproduced without it), and the full Forecasts-to-Route-Builder workflow works in a browser with team selection manual and mandatory and no records created before save. `codex-integration` is on GitHub. Promotion into `codex-refactored` is deferred because that workspace holds uncommitted, partly approval-restricted work and another session was actively using it.
