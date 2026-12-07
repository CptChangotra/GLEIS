"""Extract a dated passenger timetable from the public Indian Railways community GTFS."""
import argparse
from collections import Counter, defaultdict
from datetime import date, timedelta
from hashlib import sha256
import json
import math
from pathlib import Path
import re
from zipfile import ZipFile

from gtfs import DAY_SECONDS, day_field, rows, seconds, service_schedule, write_snapshot

SOURCE = "https://github.com/Neo2308/indianrailways-gtfs"
ARCHIVED_FEED = "https://mobilitydatabase.org/feeds/gtfs/mdb-2867"
NON_PASSENGER = re.compile(r"\b(?:CARGO|PARCEL|GOODS|FREIGHT|FTR)\b", re.IGNORECASE)


def station_coordinates(station):
    latitude = float(station["stop_lat"])
    longitude = float(station["stop_lon"])
    if not (6 <= latitude <= 38 and 67 <= longitude <= 99):
        raise ValueError("Station coordinate is outside the feed's coverage area")
    return latitude, longitude


def great_circle_km(a, b):
    lat1, lon1 = map(math.radians, a)
    lat2, lon2 = map(math.radians, b)
    arc = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    return 12742 * math.asin(math.sqrt(arc))


def checked_visits(events, stations):
    ordered = sorted(events, key=lambda event: int(event["stop_sequence"]))
    if len(ordered) < 2 or len({event["stop_sequence"] for event in ordered}) != len(ordered):
        raise ValueError("Incomplete or ambiguous stop order")

    visits = []
    previous_departure = 0
    previous_point = None
    for event in ordered:
        station_id = event["stop_id"]
        point = station_coordinates(stations[station_id])
        arrival = seconds(event["arrival_time"])
        departure = seconds(event["departure_time"])
        if arrival < previous_departure or departure < arrival:
            raise ValueError("Nonmonotonic stop times")
        if previous_point:
            # Great-circle distance is a lower bound. Keep a small allowance for
            # station-point offsets and rounding on very short scheduled hops.
            elapsed = arrival - previous_departure
            if great_circle_km(previous_point, point) > max(3, 200 * elapsed / 3600):
                raise ValueError("Implausible travel time or station coordinates")
        previous_departure = departure
        previous_point = point
        visits.append({"station_id": station_id, "arrival": event["arrival_time"], "departure": event["departure_time"]})
    return visits


def extract(archive, snapshot):
    info, = rows(archive, "feed_info")
    feed_start = day_field(info["feed_start_date"])
    feed_end = day_field(info["feed_end_date"])
    if not feed_start <= snapshot <= feed_end:
        raise ValueError(f"{snapshot} is outside the published feed window {feed_start}–{feed_end}")

    stations = {row["stop_id"]: row for row in rows(archive, "stops")}
    routes = {row["route_id"]: row for row in rows(archive, "routes")}
    events = defaultdict(list)
    for event in rows(archive, "stop_times"):
        events[event["trip_id"]].append(event)
    runs_on = service_schedule(archive)
    excluded = Counter()
    saved_trips = []
    saved_routes = {}
    saved_stations = {}
    truncated_history = False

    for source_trip in rows(archive, "trips"):
        service = source_trip["service_id"]
        runs_today = runs_on(service, snapshot)
        route = routes[source_trip["route_id"]]
        name = " ".join(route["route_long_name"].split())
        if route["route_type"] != "2" or NON_PASSENGER.search(name):
            if runs_today:
                excluded["Freight, parcel, charter, or non-rail entries"] += 1
            continue
        try:
            visits = checked_visits(events[source_trip["trip_id"]], stations)
        except (KeyError, ValueError):
            if runs_today:
                excluded["Invalid stop order, times, or station coordinates"] += 1
            continue

        start = seconds(visits[0]["departure"])
        end = seconds(visits[-1]["arrival"])
        if end <= start:
            if runs_today:
                excluded["Empty journey duration"] += 1
            continue
        first_offset = 1 - math.ceil(end / DAY_SECONDS)
        offsets = []
        for offset in range(first_offset, 1):
            service_day = snapshot + timedelta(days=offset)
            if (start + offset * DAY_SECONDS >= DAY_SECONDS or
                    end + offset * DAY_SECONDS <= 0 or not runs_on(service, service_day)):
                continue
            if service_day < feed_start:
                truncated_history = True
                continue
            offsets.append((offset, service_day))
        if not offsets:
            continue

        saved_routes[route["route_id"]] = {"name": name, "operator": "Indian Railways"}
        for visit in visits:
            key = visit["station_id"]
            if key not in saved_stations:
                station = stations[key]
                latitude, longitude = station_coordinates(station)
                saved_stations[key] = {"name": " ".join(station["stop_name"].split()), "station_code": key,
                                       "latitude": latitude, "longitude": longitude}
        for offset, service_day in offsets:
            saved_trips.append({
                "trip_id": f"{source_trip['trip_id']}:{service_day}", "route_id": route["route_id"],
                "train_number": route["route_short_name"], "timezone": "Asia/Kolkata",
                "headsign": source_trip["trip_headsign"], "service_day_offset": offset, "stops": visits,
            })

    if truncated_history:
        raise ValueError("Choose a later date to cover earlier departures that run into the replay day")
    saved_trips.sort(key=lambda trip: (trip["service_day_offset"] != 0, trip["service_day_offset"],
                                      seconds(trip["stops"][0]["departure"]), trip["trip_id"]))
    departures = sum(trip["service_day_offset"] == 0 for trip in saved_trips)
    return {
        "schema_version": 1,
        "network": "Indian Railways nationwide passenger timetable",
        "country": "IN",
        "data_type": "scheduled_service_snapshot",
        "service_date": snapshot.isoformat(),
        "replay_window_seconds": DAY_SECONDS,
        "time_basis": "Indian Standard Time. Stop clocks count from each trip's own service day. "
                      "Add service_day_offset days to place a trip against the replay date.",
        "scope": "Published passenger schedule entries active during the selected day. Includes trains "
                 "departing within the day and earlier departures still en route at midnight.",
        "position_basis": "Schedule-based estimates. This archived community dataset does not contain "
                          "live locations, delays, or cancellation updates.",
        "shape_basis": "Schematic station links. The input's shape vertices are station waypoints rather than rail alignments.",
        "sources": [{"publisher": info["feed_publisher_name"], "url": SOURCE, "catalogue": ARCHIVED_FEED,
                     "feed_version": info["feed_version"], "published_window": [str(feed_start), str(feed_end)],
                     "format": "Community GTFS Schedule", "official_operator_feed": False}],
        "counts": {"trips": len(saved_trips), "departures": departures, "carry_in": len(saved_trips) - departures,
                   "stations": len(saved_stations), "routes": len(saved_routes)},
        "excluded_origin_day_entries": dict(excluded),
        "stations": dict(sorted(saved_stations.items())),
        "routes": dict(sorted(saved_routes.items())),
        "trips": saved_trips,
        "shapes": {},
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gtfs", type=Path)
    parser.add_argument("date", type=date.fromisoformat)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    with ZipFile(args.gtfs) as feed:
        snapshot = extract(feed, args.date)
    snapshot["sources"][0]["archive_sha256"] = sha256(args.gtfs.read_bytes()).hexdigest()
    write_snapshot(snapshot, args.output)
    assert json.loads(args.output.read_text()) == snapshot
    print(json.dumps({**snapshot["counts"], "excluded": snapshot["excluded_origin_day_entries"]}, indent=2))
