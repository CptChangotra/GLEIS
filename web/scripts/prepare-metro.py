"""Extract a service day from the Delhi Metro or Berlin U-Bahn GTFS feed."""
import argparse
from collections import Counter, defaultdict
from datetime import date, timedelta
from hashlib import sha256
import json
from pathlib import Path
from zipfile import ZipFile

from gtfs import DAY_SECONDS, rows, seconds, service_schedule, write_snapshot

METROS = {
    "delhi": {
        "network": "Delhi Metro and connected metro services in the DMRC archive", "country": "IN",
        "timezone": "Asia/Kolkata", "publisher": "Delhi Transport Stack / Delhi Metro Rail Corporation",
        "url": "https://delhi.transportstack.in/data-services/datadetails/2",
        "license": "https://dts-backend.transportstack.in/api/document/download/5/02fde801-a396-4463-a7ba-3dab62638f68",
    },
    "berlin": {
        "network": "Berlin U-Bahn", "country": "DE", "timezone": "Europe/Berlin",
        "publisher": "VBB Verkehrsverbund Berlin-Brandenburg GmbH",
        "url": "https://unternehmen.vbb.de/digitale-services/datensaetze",
        "license": "https://creativecommons.org/licenses/by/4.0/",
    },
}


def line_name(system, route):
    if system == "berlin":
        return route["route_short_name"]
    line = route["route_long_name"].split("_", 1)[0]
    return {"ORANGE/AIRPORT": "Airport Express", "RAPID": "Rapid Metro"}.get(line, line.title() + " Line")


def visits_for(events, stops):
    visits = []
    previous_departure = 0
    previous_sequence = -1
    for event in sorted(events, key=lambda row: int(row["stop_sequence"])):
        sequence = int(event["stop_sequence"])
        arrival, departure = seconds(event["arrival_time"]), seconds(event["departure_time"])
        station = stops[event["stop_id"]]
        parent = station.get("parent_station")
        key = parent if parent in stops else event["stop_id"]
        if sequence <= previous_sequence or arrival < previous_departure or departure < arrival:
            raise ValueError("Invalid stop order or time")
        visits.append({"station_id": key, "arrival": event["arrival_time"], "departure": event["departure_time"]})
        previous_departure, previous_sequence = departure, sequence
    if len(visits) < 2 or seconds(visits[-1]["arrival"]) <= seconds(visits[0]["departure"]):
        raise ValueError("Empty trip")
    return visits


def extract(archive, system, snapshot):
    metro = METROS[system]
    agencies = {row["agency_id"]: row["agency_name"] for row in rows(archive, "agency")}
    routes = {row["route_id"]: row for row in rows(archive, "routes") if row["route_type"] in {"1", "400", "401", "402"}}
    days = {0: snapshot, -1: snapshot - timedelta(days=1)}
    runs_on = service_schedule(archive, set(days.values()))
    trips = {}
    trip_days = {}
    for row in rows(archive, "trips"):
        if row["route_id"] in routes:
            offsets = [offset for offset, day in days.items() if runs_on(row["service_id"], day)]
            if offsets:
                trips[row["trip_id"]] = row
                trip_days[row["trip_id"]] = offsets
    if not trips:
        raise ValueError(f"No metro service in the feed for {snapshot}")
    if any(row["trip_id"] in trips for row in rows(archive, "frequencies")):
        raise ValueError("This snapshot requires frequency expansion")

    events = defaultdict(list)
    for row in rows(archive, "stop_times"):
        if row["trip_id"] in trips:
            events[row["trip_id"]].append(row)
    stop_ids = {row["stop_id"] for event_list in events.values() for row in event_list}
    stops = {row["stop_id"]: row for row in rows(archive, "stops") if row["stop_id"] in stop_ids}
    parents = {row.get("parent_station") for row in stops.values()} - {None, ""}
    stops.update({row["stop_id"]: row for row in rows(archive, "stops") if row["stop_id"] in parents})

    saved = []
    station_ids = set()
    route_ids = set()
    shape_ids = set()
    counts = Counter()
    for key, trip in trips.items():
        try:
            visits = visits_for(events[key], stops)
        except (KeyError, ValueError):
            if 0 in trip_days[key]:
                counts["excluded_invalid_trips"] += 1
            continue
        start, end = seconds(visits[0]["departure"]), seconds(visits[-1]["arrival"])
        if end >= 2 * DAY_SECONDS:
            raise ValueError(f"Trip {key} extends beyond the supported metro schedule window")
        included = len(saved)
        for offset in trip_days[key]:
            first = start + offset * DAY_SECONDS
            if first >= DAY_SECONDS or end + offset * DAY_SECONDS <= 0:
                continue
            trip_id = f"{key}:{days[offset]}"
            saved.append((first, {"trip_id": trip_id, "route_id": trip["route_id"], "shape_id": trip["shape_id"],
                                  "headsign": trip["trip_headsign"], "service_day_offset": offset, "stops": visits}))
            counts["carry_in" if first < 0 else "departures"] += 1
        if len(saved) > included:
            station_ids.update(visit["station_id"] for visit in visits)
            route_ids.add(trip["route_id"])
            shape_ids.add(trip["shape_id"])

    paths = defaultdict(list)
    for row in rows(archive, "shapes"):
        if row["shape_id"] in shape_ids:
            point = [float(row["shape_pt_lon"]), float(row["shape_pt_lat"])]
            paths[row["shape_id"]].append((int(row["shape_pt_sequence"]), point))
    shapes = {key: [point for _, point in sorted(points)] for key, points in sorted(paths.items()) if len(points) > 1}
    stations = {key: {"name": stops[key]["stop_name"],
                      "longitude": float(stops[key]["stop_lon"]), "latitude": float(stops[key]["stop_lat"])}
                for key in sorted(station_ids)}
    lines = {}
    for key in sorted(route_ids):
        route = routes[key]
        label = line_name(system, route)
        lines[key] = {"name": label, "short_name": label,
                      "operator": agencies[route["agency_id"] or "DMRC"]}
    saved.sort(key=lambda item: (item[0] < 0, item[0], item[1]["trip_id"]))
    journeys = [trip for _, trip in saved]
    return {
        "schema_version": 1, "network": metro["network"], "country": metro["country"],
        "data_type": "scheduled_service_snapshot", "service_date": snapshot.isoformat(),
        "timezone": metro["timezone"], "replay_window_seconds": DAY_SECONDS,
        "scope": "Metro trips overlapping the selected day. Regional, bus and tram services are outside the replay.",
        "position_basis": "Estimated from published stop times. Published route shapes are used where they match the stops.",
        "sources": [{**{key: metro[key] for key in ("publisher", "url", "license")}, "format": "GTFS Schedule",
                     "changes": "Filtered to one day of metro service and converted to GLEIS timetable JSON. "
                                "Platform records with parent stations are grouped by station."}],
        "counts": {"trips": len(journeys), "departures": counts["departures"], "carry_in": counts["carry_in"],
                   "stations": len(stations), "lines": len({line["short_name"] for line in lines.values()}),
                   "routes": len(lines), "excluded_invalid_trips": counts["excluded_invalid_trips"]},
        "stations": stations, "routes": lines, "trips": journeys, "shapes": shapes,
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("system", choices=METROS)
    parser.add_argument("gtfs", type=Path)
    parser.add_argument("date", type=date.fromisoformat)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    with ZipFile(args.gtfs) as feed:
        snapshot = extract(feed, args.system, args.date)
    with args.gtfs.open("rb") as archive:
        digest = sha256()
        for block in iter(lambda: archive.read(1024 * 1024), b""):
            digest.update(block)
    snapshot["sources"][0]["archive_sha256"] = digest.hexdigest()
    write_snapshot(snapshot, args.output)
    print(json.dumps(snapshot["counts"], indent=2))
