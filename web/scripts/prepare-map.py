"""Generate the small, offline map asset from Natural Earth and GeoNames exports."""
import argparse
import json
from pathlib import Path
import unicodedata
import zipfile

ROOT = Path(__file__).resolve().parents[2]
COUNTRY_CODES = {"UK": "GB", "SL": "SI", "TK": "TR"}
ALIASES = {
    "Amberen": "Antwerp", "Bourdeaux": "Bordeaux", "Brasnov": "Brașov",
    "Bratislave": "Bratislava", "Dan Haag": "The Hague", "Edinbourgh": "Edinburgh",
    "Odensee": "Odense", "Plovidv": "Plovdiv", "Tessalonik": "Thessaloniki",
    "Warsow": "Warsaw",
}
DISPLAY_NAMES = {
    **ALIASES, "Bucarest": "Bucharest", "Brugge": "Bruges", "Gant": "Ghent",
    "Gröningen": "Groningen", "Napoli": "Naples", "Nis": "Niš", "Gdansk": "Gdańsk",
    "Poznán": "Poznań", "Usti nad Labem": "Ústí nad Labem", "Zilina": "Žilina",
    "Kosice": "Košice", "Malaga": "Málaga", "Liege": "Liège",
}


def normalize(name):
    return "".join(char for char in unicodedata.normalize("NFKD", name.casefold()) if char.isalnum())


def station_coordinates(city_archive):
    scenario = json.loads((ROOT / "scenarios/public/europe_500.json").read_text())
    with zipfile.ZipFile(city_archive) as archive:
        rows = archive.read("cities15000.txt").decode().splitlines()

    cities = {}
    for row in rows:
        fields = row.split("\t")
        country, population = fields[8], int(fields[14])
        for name in [fields[1], fields[2], *fields[3].split(",")]:
            key = (country, normalize(name))
            if population > cities.get(key, (-1,))[0]:
                cities[key] = (population, round(float(fields[5]), 4), round(float(fields[4]), 4))

    stations = {}
    for zone in scenario["zones"]:
        for location in zone["locations"]:
            name = location["name"]
            country = "MC" if name == "Monaco" else COUNTRY_CODES.get(zone["name"], zone["name"])
            _, longitude, latitude = cities[country, normalize(ALIASES.get(name, name))]
            stations[name] = [longitude, latitude, DISPLAY_NAMES.get(name, name)]
    return stations


def simplify(ring):
    result = []
    for longitude, latitude in ring:
        point = [round(longitude, 2), round(latitude, 2)]
        if not result or point != result[-1]:
            result.append(point)
    return result if len(result) > 3 else []


def country_outlines(geojson, bounds):
    west, south, east, north = bounds
    countries = []
    for feature in geojson["features"]:
        geometry = feature["geometry"]
        polygons = geometry["coordinates"]
        if geometry["type"] == "Polygon":
            polygons = [polygons]
        for polygon in polygons:
            longitude, latitude = zip(*polygon[0])
            if max(longitude) < west or min(longitude) > east or max(latitude) < south or min(latitude) > north:
                continue
            rings = [ring for coordinates in polygon if (ring := simplify(coordinates))]
            if rings:
                countries.append(rings)
    return countries


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("natural_earth", type=Path)
    parser.add_argument("geonames", type=Path)
    args = parser.parse_args()
    world = json.loads(args.natural_earth.read_text())
    maps = {
        "europe": (-34, 27, 55, 70),
        "usa": (-140, 16, -55, 60),
        "india": (55, 0, 110, 43),
    }
    for region, bounds in maps.items():
        output = {"countries": country_outlines(world, bounds)}
        if region == "europe":
            output = {"stations": station_coordinates(args.geonames), **output}
        (ROOT / f"web/assets/{region}-map.json").write_text(
            json.dumps(output, ensure_ascii=False, separators=(",", ":")) + "\n")
