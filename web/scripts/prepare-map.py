"""Generate the offline world basemap and Europe station coordinates."""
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


def country_outlines(geojson):
    countries = []
    for feature in geojson["features"]:
        geometry = feature["geometry"]
        polygons = geometry["coordinates"]
        if geometry["type"] == "Polygon":
            polygons = [polygons]
        for polygon in polygons:
            outer = simplify(polygon[0])
            if outer:
                holes = [ring for coordinates in polygon[1:] if (ring := simplify(coordinates))]
                countries.append([outer, *holes])
    return countries


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("natural_earth", type=Path)
    parser.add_argument("geonames", type=Path)
    args = parser.parse_args()
    world = json.loads(args.natural_earth.read_text())
    assets = {
        "world-map.json": {"countries": country_outlines(world)},
        "europe-stations.json": {"stations": station_coordinates(args.geonames)},
    }
    for filename, output in assets.items():
        (ROOT / "web/assets" / filename).write_text(
            json.dumps(output, ensure_ascii=False, separators=(",", ":")) + "\n")
