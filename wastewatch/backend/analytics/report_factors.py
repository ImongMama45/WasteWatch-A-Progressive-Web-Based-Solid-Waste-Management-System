"""Monthly predictors for the Lucena report forecast. No individual records leave this module."""
import json
import math
from collections import defaultdict
from datetime import date, timedelta
from http.client import HTTPException
from urllib.parse import urlencode
from urllib.request import urlopen

from django.core.cache import cache
from django.db.models import Exists, OuterRef, Q
from django.db.models.functions import TruncDate

from driver.models import DriverShift, PickupStatus
from events.models import EventStatus, MunicipalEvent
from watcher.models import HotspotIntervention, InterventionStatus, InterventionType, StopValidation, StopValidationStatus


def month_index(start, day):
    return 12 * (day.year - start.year) + day.month - start.month


def rainfall(start, end):
    """Cache only public weather. Reject incomplete series instead of filling gaps with zero."""
    key = f'lucena-rain:{start}:{end}'
    cached = cache.get(key)
    if cached is not None:
        return cached or None
    query = urlencode({
        'latitude': 13.9373, 'longitude': 121.617, 'timezone': 'Asia/Manila',
        'daily': 'precipitation_sum', 'start_date': start, 'end_date': end - timedelta(days=1),
    })
    try:
        with urlopen('https://archive-api.open-meteo.com/v1/archive?' + query, timeout=4) as reply:
            daily = json.load(reply)['daily']
        totals = [0] * 13
        for i in range((end - start).days):
            day = start + timedelta(days=i)
            amount = daily['precipitation_sum'][i]
            if daily['time'][i] != day.isoformat() or not math.isfinite(amount) or amount < 0:
                raise ValueError('Incomplete precipitation record')
            totals[month_index(start, day)] += amount
    except (OSError, HTTPException, ValueError, TypeError, KeyError, IndexError):
        cache.set(key, [], 900)
        return None
    totals = [round(n, 1) for n in totals]
    cache.set(key, totals, 86400)
    return totals


def service_counts(rows, start, end):
    # Both collection workflows can describe the same route/day.
    visits = set()
    stops = StopValidation.objects.filter(current_status__in=[
        StopValidationStatus.VERIFIED_COLLECTED, StopValidationStatus.COLLECTION_REPORTED,
    ])
    pickups = PickupStatus.objects.filter(status='COMPLETED')
    for source, field in ((stops, 'collection_timestamp'), (pickups, 'collected_at')):
        records = source.filter(
            barangay_id__in=rows, **{field + '__gte': start, field + '__lt': end},
        ).order_by().annotate(day=TruncDate(field, tzinfo=start.tzinfo))
        visits.update(records.values_list('barangay_id', 'schedule_id', 'day').distinct())
    for area, _, day in visits:
        rows[area]['visits'][month_index(start, day)] += 1

    for area, when in team_dispatches(rows, start, end).values_list('hotspot__barangay_id', 'created_at').iterator():
        rows[area]['dispatches'][month_index(start, when.astimezone(start.tzinfo))] += 1


def team_dispatches(rows, start, end):
    # Interventions preserve dispatch history even after the hotspot is cleared.
    # Require a team on the truck at dispatch time, never today's default team.
    shifts = DriverShift.objects.filter(
        truck_id=OuterRef('truck_id'), started_at__lte=OuterRef('created_at'),
    ).filter(
        Q(ended_at__gt=OuterRef('created_at')) | Q(ended_at__isnull=True, is_active=True),
    ).filter(
        Q(allocation__team_id__isnull=False) |
        (Q(crew_shift__team_id__isnull=False, crew_shift__started_at__lte=OuterRef('created_at')) &
         (Q(crew_shift__ended_at__isnull=True) | Q(crew_shift__ended_at__gt=OuterRef('created_at')))),
    )
    return HotspotIntervention.objects.filter(
        Exists(shifts), hotspot__barangay_id__in=rows, intervention_type=InterventionType.DISPATCH,
        created_at__gte=start, created_at__lt=end,
        status__in=[InterventionStatus.ACKNOWLEDGED, InterventionStatus.COLLECTED, InterventionStatus.RESOLVED],
    ).exclude(hotspot__source_report__is_watcher_spot=True).exclude(
        hotspot__source_report__reported_user__isnull=False,
    )


def holiday_dates(first, last):
    from forecasting.features import FIXED_PH_HOLIDAYS, _get_movable_ph_holidays

    for year in range(first.year, last.year + 1):
        fixed = [(date(year, m, d), name) for (m, d), name in FIXED_PH_HOLIDAYS.items()]
        for day, title in fixed + list(_get_movable_ph_holidays(year).items()):
            if first <= day <= last:
                yield day, title


def fit_holidays(counts, holidays, events, start, end, evidence=None):
    """Pool matched days within one barangay. Never return daily counts."""
    evidence = {} if evidence is None else evidence
    if len({d.month for d in counts}) < 9:
        evidence['reason'] = 'months'
        return None
    start = max(start, min(counts).replace(day=1))
    eligible = {d for d in holidays - events if start <= d < end}
    excluded = holidays | events
    pairs = []
    for day in sorted(eligible):
        # Earlier same-weekday controls keep held-out days out of training.
        controls = [day - timedelta(weeks=i) for i in range(1, 6)]
        controls = [d for d in controls if d >= start and d not in excluded][:2]
        if len(controls) == 2:
            excluded.update(controls)
            pairs.append((counts.get(day, 0), sum(counts.get(d, 0) for d in controls) / 2))
    if len(pairs) < 10:
        evidence['reason'] = 'holidays'
        return None
    model = checked_shift(pairs, len(pairs) * 2 // 3, evidence)
    if model:
        return dict(model, frequency=len(eligible) / (end - start).days)


def checked_shift(pairs, split, evidence):
    train, check = pairs[:split], pairs[split:]
    # Withhold sparse groups even for exact-count roles.
    for group in (train, check):
        if min(map(sum, zip(*group))) < 3:
            evidence['reason'] = 'sparse'
            return None

    def shift(group):
        observed, baseline = map(sum, zip(*group))
        # Shrink toward no change and cap the relative adjustment.
        return round(max(-.4, min(.4, (observed - baseline) / (baseline + 5))), 2)

    trial = shift(train)
    ordinary_error = sum(abs(y - x) for y, x in check)
    holiday_error = sum(abs(y - x * (1 + trial)) for y, x in check)
    if trial * shift(check) <= 0:
        evidence['reason'] = 'direction'
        return None
    if holiday_error >= .9 * ordinary_error:
        evidence['reason'] = 'error'
        return None
    return {'shift': shift(pairs), 'matched': len(pairs)}


def holiday_models(counts, names, events, start, end, show_years=False):
    """Fit individual observances by name (including movable dates).

    Paired comparisons are available only to exact-count roles.
    """
    recent = {d: n for d, n in counts.items() if start <= d < end}
    pooled = {}
    shared = fit_holidays(recent, set(names), events, start, end, pooled)
    evidence = {}
    active = {(d.year, d.month) for d in counts}
    pairs = defaultdict(dict)
    for day, titles in sorted(names.items()):
        if day in events or len(titles) != 1 or (day.year, day.month) not in active:
            continue
        controls = [day - timedelta(weeks=i) for i in range(1, 6)]
        controls = [d for d in controls if d not in names and d not in events
                    and (d.year, d.month) in active][:2]
        if len(controls) == 2:
            title = next(iter(titles))
            values = [counts.get(d, 0) for d in [day, *controls]]
            pair = (values[0], sum(values[1:]) / 2)
            pairs[title][day.year] = pair
            info = evidence.setdefault(title, {})
            if show_years:
                # Mask both bars if any component is a small positive count.
                visible = not any(0 < n < 3 for n in values)
                info.setdefault('years', []).append([day.year, *pair] if visible else [day.year])
    specific = {}
    for title, years in pairs.items():
        info = evidence[title]
        info['matched'] = len(years)
        if len(years) >= 4:
            model = checked_shift(list(years.values()), len(years) - 2, info)
            if model:
                specific[title] = model
        else:
            info['reason'] = 'years'

    # Remove the holiday mix already included in the selected monthly baseline.
    # These sums encode calendar exposure, never daily approval counts.
    mix = [0.0] * 12
    for day, titles in names.items():
        if start <= day < end and day not in events:
            model = specific.get(next(iter(titles))) if len(titles) == 1 else None
            model = model or shared
            if model:
                mix[month_index(start, day)] += model['shift']
    return {'holiday': shared, 'holidaySpecific': specific, 'holidayMix': mix,
            'holidayEvidence': evidence, 'sharedReason': pooled.get('reason')}


def timeline_calendar(rows, as_of):
    """Public titles only, scoped like the map. Offsets use local calendar days."""
    today = as_of.date()
    try:
        last = today.replace(year=today.year + 2)
    except ValueError:  # February 29
        last = today.replace(year=today.year + 2, day=28)
    entries = []
    for day, title in holiday_dates(today, last):
        offset = (day - today).days
        entries.append(dict(kind='holiday', title=title, start=offset, end=offset, areas=[]))

    midnight = as_of.replace(hour=0, minute=0, second=0, microsecond=0)
    events = MunicipalEvent.objects.filter(
        Q(barangays__in=rows) | Q(barangays__isnull=True), status=EventStatus.PUBLISHED,
        created_at__lte=as_of, end_datetime__gt=midnight,
        start_datetime__lt=midnight + (last - today) + timedelta(days=1),
    ).order_by('pk').values_list('pk', 'title', 'start_datetime', 'end_datetime', 'barangays__pk')
    published = {}
    for pk, title, start, end, area in events.iterator():
        if area is not None and area not in rows:
            continue
        first = start.astimezone(as_of.tzinfo).date()
        through = (end - timedelta(microseconds=1)).astimezone(as_of.tzinfo).date()
        entry = published.setdefault(pk, dict(kind='event', title=title, areas=[],
            start=(first - today).days, end=(through - today).days))
        if area is not None:
            entry['areas'].append(area)
    return sorted(entries + list(published.values()), key=lambda e: e['start'])


def event_days(rows, start, end, as_of, history_start):
    """Union overlapping event dates. An empty barangay list means citywide."""
    today = as_of.date()
    last = today + timedelta(days=28)
    calendar = {area: set() for area in rows}
    historical_events = {area: set() for area in rows}
    events = MunicipalEvent.objects.filter(
        Q(barangays__in=rows) | Q(barangays__isnull=True),
        status__in=[EventStatus.PUBLISHED, EventStatus.COMPLETED], created_at__lte=as_of,
        end_datetime__gt=history_start, start_datetime__lt=as_of + timedelta(days=29),
    ).order_by().values_list('barangays__pk', 'start_datetime', 'end_datetime', 'created_at', 'status')
    for area, begins, finishes, created, status in events:
        day = max(history_start.date(), begins.astimezone(start.tzinfo).date())
        through = min(last, (finishes - timedelta(microseconds=1)).astimezone(start.tzinfo).date())
        known = created.astimezone(start.tzinfo).date()
        while day <= through:
            past = start.date() <= day < end.date() and known < day.replace(day=1)
            upcoming = day > today and status == EventStatus.PUBLISHED
            for target in ([area] if area is not None else rows):
                if day < end.date():
                    historical_events[target].add(day)
                if past or upcoming:
                    calendar[target].add(day)
            day += timedelta(days=1)
    for area, days in calendar.items():
        for day in sorted(days):
            if day > today:
                rows[area]['upcoming'].append((day - today).days)
            else:
                rows[area]['events'][month_index(start, day)] += 1
    return historical_events


def add_report_factors(rows, start, end, as_of, minimum, daily, history_start):
    # The first predictor month precedes the first outcome month.
    previous = (start - timedelta(days=1)).replace(day=1)
    factors = {
        pk: {'visits': [0] * 13, 'dispatches': [0] * 13, 'events': [0] * 12, 'upcoming': []}
        for pk, row in rows.items() if row['months'] and sum(row['months']) >= 12
        and sum(n > 0 for n in row['months']) >= 3
    }
    if not factors:
        return
    service_counts(factors, previous, end)
    excluded = event_days(factors, start, end, as_of, history_start)
    holidays = defaultdict(set)
    for day, title in holiday_dates(history_start.date(), end.date() - timedelta(days=1)):
        holidays[day].add(title)
    rain = rainfall(previous.date(), end.date())
    for pk, signals in factors.items():
        for key in ('visits', 'dispatches'):
            if any(0 < n < minimum for n in signals[key]):
                signals[key] = None
        signals['rain'] = rain
        signals.update(holiday_models(daily[pk], holidays, excluded[pk], start.date(), end.date(),
                                      show_years=minimum == 1))
        rows[pk]['factors'] = signals
