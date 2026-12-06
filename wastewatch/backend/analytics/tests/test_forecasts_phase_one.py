import json
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

from rest_framework.test import APITestCase

from accounts.models import Barangay, User
from analytics.forecast_reports import MANILA, barangay_geometry_codes, nearby_candidates
from analytics.report_factors import fit_holidays, holiday_dates, holiday_models
from driver.models import CollectionSchedule, CrewShift, DriverShift, PickupStatus, SanitationTeam, Truck
from events.models import MunicipalEvent
from watcher.models import GarbageHotspot, GarbageReport, HotspotIntervention, ReportStatus, ReportStatusHistory, StopValidation


OBSERVED = '/api/analytics/forecasts/observed-reports/'
HISTORY = '/api/analytics/forecasts/report-history/'
WEIGHT = '/api/analytics/forecasts/weight/'
ZONES = '/api/analytics/forecasts/report-zones/'


class ForecastPhaseOneTests(APITestCase):
    @patch.dict('os.environ', {'ORS_API_KEY': ''})
    @patch('analytics.report_factors.rainfall', return_value=None)
    @patch('analytics.forecast_reports.timezone.now')
    def test_forecast_route_preview_is_verified_scoped_and_read_only(self, now, rain):
        from dumpsite.models import Dumpsite
        lat, lng = 13.92251, 121.61523
        for month in [8, 9, 10]:
            now.return_value = datetime(2026, month, 1, tzinfo=MANILA)
            for i in range(6):
                GarbageReport.objects.create(barangay=self.cotta, latitude=lat, longitude=lng,
                    approved_at=now(), status='resolved' if i < 3 else 'approved',
                    resolved_at=now()+timedelta(days=15) if i < 3 else None)
        now.return_value = datetime(2026,12,1,tzinfo=MANILA)
        site = Dumpsite.objects.create(name='Start', barangay=self.cotta, latitude=lat+.01, longitude=lng)
        # Real schedules store the dumpsite origin at waypoints[0]; stop_order N maps to waypoints[N].
        origin = dict(type='dumpsite', dumpsite_id=site.pk, label=site.name, lat=lat+.01, lng=lng)
        stops = [dict(stop_id=k, lat=lat, lng=lng, barangay_id=self.cotta.pk) for k in ['a','b']]
        # Verified, but the stop belongs to another barangay: must never be suggested for Cotta.
        stops.append(dict(stop_id='c', lat=lat, lng=lng, barangay_id=self.isabang.pk))
        points = [origin, *stops]
        # Saving a schedule creates PENDING_INSPECTION rows for the active day (sync_pickup_statuses),
        # so record the collection outcome on those rows instead of inserting duplicates.
        schedule = CollectionSchedule.objects.create(start_time='08:00', end_time='16:00', waypoints=points)
        for order, p in enumerate(stops, start=1):
            StopValidation.objects.update_or_create(schedule=schedule, stop_order=order, collection_date=now().date(),
                defaults=dict(barangay=self.cotta, stop_id=p['stop_id'], collection_timestamp=now(),
                post_validation_timestamp=now(), collection_latitude=lat, collection_longitude=lng,
                current_status='COLLECTION_REPORTED' if p['stop_id'] == 'b' else 'VERIFIED_COLLECTED'))
        base = dict(source='observed', date='2026-12-08', barangay_id=self.cotta.pk)
        def call(**extra):
            return self.client.post('/api/analytics/forecasts/route-draft/', {**base, **extra}, format='json')
        self.client.force_authenticate(self.users['driver'])
        self.assertEqual(call().status_code,403)
        self.client.force_authenticate(self.users['admin'])
        self.assertEqual(call(source='demo').status_code,400)
        self.assertEqual(call(date='2027-01-01').status_code,400)
        review = call()
        self.assertEqual(review.status_code,200, review.data)
        self.assertEqual([s['stop_id'] for s in review.data['stops']], ['a'])
        opts = dict(review=review.data['review'], dumpsite_id=site.pk)
        self.assertEqual(call(stop_ids=['b'], **opts).status_code,400)
        self.assertEqual(call(stop_ids=['c'], **opts).status_code,400)
        self.assertEqual(call(stop_ids=['a','a'], **opts).status_code,400)
        self.assertEqual(call(stop_ids=['a'], **opts).data['stops'][0]['lat'],lat)
        schedule.refresh_from_db()
        self.assertEqual(schedule.waypoints,points)
        self.assertEqual(CollectionSchedule.objects.count(),1)
        StopValidation.objects.filter(stop_id='a').update(collection_latitude=0)
        self.assertEqual(call(stop_ids=['a'], **opts).status_code,409)

    @patch.dict('os.environ', {'ORS_API_KEY': ''})
    @patch('analytics.report_factors.rainfall', return_value=None)
    def test_route_draft_rejects_bad_requests_handles_thin_data_and_never_writes(self, rain):
        from django.utils import timezone
        from dumpsite.models import Dumpsite
        url = '/api/analytics/forecasts/route-draft/'
        today = timezone.now().astimezone(MANILA).date()
        base = dict(source='observed', date=(today + timedelta(days=7)).isoformat(), barangay_id=self.isabang.pk)
        tracked = (CollectionSchedule, StopValidation, PickupStatus, GarbageReport, ReportStatusHistory, Dumpsite)
        before = {m.__name__: m.objects.count() for m in tracked}

        self.assertIn(self.client.post(url, base, format='json').status_code, (401, 403))
        for role in ('watcher', 'driver', 'citizen', 'brgy_official', 'dumpsite'):
            self.client.force_authenticate(self.users[role])
            self.assertEqual(self.client.post(url, base, format='json').status_code, 403, role)

        self.client.force_authenticate(self.users['admin'])
        bad = [
            {**base, 'stops': []},
            {**base, 'barangay_id': str(self.isabang.pk)},
            {**base, 'barangay_id': True},
            {**base, 'date': today.isoformat()},
            {**base, 'date': (today + timedelta(days=29)).isoformat()},
            {**base, 'date': 'not-a-date'},
            {**base, 'barangay_id': 999999},
            {k: v for k, v in base.items() if k != 'source'},
            {**base, 'review': 'x', 'stop_ids': [], 'dumpsite_id': 1},
            {**base, 'review': 'x', 'stop_ids': ['a'], 'dumpsite_id': '1'},
        ]
        for payload in bad:
            self.assertEqual(self.client.post(url, payload, format='json').status_code, 400, payload)
        self.assertEqual(self.client.post(url, [base], format='json').status_code, 400)
        self.assertEqual(self.client.post(url + '?barangay_id=1', base, format='json').status_code, 400)
        forged = self.client.post(url, {**base, 'review': 'forged', 'stop_ids': ['a'], 'dumpsite_id': 1}, format='json')
        self.assertEqual(forged.status_code, 409)

        # Isabang has three approvals: too little history to project, so nothing is suggested.
        thin = self.client.post(url, base, format='json')
        self.assertEqual(thin.status_code, 200, thin.data)
        self.assertFalse(thin.data['eligible'])
        self.assertEqual((thin.data['stops'], thin.data['zones']), ([], 0))
        self.assertEqual(thin['Cache-Control'], 'private, no-store')
        self.assertTrue(thin.data['review'])

        self.assertEqual({m.__name__: m.objects.count() for m in tracked}, before)

    def test_named_holidays_match_movable_dates_and_require_recent_confirmation(self):
        first = datetime(2020, 1, 1).date()
        start, end = first.replace(year=2025), first.replace(year=2026)
        names = {}
        for day, title in holiday_dates(first, end - timedelta(days=1)):
            names.setdefault(day, set()).add(title)
        counts = {first + timedelta(days=i): 8 for i in range((end-first).days)}
        for d, titles in names.items():
            counts[d] = 4 if 'Good Friday' in titles else 12
        def models(excluded=None):
            return holiday_models(counts, names, excluded or set(), start, end)
        result = models()
        self.assertNotIn('years', result['holidayEvidence']['Christmas Day'])
        masked = dict(counts)
        masked[datetime(2024, 12, 18).date()] = 2
        public = holiday_models(masked, names, set(), start, end, show_years=True)
        self.assertEqual(public['holidayEvidence']['Christmas Day']['years'][-2:], [[2024], [2025, 12, 8]])
        self.assertLess(result['holidaySpecific']['Good Friday']['shift'], 0)
        self.assertGreater(result['holidaySpecific']['Christmas Day']['shift'], 0)
        self.assertGreater(result['holiday']['shift'], 0)
        excluded = {d for d in names if d.year < 2023}
        self.assertEqual(models(excluded)['holidaySpecific'], {})
        for d in names:
            if d.year >= 2024 and 'Christmas Day' in names[d]:
                counts[d] = 4
        self.assertNotIn('Christmas Day', models()['holidaySpecific'])
        self.assertEqual(models()['holidayEvidence']['Christmas Day']['reason'], 'direction')

    def test_holidays_require_a_repeatable_local_pattern_on_matched_days(self):
        start, end = datetime(2025, 12, 1).date(), datetime(2026, 12, 1).date()
        holidays = {d for d, _ in holiday_dates(start, end - timedelta(days=1))}
        days = [start + timedelta(days=i) for i in range((end - start).days)]

        def fit(counts, events=None):
            return fit_holidays(counts, holidays, events or set(), start, end)

        ordinary = {d: 5 + d.weekday() for d in days}
        self.assertIsNone(fit(ordinary))
        for sign in (-1, 1):
            counts = {d: n + (4 * sign if d in holidays else 0) for d, n in ordinary.items()}
            result = fit(counts)
            self.assertEqual(set(result), {'matched', 'shift', 'frequency'})
            self.assertGreater(sign * result['shift'], 0)
            self.assertLessEqual(abs(result['shift']), .4)
            self.assertIsNone(fit(counts, holidays))
            self.assertIsNone(fit({d: counts[d] for d in days[-100:]}))
        for d in sorted(holidays)[-5:]:
            counts[d] = ordinary[d] - 4
        self.assertIsNone(fit(counts))

    @classmethod
    def setUpTestData(cls):
        cls.cotta = Barangay.objects.create(name='Cotta')
        cls.isabang = Barangay.objects.create(name='Isabang')
        cls.unmapped = Barangay.objects.create(name='Unmatched boundary')
        cls.users = {
            role: User.objects.create(username=role, email=f'{role}@example.test', role=role, barangay=cls.cotta)
            for role in ('admin', 'watcher', 'driver', 'citizen', 'brgy_official', 'dumpsite')
        }
        cls.unassigned = User.objects.create(username='unassigned', email='unassigned@example.test', role='citizen')

        def report(barangay, status=ReportStatus.APPROVED, **extra):
            GarbageReport.objects.create(barangay=barangay, status=status, **extra)

        report(cls.cotta, address='Private location')
        for _ in range(3):
            report(cls.isabang)
        report(cls.cotta, ReportStatus.PENDING)
        report(cls.cotta, ReportStatus.RESOLVED)
        report(cls.cotta, ReportStatus.REJECTED)
        report(cls.cotta, is_archived=True)
        report(cls.cotta, is_watcher_spot=True)
        report(cls.cotta, reported_user=cls.users['driver'])
        report(None)

    @patch('analytics.forecast_reports.timezone.now')
    def test_spatial_history_is_scoped_grouped_and_suppressed(self, now):
        now.return_value = datetime(2026, 12, 3, tzinfo=MANILA)
        october = datetime(2026, 10, 1, tzinfo=MANILA)
        self.client.force_authenticate(self.users['citizen'])
        self.assertEqual(self.client.get(ZONES).status_code, 400)
        self.assertEqual(self.client.get(ZONES, {'barangay_id': self.isabang.id}).status_code, 403)
        for lon in (121.61521, 121.61522, 121.61523, 121.61666, 1, None):
            obj = GarbageReport.objects.create(
                barangay=self.cotta, latitude=13.92251, longitude=lon,
                status=ReportStatus.RESOLVED, approved_at=october,
            )
            GarbageReport.objects.filter(pk=obj.pk).update(created_at=october)
        params = {'barangay_id': self.cotta.id}
        result = self.client.get(ZONES, params)
        self.assertEqual(result['Cache-Control'], 'private, no-store')
        self.assertEqual(result.json()['total'], 6)
        self.assertEqual(result.json()['zones'], [{
            'center': [13.92255, 121.61527], 'count': 3,
            'signals': {'reports': [0, 3], 'visits': None, 'dispatches': None},
        }])
        GarbageReport.objects.filter(pk=obj.pk).update(approved_at=october.replace(month=11))
        self.assertEqual(self.client.get(ZONES, params).data['status'], 'suppressed')
        self.client.force_authenticate(self.users['brgy_official'])
        self.assertEqual(self.client.get(ZONES, params).json()['zones'], result.json()['zones'])
        self.client.force_authenticate(self.users['dumpsite'])
        self.assertEqual(self.client.get(ZONES, params).status_code, 403)

    @patch('analytics.forecast_reports.timezone.now')
    def test_zone_signals_use_local_collections_and_team_dispatches_only(self, now):
        lat, lon = 13.92251, 121.61523
        now.return_value = datetime(2026, 7, 1, tzinfo=MANILA)
        truck = Truck.objects.create(plate_number='PRIVATE', model='Test')
        schedule = CollectionSchedule.objects.create(truck=truck, start_time='08:00', end_time='16:00')
        shift = DriverShift.objects.create(driver=self.users['driver'], truck=truck)
        CrewShift.objects.create(driver_shift=shift, team=SanitationTeam.objects.create(name='Team', code='T'))
        hotspot = GarbageHotspot.objects.create(name='Test', barangay=self.cotta, latitude=lat, longitude=lon)
        for i, day in enumerate([1, 1, 2, 3, 4]):
            when = now().replace(day=day)
            StopValidation.objects.create(
                barangay=self.cotta, schedule=schedule, stop_order=i + 1,
                collection_date=when.date(), collection_timestamp=when,
                collection_latitude=lat, collection_longitude=lon if day < 4 else None,
                current_status='VERIFIED_COLLECTED',
            )
        for month, n in [(7, 3), (10, 6)]:
            now.return_value = now().replace(month=month)
            for _ in range(n):
                GarbageReport.objects.create(barangay=self.cotta, latitude=lat, longitude=lon,
                                             status='approved', approved_at=now())
        for status in ['collected'] * 3 + ['cancelled']:
            HotspotIntervention.objects.create(hotspot=hotspot, truck=truck, intervention_type='dispatch', status=status)
        now.return_value = now().replace(month=12)
        self.client.force_authenticate(self.users['admin'])
        def signals():
            return self.client.get(ZONES, {'barangay_id': self.cotta.id}).json()['zones'][0]['signals']
        self.assertEqual(signals(), {'reports': [3, 6], 'visits': [3, 0], 'dispatches': [0, 3]})
        # Never reveal a singleton older bucket by subtracting both quarters.
        now.return_value = now().replace(month=4)
        GarbageReport.objects.create(barangay=self.cotta, latitude=lat, longitude=lon,
                                     status='approved', approved_at=now())
        now.return_value = now().replace(month=12)
        self.assertIsNone(signals()['reports'])

    @patch('analytics.forecast_reports.timezone.now')
    def test_nearby_uses_two_visible_neighbors_and_never_targets_private_cells(self, now):
        now.return_value = datetime(2026, 10, 10, tzinfo=MANILA)
        for lon in (121.57218, 121.57496):
            for _ in range(4):
                GarbageReport.objects.create(barangay=self.isabang, status='approved',
                                             latitude=13.9455, longitude=lon, approved_at=now())
        now.return_value = now().replace(month=12)
        self.client.force_authenticate(self.users['driver'])
        def result():
            return self.client.get(ZONES, {'barangay_id': self.isabang.pk}).json()
        data = result()
        candidate, = data['nearby']
        self.assertEqual(candidate['center'], [13.9455, 121.57357])
        self.assertEqual([s['meters'] for s in candidate['neighbors']], [150, 150])
        self.assertEqual(len(data['zones']), 2)
        counts = {tuple(s['center']): 4 for s in data['zones']}
        self.assertFalse(nearby_candidates(counts, lambda *args: False))
        now.return_value = now().replace(month=10)
        GarbageReport.objects.create(barangay=self.isabang, status='approved',
                                     latitude=13.9455, longitude=121.57357, approved_at=now())
        now.return_value = now().replace(month=12)
        self.assertEqual(result()['nearby'], [])
        self.assertEqual(result()['zones'], data['zones'])

    def test_snapshot_roles_and_suppression(self):
        for role, expected in {
            'admin': {self.cotta.id: 1, self.isabang.id: 3, self.unmapped.id: 0},
            'watcher': {self.cotta.id: None, self.isabang.id: 3, self.unmapped.id: 0},
            'driver': {self.cotta.id: None, self.isabang.id: 3, self.unmapped.id: 0},
            'citizen': {self.cotta.id: None},
            'brgy_official': {self.cotta.id: 1},
        }.items():
            with self.subTest(role=role):
                self.client.force_authenticate(self.users[role])
                result = self.client.get(OBSERVED, {'barangay_id': self.isabang.id, 'date_to': '2025-01-01'})
                self.assertEqual(result.status_code, 200)
                self.assertEqual(result.data['schema_version'], 1)
                self.assertEqual(result.data['period'], 'current_snapshot')
                self.assertEqual(result.data['timezone'], 'Asia/Manila')
                self.assertTrue(result.data['as_of'].endswith('+08:00'))
                self.assertEqual(result['Cache-Control'], 'private, no-store')
                rows = {row['barangay_id']: row for row in result.data['barangays']}
                self.assertEqual({key: row['value'] for key, row in rows.items()}, expected)
                self.assertEqual(rows[self.cotta.id]['status'], 'suppressed' if expected[self.cotta.id] is None else 'observed')
                self.assertEqual(rows[self.cotta.id]['geometry_code'], barangay_geometry_codes()['cotta'])
                if self.unmapped.id in rows:
                    self.assertEqual(rows[self.unmapped.id]['status'], 'zero')
                    self.assertIsNone(rows[self.unmapped.id]['geometry_code'])
                self.assertNotContains(result, 'Private location')

    def test_denied_accounts(self):
        for user in (None, self.unassigned, self.users['dumpsite']):
            self.client.force_authenticate(user)
            for url in (OBSERVED, WEIGHT, HISTORY):
                self.assertIn(self.client.get(url).status_code, (401, 403) if user is None else (403,))

    @patch('analytics.forecast_reports.timezone.now')
    def test_resolution_speed_includes_open_time_and_latest_cycle_only(self, now):
        area = self.unmapped
        today = datetime(2026, 12, 15, tzinfo=MANILA)
        now.return_value = today - timedelta(days=20)
        def backlog(role):
            self.client.force_authenticate(self.users[role])
            rows = self.client.get(HISTORY).data['barangays']
            return next(r['backlog'] for r in rows if r['barangay_id'] == area.pk)

        for _ in range(4):
            GarbageReport.objects.create(barangay=area, status='resolved', approved_at=now(),
                                         resolved_at=now() + timedelta(days=10))
        # Invalid or missing durations must not be counted as fast closures.
        GarbageReport.objects.create(barangay=area, status='resolved', approved_at=now())
        GarbageReport.objects.create(barangay=area, status='resolved', approved_at=now(),
                                     resolved_at=now() - timedelta(days=1))
        reopened = GarbageReport.objects.create(barangay=area, status='approved', approved_at=now())
        legacy = GarbageReport.objects.create(barangay=area, status='resolved')
        for report in (reopened, legacy):
            ReportStatusHistory.objects.create(report=report, new_status='approved')
        now.return_value = today
        self.assertEqual(backlog('admin'), {'status': 'insufficient', 'open': 1})
        now.return_value = today - timedelta(days=10)
        for report in (reopened, legacy):
            ReportStatusHistory.objects.create(report=report, new_status='resolved')
        now.return_value = today - timedelta(days=5)
        ReportStatusHistory.objects.create(report=reopened, new_status='approved')
        now.return_value = today
        # Five 10-day resolutions plus five open days, divided by five closures.
        self.assertEqual(backlog('admin'), {'status': 'available', 'open': 1, 'mean_days': 11})
        self.assertEqual(backlog('driver'), {'status': 'suppressed'})

    @patch('analytics.report_factors.rainfall', return_value=[10] * 13)
    @patch('analytics.forecast_reports.timezone.now')
    def test_forecast_factors_are_deduplicated_and_scoped(self, now, weather):
        driver = self.users['driver']
        for month in (1, 2, 3):
            now.return_value = datetime(2026, month, 10, tzinfo=MANILA)
            for _ in range(4):
                GarbageReport.objects.create(barangay=self.cotta, status='approved', approved_at=now())
        truck = Truck.objects.create(plate_number='PRIVATE', model='Test')
        schedule = CollectionSchedule.objects.create(truck=truck, start_time='08:00', end_time='16:00')
        shift = DriverShift.objects.create(driver=driver, truck=truck)
        team = SanitationTeam.objects.create(name='Private team', code='TEST')
        CrewShift.objects.create(driver_shift=shift, team=team)
        hotspot = GarbageHotspot.objects.create(name='Test', barangay=self.cotta, latitude=0, longitude=0)
        for status in ('collected', 'cancelled'):
            HotspotIntervention.objects.create(hotspot=hotspot, truck=truck, intervention_type='dispatch', status=status)
        PickupStatus.objects.create(barangay=self.cotta, driver=driver, schedule=schedule,
                                    status='COMPLETED', collected_at=now())
        StopValidation.objects.create(barangay=self.cotta, schedule=schedule, stop_order=1,
                                      collection_date=now().date(), collection_timestamp=now(),
                                      current_status='VERIFIED_COLLECTED')
        for area, day in ((None, 4), (self.cotta, 4), (self.isabang, 5)):
            begins = datetime(2026, 12, day, tzinfo=MANILA)
            event = MunicipalEvent.objects.create(
                title='Cleanup', description='Test event', location='Lucena',
                status='published', start_datetime=begins, end_datetime=begins + timedelta(days=1),
            )
            if area:
                event.barangays.add(area)
        MunicipalEvent.objects.create(title='PRIVATE draft', description='Test', location='Test',
                                      start_datetime=begins, end_datetime=begins + timedelta(days=1))
        now.return_value = datetime(2026, 12, 3, tzinfo=MANILA)
        for role in ('brgy_official', 'citizen'):
            self.client.force_authenticate(self.users[role])
            result = self.client.get(HISTORY, {'barangay_id': self.isabang.pk})
            self.assertNotContains(result, 'PRIVATE')
            markers = result.data['calendar']
            local = [e for e in markers if e['kind'] == 'event']
            self.assertEqual([e['areas'] for e in local], [[], [self.cotta.id]])
            self.assertEqual([(e['start'], e['end']) for e in local], [(1, 1), (1, 1)])
            self.assertTrue(any(e['title'] == 'Christmas Day' and e['start'] == 22 for e in markers))
            row, = result.data['barangays']
            signals = row['factors']
            self.assertEqual(signals['upcoming'], [1])
            self.assertEqual(signals['rain'], weather.return_value)
            for key in ('visits', 'dispatches'):
                if role == 'citizen':
                    self.assertIsNone(signals[key])
                else:
                    self.assertEqual(signals[key][4], 1)
                    self.assertEqual(sum(signals[key]), 1)

    @patch('analytics.forecast_reports.timezone.now')
    def test_forecast_uses_first_approval_and_protects_small_history_buckets(self, now):
        now.return_value = datetime(2026, 12, 3, tzinfo=MANILA)
        october = datetime(2026, 10, 1, tzinfo=MANILA)
        november = datetime(2026, 11, 1, tzinfo=MANILA)
        GarbageReport.objects.update(created_at=october, approved_at=november)
        resolved = GarbageReport.objects.get(status=ReportStatus.RESOLVED)
        for date in (october, november):
            entry = ReportStatusHistory.objects.create(report=resolved, new_status=ReportStatus.APPROVED)
            ReportStatusHistory.objects.filter(pk=entry.pk).update(timestamp=date)
        GarbageReport.objects.create(barangay=self.cotta, status=ReportStatus.APPROVED, approved_at=now())
        for role in ('admin', 'brgy_official', 'citizen', 'driver', 'watcher'):
            self.client.force_authenticate(self.users[role])
            result = self.client.get(HISTORY, {'barangay_id': self.isabang.id})
            self.assertEqual(result.status_code, 200)
            self.assertEqual(result['Cache-Control'], 'private, no-store')
            rows = {row['barangay_id']: row for row in result.data['barangays']}
            cotta = rows[self.cotta.id]
            if role in ('admin', 'brgy_official'):
                self.assertEqual(cotta['months'], [0] * 10 + [1, 1])
            else:
                self.assertEqual(cotta['status'], 'suppressed')
                self.assertIsNone(cotta['months'])
            if role in ('brgy_official', 'citizen'):
                self.assertEqual(list(rows), [self.cotta.id])
            else:
                self.assertEqual(rows[self.isabang.id]['months'], [0] * 11 + [3])

    @patch('analytics.services.get_waste_forecast')
    def test_weight_scope_and_legacy_response(self, service):
        service.return_value = {'sufficient': False, 'reason': 'not_enough_data'}
        self.client.force_authenticate(self.users['citizen'])
        for foreign_id in (self.isabang.id, 999999):
            self.assertEqual(self.client.get(WEIGHT, {'barangay_id': foreign_id}).status_code, 403)
        self.assertFalse(service.called)
        result = self.client.get(WEIGHT, {'barangay_id': 'all'})
        self.assertEqual(result.data['barangay_id'], self.cotta.id)
        self.assertEqual(result.data['forecast'], service.return_value)
        self.assertEqual(self.client.get('/api/analytics/live/').data['forecast'], result.data['forecast'])
        self.assertNotIn('forecast', self.client.get('/api/analytics/live/', {'include_forecast': '0'}).data)

    @patch('analytics.services.get_waste_forecast', side_effect=RuntimeError('test failure'))
    def test_chart_failure_is_isolated(self, _service):
        self.client.force_authenticate(self.users['admin'])
        with self.assertLogs('analytics.services', level='ERROR'):
            for url in (WEIGHT, '/api/analytics/live/'):
                result = self.client.get(url)
                self.assertEqual(result.status_code, 200)
                self.assertEqual(result.data['forecast']['reason'], 'service_unavailable')
        self.assertEqual(self.client.get(OBSERVED).status_code, 200)

    def test_geometry_matches_the_shipped_map(self):
        path = Path(__file__).resolve().parents[3] / 'frontend' / 'public' / 'data' / 'lucena_barangays.geojson'
        features = json.loads(path.read_text(encoding='utf-8'))['features']
        frontend = {feature['properties']['brgy_name'].strip().casefold(): feature['properties']['brgy_code'] for feature in features}
        self.assertEqual(frontend, barangay_geometry_codes())
        self.assertEqual(len(set(frontend.values())), len(features))
