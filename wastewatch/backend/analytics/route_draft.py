"""Read-only forecast review. Browser inputs cannot supply stops or scores."""
import hashlib
import json
import subprocess
from datetime import date, timedelta
from math import cos, hypot, radians
from pathlib import Path

from django.core import signing
from django.utils import timezone
from rest_framework.response import Response

from accounts.models import Barangay
from dumpsite.models import Dumpsite
from watcher.geofence import detect_barangay_name
from watcher.models import StopValidation, StopValidationStatus
from .forecast_reports import MANILA, build_report_history, build_report_zones


def project(area, today, days):
    history = build_report_history(area.pk, True)
    spatial = build_report_zones(area, True)
    if history['as_of'][:10] != today.isoformat() or spatial['window_end'] != today.replace(day=1).isoformat():
        raise ValueError('Snapshot changed')
    result = subprocess.run(
        ['node', str(Path(__file__).with_name('route_zones.mjs'))],
        input=json.dumps(dict(history=history, spatial=spatial, days=days)),
        capture_output=True, encoding='utf-8', timeout=10, check=True,
    )
    return json.loads(result.stdout)


def meters(a, b):
    return 111195 * hypot(a[0] - b[0], (a[1] - b[1]) * cos(radians(a[0])))


def verified_stops(area, zones, now):
    if not zones:
        return []
    records = StopValidation.objects.filter(
        barangay=area, current_status=StopValidationStatus.VERIFIED_COLLECTED,
        collection_timestamp__range=(now - timedelta(days=365), now),
        post_validation_timestamp__lte=now, schedule__is_available=True,
    ).exclude(schedule__status='CANCELLED').select_related('schedule').order_by('-collection_timestamp', '-pk')
    seen, locations, result = set(), set(), []
    for record in records.iterator():
        key = record.stop_id
        if not key or key in seen:
            continue
        seen.add(key)
        if record.post_validation_timestamp < record.collection_timestamp:
            continue
        points = record.schedule.waypoints
        if not isinstance(points, list):
            continue
        matches = [p for p in points if isinstance(p, dict) and p.get('stop_id') == key]
        if len(matches) != 1:
            continue
        point = matches[0]
        if point.get('type') == 'dumpsite' or str(point.get('barangay_id')) != str(area.pk):
            continue
        try:
            coords = (float(point['lat']), float(point['lng']))
            collected = (float(record.collection_latitude), float(record.collection_longitude))
        except (KeyError, ValueError, TypeError, OverflowError):
            continue
        if not (-90 <= coords[0] <= 90 and -180 <= coords[1] <= 180 and meters(coords, collected) <= 75):
            continue
        if (detect_barangay_name(*coords, edge_tolerance_deg=0) or '').casefold() != area.name.strip().casefold():
            continue
        location = tuple(round(n, 5) for n in coords)
        if location in locations:
            continue
        zone = min(zones, key=lambda z: meters(coords, z['center']))
        distance = meters(coords, zone['center'])
        if distance > 300:
            continue
        locations.add(location)
        result.append(dict(stop_id=key, barangay_id=area.pk, lat=coords[0], lng=coords[1],
                           label=str(point.get('label') or 'Stop ' + str(record.stop_order)),
                           zone=zone['number'], open=round(zone['open'], 2), past=zone['past'],
                           meters=round(distance), collected=record.collection_timestamp.astimezone(MANILA).date().isoformat(),
                           schedule=record.schedule_id, validation=record.pk))
    return sorted(result, key=lambda s: (-s['open'], s['collected'], s['meters'], s['stop_id']))


def review_route(request):
    data = request.data
    fields = {'barangay_id', 'date', 'source'}
    optimize = isinstance(data, dict) and 'review' in data
    if optimize:
        fields.update(['review', 'stop_ids', 'dumpsite_id'])
    if (not isinstance(data, dict) or set(data) != fields or data['source'] != 'observed'
            or request.query_params or type(data['barangay_id']) is not int):
        return Response({'detail': 'Only a real forecast date and barangay are accepted.'}, status=400)
    now = timezone.now().astimezone(MANILA)
    try:
        days = (date.fromisoformat(data['date']) - now.date()).days
        if not 1 <= days <= 28 or not 0 < data['barangay_id'] < 2**63:
            raise ValueError
        area = Barangay.objects.get(pk=data['barangay_id'])
    except (ValueError, TypeError, Barangay.DoesNotExist):
        return Response({'detail': 'Choose a barangay and a date in the next 28 days.'}, status=400)
    salt = 'forecast-route-v1'
    if optimize:
        ids = data['stop_ids']
        if (not isinstance(ids, list) or not 1 <= len(ids) <= 48 or
                not all(isinstance(i, str) for i in ids) or len(ids) != len(set(ids)) or
                type(data['dumpsite_id']) is not int or not isinstance(data['review'], str)):
            return Response({'detail': 'Select a dumpsite and 1–48 distinct stops.'}, status=400)
        try:
            token = signing.loads(data['review'], salt=salt, max_age=900)
        except signing.BadSignature:
            return Response({'detail': 'Review expired or invalid. Refresh suggestions.'}, status=409)
    try:
        forecast = project(area, now.date(), days)
    except (OSError, ValueError, subprocess.SubprocessError):
        return Response({'detail': 'The live forecast could not be verified. Try again later.'}, status=503)
    stops = verified_stops(area, forecast['hotspots'], now)
    sites = [dict(id=d.pk, name=d.name, lat=float(d.latitude), lng=float(d.longitude))
             for d in Dumpsite.objects.order_by('pk')
             if d.current_fill_kg < d.max_capacity_kg and d.capacity_used < 100
             and -90 <= d.latitude <= 90 and -180 <= d.longitude <= 180]
    snapshot = dict(name=area.name, date=data['date'], stops=stops, sites=sites,
                    eligible=forecast['eligible'], zones=len(forecast['hotspots']))
    fingerprint = hashlib.sha256(json.dumps([request.user.pk, area.pk, days, forecast, snapshot],
                                           sort_keys=True).encode()).hexdigest()
    if not optimize:
        return Response(dict(snapshot, review=signing.dumps(fingerprint, salt=salt)))
    if token != fingerprint:
        return Response({'detail': 'Forecast or route evidence changed. Refresh and review again.'}, status=409)
    by_id = {s['stop_id']: s for s in stops}
    if not set(ids) <= by_id.keys() or data['dumpsite_id'] not in {d['id'] for d in sites}:
        return Response({'detail': 'Choose only reviewed stops and an available dumpsite.'}, status=400)
    from driver.views import CollectionScheduleViewSet
    return CollectionScheduleViewSet.preview_route(data['dumpsite_id'], [by_id[i] for i in ids])
