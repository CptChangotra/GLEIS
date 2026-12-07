"""Helpers for extracting dated GTFS Schedule snapshots."""
import csv
from datetime import date
import io
import json
import re

DAY_SECONDS = 86400
CLOCK = re.compile(r"(\d+):([0-5]\d):([0-5]\d)")


def rows(archive, table):
    name = f"{table}.txt"
    if name in archive.namelist():
        with io.TextIOWrapper(archive.open(name), encoding="utf-8-sig", newline="") as stream:
            yield from csv.DictReader(stream)


def day_field(value):
    return date(int(value[:4]), int(value[4:6]), int(value[6:]))


def seconds(value):
    match = CLOCK.fullmatch(value)
    if not match:
        raise ValueError(f"Invalid GTFS time {value!r}")
    hour, minute, second = map(int, match.groups())
    return hour * 3600 + minute * 60 + second


def service_schedule(archive, days=None):
    calendar = {row["service_id"]: row for row in rows(archive, "calendar")}
    exceptions = {}
    for row in rows(archive, "calendar_dates"):
        day = day_field(row["date"])
        if days is None or day in days:
            exceptions[(row["service_id"], day)] = row["exception_type"] == "1"

    def runs_on(service, day):
        key = (service, day)
        if key in exceptions:
            return exceptions[key]
        entry = calendar.get(service)
        return bool(entry and day_field(entry["start_date"]) <= day <= day_field(entry["end_date"])
                    and entry[day.strftime("%A").lower()] == "1")
    return runs_on


def write_snapshot(data, target):
    """Keep every stop readable and put the reusable route geometry at the end."""
    def json_value(value):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))

    header = {key: value for key, value in data.items() if key not in {"stations", "routes", "trips", "shapes"}}
    with target.open("w", encoding="utf-8") as file:
        file.write(json.dumps(header, ensure_ascii=False, indent=2)[:-2])
        for table in ("stations", "routes", "trips", "shapes"):
            entries = data[table]
            if table == "trips":
                file.write(',\n  "trips": [\n')
                for index, trip in enumerate(entries):
                    if index:
                        file.write(",\n")
                    fields = {key: value for key, value in trip.items() if key != "stops"}
                    file.write("    " + json_value(fields)[:-1] + ',\n      "stops": [\n')
                    file.write(",\n".join("        " + json_value(visit) for visit in trip["stops"]))
                    file.write("\n      ]\n    }")
                file.write("\n  ]")
            elif entries:
                file.write(f',\n  "{table}": {{\n')
                file.write(",\n".join(f"    {json_value(key)}: {json_value(value)}" for key, value in entries.items()))
                file.write("\n  }")
            else:
                file.write(f',\n  "{table}": {{}}')
        file.write("\n}\n")
