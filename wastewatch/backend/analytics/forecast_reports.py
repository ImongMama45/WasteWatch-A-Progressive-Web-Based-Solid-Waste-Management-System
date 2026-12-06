import json
from collections import Counter, defaultdict
from datetime import timedelta
from functools import lru_cache
from math import hypot
from pathlib import Path
from zoneinfo import ZoneInfo

from django.db.models import Count, OuterRef, Q, Subquery
from django.db.models.functions import Coalesce, TruncDate
from django.utils import timezone

from accounts.models import Barangay
from watcher.geofence import detect_barangay_name
from watcher.models import GarbageReport, IssueType, ReportStatus, ReportStatusHistory
from watcher.models import StopValidation, StopValidationStatus
from .report_factors import add_report_factors, month_index, team_dispatches, timeline_calendar


MANILA = ZoneInfo('Asia/Manila')
MINIMUM_PUBLIC_COUNT = 3
CITY_BOUNDARIES = Path(__file__).resolve().parent.parent / 'watcher' / 'data' / 'lucena_barangays.geojson'


def add_resolution_history(rows, reports, approvals, as_of, minimum):
    """Estimate a constant closure hazard from time at risk during the last year."""
    cutoff = as_of - timedelta(days=365)
    stats = {pk: {'open': 0, 'resolved': 0, 'days': 0} for pk in rows}
    resolutions = ReportStatusHistory.objects.filter(
        report_id=OuterRef('pk'), new_status=ReportStatus.RESOLVED,
    ).order_by('-timestamp')
    episodes = reports.annotate(
        latest_approval=Subquery(approvals.order_by('-timestamp').values('timestamp')[:1]),
        closed=Coalesce('resolved_at', Subquery(resolutions.values('timestamp')[:1])),
    ).filter(
        Q(status=ReportStatus.APPROVED) | Q(closed__gt=cutoff, closed__lte=as_of),
    ).order_by().values_list('barangay_id', 'status', 'approved_at', 'latest_approval', 'closed')
    for area, status, approved, latest, closed in episodes.iterator():
        counts = stats[area]
        still_open = status == ReportStatus.APPROVED
        if still_open:
            counts['open'] += 1
        # Use only the latest approval cycle. Stale closures from an earlier
        # cycle cannot close a reopened report or inflate measured durations.
        began = max((t for t in (approved, latest) if t is not None), default=None)
        until = as_of if still_open else closed
        if began is None or began >= until:
            continue
        counts['days'] += (until - max(cutoff, began)).total_seconds() / 86400
        if not still_open:
            counts['resolved'] += 1

    for pk, row in rows.items():
        counts = stats[pk]
        if row['status'] == 'suppressed' or 0 < counts['open'] < minimum:
            row['backlog'] = {'status': 'suppressed'}
        elif counts['resolved'] < 5:
            row['backlog'] = {'status': 'insufficient', 'open': counts['open']}
        else:
            row['backlog'] = {
                'status': 'available', 'open': counts['open'],
                'mean_days': max(0.01, round(counts['days'] / counts['resolved'], 2)),
            }


def approval_history(area_ids, as_of, years=1):
    """Shared fixed window and first-approval population for totals and spatial shares."""
    end = as_of.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
    start = end.replace(year=end.year - years)
    approvals = ReportStatusHistory.objects.filter(
        report_id=OuterRef('pk'), new_status=ReportStatus.APPROVED,
    ).order_by('timestamp')
    reports = GarbageReport.objects.filter(
        barangay_id__in=area_ids, status__in=[ReportStatus.APPROVED, ReportStatus.RESOLVED],
        issue_type__in=IssueType.values, is_archived=False,
        is_watcher_spot=False, reported_user__isnull=True, created_at__lte=as_of,
    )
    historical = reports.filter(created_at__lt=end).annotate(first_approval=Coalesce(
        Subquery(approvals.values('timestamp')[:1]), 'approved_at',
    )).filter(first_approval__gte=start, first_approval__lt=end).order_by()
    return start, end, reports, approvals, historical


def nearby_candidates(counts, inside):
    """Propose empty grid centers between disjoint pairs of visible zones.

    Do not skip just the private cells: holes in the candidate set could
    disclose their locations. Withhold this layer for the entire area.
    """
    if any(n < MINIMUM_PUBLIC_COUNT for n in counts.values()):
        return []
    grid = {(round(y / .00135), round(x / .00139)): (y, x) for y, x in counts}
    used = set()
    centers = set()
    candidates = []
    for a in sorted(grid, key=lambda p: (-counts[grid[p]], p)):
        if a in used:
            continue
        # Local lookup bounds the search even in densely reported areas.
        options = []
        for y in range(a[0] - 6, a[0] + 7):
            for x in range(a[1] - 6, a[1] + 7):
                b = (y, x)
                if b not in grid or b in used or max(abs(y-a[0]), abs(x-a[1])) < 2:
                    continue
                mid = ((a[0] + y) // 2, (a[1] + x) // 2)
                if mid in grid or mid in centers:
                    continue
                distances = [round(150 * hypot(mid[0]-p[0], mid[1]-p[1])) for p in (a, b)]
                if max(distances) <= 450:
                    options.append((sum(distances), -counts[grid[b]], b, mid, distances))
        for _, _, b, mid, distances in sorted(options):
            center = (round(mid[0] * .00135, 5), round(mid[1] * .00139, 5))
            if not inside(*center):
                continue
            candidates.append({'center': center, 'neighbors': [
                {'center': grid[p], 'meters': d} for p, d in zip((a, b), distances)
            ]})
            centers.add(mid)
            used.update((a, b))
            break
    return candidates


def build_report_zones(area, exact_counts):
    """Return fixed grid centers only. No report IDs, addresses or raw GPS points."""
    as_of = timezone.now().astimezone(MANILA)
    start, end, _, _, historical = approval_history([area.pk], as_of)
    counts = Counter()
    months = Counter()
    signals = defaultdict(lambda: {key: [0, 0] for key in ('reports', 'visits', 'dispatches')})
    name = area.name.strip().casefold()

    @lru_cache(maxsize=2048)
    def inside(lat, lon):
        return (detect_barangay_name(lat, lon, edge_tolerance_deg=0) or '').casefold() == name

    def zone(lat, lon):
        if lat is None or lon is None or not inside(lat, lon):
            return None
        # About 150 m in each direction at Lucena's latitude.
        center = (round(round(float(lat) / .00135) * .00135, 5),
                  round(round(float(lon) / .00139) * .00139, 5))
        return center if inside(*center) else None

    for when, lat, lon in historical.values_list('first_approval', 'latitude', 'longitude').iterator():
        month = month_index(start, when.astimezone(MANILA))
        months[month] += 1
        center = zone(lat, lon)
        if center:
            counts[center] += 1
            if month >= 6:
                signals[center]['reports'][int(month >= 9)] += 1
    payload = {'barangay_id': area.pk, 'window_end': end.date().isoformat(),
               'provenance': 'observed', 'zones': []}
    if not exact_counts and any(n < MINIMUM_PUBLIC_COUNT for n in months.values()):
        return dict(payload, status='suppressed')
    # Apply the spatial minimum even to roles with exact barangay totals.
    visible = {center: n for center, n in counts.items() if n >= MINIMUM_PUBLIC_COUNT}
    if visible:
        since = start.replace(year=start.year + (start.month + 5) // 12,
                              month=(start.month + 5) % 12 + 1)
        stops = StopValidation.objects.filter(
            barangay=area, collection_timestamp__gte=since, collection_timestamp__lt=end,
            current_status__in=[StopValidationStatus.VERIFIED_COLLECTED, StopValidationStatus.COLLECTION_REPORTED],
        ).values_list('collection_latitude', 'collection_longitude', 'collection_timestamp', 'schedule_id')
        seen = set()
        for lat, lon, when, route in stops.iterator():
            center = zone(lat, lon)
            day = when.astimezone(MANILA).date()
            key = (center, route, day)
            if center in visible and key not in seen:
                seen.add(key)
                signals[center]['visits'][int(month_index(start, day) >= 9)] += 1

        dispatches = team_dispatches([area.pk], since, end).exclude(
            hotspot__source_report__is_archived=True,
        ).values_list('hotspot__latitude', 'hotspot__longitude', 'created_at')
        for lat, lon, when in dispatches.iterator():
            center = zone(lat, lon)
            if center in visible:
                signals[center]['dispatches'][int(month_index(start, when.astimezone(MANILA)) >= 9)] += 1

    for center, count in sorted(visible.items()):
        pairs = signals[center]
        for key, pair in pairs.items():
            # Protect the older reports inferable by subtraction as well.
            bins = pair + ([count - sum(pair)] if key == 'reports' else [])
            if any(0 < n < MINIMUM_PUBLIC_COUNT for n in bins) or (key != 'reports' and not any(pair)):
                pairs[key] = None
        payload['zones'].append({'center': center, 'count': count, 'signals': pairs})
    return dict(payload, status='available', total=sum(months.values()),
                nearby=nearby_candidates(counts, inside))


def build_report_history(scope_id, exact_counts):
    """Fixed calendar buckets prevent differencing arbitrary overlapping windows."""
    as_of = timezone.now().astimezone(MANILA)
    areas = Barangay.objects.all()
    if scope_id is not None:
        areas = areas.filter(pk=scope_id)
    codes = barangay_geometry_codes()
    rows = {
        pk: {
            'barangay_id': pk, 'name': name,
            'geometry_code': codes.get(name.strip().casefold()),
            'status': 'history', 'months': [0] * 12,
        }
        for pk, name in areas.values_list('pk', 'name')
    }
    history_start, end, reports, approvals, historical = approval_history(rows, as_of, years=6)
    start = end.replace(year=end.year - 1)
    daily = defaultdict(Counter)
    buckets = historical.values(
        'barangay_id', day=TruncDate('first_approval', tzinfo=MANILA),
    ).annotate(total=Count('pk'))
    for bucket in buckets.iterator():
        pk, day, count = bucket['barangay_id'], bucket['day'], bucket['total']
        daily[pk][day] = count
        if day >= start.date():
            rows[pk]['months'][month_index(start, day)] += count
    for row in rows.values():
        if not exact_counts and any(0 < count < MINIMUM_PUBLIC_COUNT for count in row['months']):
            row.update(status='suppressed', months=None)
    minimum = 1 if exact_counts else MINIMUM_PUBLIC_COUNT
    add_resolution_history(rows, reports, approvals, as_of, minimum)
    add_report_factors(rows, start, end, as_of, minimum, daily, history_start)
    return {
        'schema_version': 1, 'as_of': as_of.isoformat(), 'timezone': 'Asia/Manila',
        'metric': 'monthly_first_approvals', 'provenance': 'observed',
        'calendar': timeline_calendar(rows, as_of),
        'scope': 'citywide' if scope_id is None else 'barangay',
        'barangays': list(rows.values()),
    }


@lru_cache(maxsize=1)
def barangay_geometry_codes():
    features = json.loads(CITY_BOUNDARIES.read_text(encoding='utf-8'))['features']
    return {
        feature['properties']['brgy_name'].strip().casefold(): feature['properties']['brgy_code']
        for feature in features
    }


def build_observed_reports(scope_id, exact_counts):
    as_of = timezone.now().astimezone(MANILA)
    codes = barangay_geometry_codes()
    minimum = 1 if exact_counts else MINIMUM_PUBLIC_COUNT
    barangays = Barangay.objects.all()
    if scope_id is not None:
        barangays = barangays.filter(pk=scope_id)

    # One query keeps the visible rows and counts in the same database snapshot.
    barangays = barangays.annotate(report_count=Count('reports', filter=Q(
        reports__status=ReportStatus.APPROVED,
        reports__created_at__lte=as_of,
        reports__issue_type__in=IssueType.values,
        reports__is_archived=False,
        reports__is_watcher_spot=False,
        reports__reported_user__isnull=True,
    )))
    rows = []
    for row in barangays.values('id', 'name', 'report_count'):
        count = row['report_count']
        suppressed = 0 < count < minimum
        rows.append({
            'barangay_id': row['id'],
            'name': row['name'],
            'geometry_code': codes.get(row['name'].strip().casefold()),
            'status': 'suppressed' if suppressed else 'observed' if count else 'zero',
            'value': None if suppressed else count,
        })

    return {
        'schema_version': 1,
        'as_of': as_of.isoformat(),
        'timezone': MANILA.key,
        'period': 'current_snapshot',
        'metric': 'open_approved_reports',
        'provenance': 'observed',
        'scope': 'citywide' if scope_id is None else 'barangay',
        'minimum_visible_count': minimum,
        'barangays': rows,
    }
