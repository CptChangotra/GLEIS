"""Generate compact offline city basemap assets from OpenStreetMap Overpass data."""
import argparse
import json
import math
from pathlib import Path
import time
import urllib.parse
import urllib.request

ROOT = Path(__file__).resolve().parents[2]
OVERPASS_URLS = [
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
]

CITIES = {
    "berlin": {
        "bbox": (52.34, 13.06, 52.66, 13.76),
        "city_admin_name": "Berlin",
        "city_admin_level": "4",
        "district_level": "9",
        "labels": [
            ["MITTE", 13.388, 52.521],
            ["CHARLOTTENBURG", 13.296, 52.509],
            ["KREUZBERG", 13.403, 52.495],
            ["PRENZLAUER BERG", 13.428, 52.539],
            ["NEUKÖLLN", 13.438, 52.468],
            ["SPANDAU", 13.200, 52.536],
            ["TEMPELHOF", 13.386, 52.462],
            ["STEGLITZ", 13.321, 52.456],
            ["PANKOW", 13.404, 52.570],
            ["LICHTENBERG", 13.498, 52.518],
            ["REINICKENDORF", 13.332, 52.575],
            ["TREPTOW", 13.479, 52.478],
        ],
    },
    "delhi": {
        "bbox": (28.26, 76.84, 28.84, 77.64),
        "city_admin_name": "Delhi",
        "city_admin_level": "4",
        "district_level": "5",
        "labels": [
            ["NEW DELHI", 77.209, 28.614],
            ["OLD DELHI", 77.229, 28.656],
            ["ROHINI", 77.114, 28.720],
            ["DWARKA", 77.043, 28.582],
            ["SOUTH DELHI", 77.218, 28.532],
            ["EAST DELHI", 77.295, 28.636],
            ["NOIDA", 77.355, 28.572],
            ["GURUGRAM", 77.046, 28.459],
            ["FARIDABAD", 77.316, 28.409],
            ["GHAZIABAD", 77.420, 28.669],
            ["BAHADURGARH", 76.935, 28.688],
        ],
    },
}


def query_overpass(ql):
    data = urllib.parse.urlencode({"data": ql}).encode()
    last_error = None
    for url in OVERPASS_URLS:
        for attempt in range(3):
            try:
                req = urllib.request.Request(
                    url,
                    data=data,
                    headers={"User-Agent": "GLEIS-Rail-Simulator/1.0"},
                )
                with urllib.request.urlopen(req, timeout=90) as resp:
                    return json.loads(resp.read().decode("utf-8"))
            except Exception as exc:
                last_error = exc
                time.sleep(2 * (attempt + 1))
    raise RuntimeError(f"Overpass query failed: {last_error}")


def rdp(points, tolerance):
    if len(points) <= 2:
        return points
    ax, ay = points[0]
    bx, by = points[-1]
    dx, dy = bx - ax, by - ay
    denom = dx * dx + dy * dy
    best_dist = -1.0
    best_idx = 0
    for i in range(1, len(points) - 1):
        px, py = points[i]
        if denom == 0:
            dist = (px - ax) ** 2 + (py - ay) ** 2
        else:
            t = max(0.0, min(1.0, ((px - ax) * dx + (py - ay) * dy) / denom))
            qx, qy = ax + t * dx, ay + t * dy
            dist = (px - qx) ** 2 + (py - qy) ** 2
        if dist > best_dist:
            best_dist = dist
            best_idx = i
    if best_dist > tolerance * tolerance:
        left = rdp(points[: best_idx + 1], tolerance)
        right = rdp(points[best_idx:], tolerance)
        return left[:-1] + right
    return [points[0], points[-1]]


def clean_line(coords, tolerance=0.00025, precision=4):
    pts = rdp(coords, tolerance)
    out = []
    for lon, lat in pts:
        pt = [round(lon, precision), round(lat, precision)]
        if not out or pt != out[-1]:
            out.append(pt)
    return out


def ring_area(ring):
    area = 0.0
    for i in range(len(ring)):
        x1, y1 = ring[i]
        x2, y2 = ring[(i + 1) % len(ring)]
        area += x1 * y2 - x2 * y1
    return abs(area) * 0.5


def stitch_ways(ways):
    """Merge connected way segments into closed rings or continuous polylines."""
    unused = [list(w) for w in ways if len(w) >= 2]
    lines = []
    while unused:
        current = unused.pop(0)
        changed = True
        while changed and current[0] != current[-1]:
            changed = False
            for idx, seg in enumerate(unused):
                if seg[0] == current[-1]:
                    current.extend(seg[1:])
                    unused.pop(idx)
                    changed = True
                    break
                if seg[-1] == current[-1]:
                    current.extend(reversed(seg[:-1]))
                    unused.pop(idx)
                    changed = True
                    break
                if seg[-1] == current[0]:
                    current = seg[:-1] + current
                    unused.pop(idx)
                    changed = True
                    break
                if seg[0] == current[0]:
                    current = list(reversed(seg[1:])) + current
                    unused.pop(idx)
                    changed = True
                    break
        lines.append(current)
    return lines


def relation_polygons(el, min_area=0.0, tolerance=0.00025):
    outers = []
    for member in el.get("members", []):
        if member.get("type") == "way" and member.get("role", "outer") in ("outer", ""):
            geom = member.get("geometry") or []
            if len(geom) >= 2:
                outers.append([(pt["lon"], pt["lat"]) for pt in geom])
    rings = []
    for line in stitch_ways(outers):
        if line[0] != line[-1]:
            continue
        cleaned = clean_line(line[:-1], tolerance=tolerance)
        if len(cleaned) >= 3 and ring_area(cleaned) >= min_area:
            rings.append(cleaned)
    return rings


def element_ring(el, min_area=0.0, tolerance=0.00025):
    if el["type"] == "way":
        geom = el.get("geometry") or []
        if len(geom) < 4:
            return []
        coords = [(pt["lon"], pt["lat"]) for pt in geom]
        if coords[0] != coords[-1]:
            return []
        cleaned = clean_line(coords[:-1], tolerance=tolerance)
        if len(cleaned) >= 3 and ring_area(cleaned) >= min_area:
            return [cleaned]
        return []
    if el["type"] == "relation":
        return relation_polygons(el, min_area=min_area, tolerance=tolerance)
    return []


def clip_line_to_bbox(points, bbox):
    s, w, n, e = bbox
    margin = 0.03
    kept = []
    for x, y in points:
        if (w - margin) <= x <= (e + margin) and (s - margin) <= y <= (n + margin):
            kept.append([x, y])
    return points if len(kept) >= 2 else []


def build_city(name):
    cfg = CITIES[name]
    s, w, n, e = cfg["bbox"]
    box = f"{s},{w},{n},{e}"

    print(f"[{name}] Fetching administrative boundaries...")
    admin_ql = f"""
    [out:json][timeout:60];
    (
      relation["boundary"="administrative"]["admin_level"="{cfg['city_admin_level']}"]({box});
      relation["boundary"="administrative"]["admin_level"="{cfg['district_level']}"]({box});
    );
    out geom;
    """
    admin_data = query_overpass(admin_ql)

    city_land = []
    borders = []
    seen_border_ways = set()
    for el in admin_data.get("elements", []):
        tags = el.get("tags", {})
        level = tags.get("admin_level")
        if level == cfg["city_admin_level"] and cfg["city_admin_name"].lower() in (tags.get("name", "").lower() + " " + tags.get("name:en", "").lower()):
            city_land.extend(relation_polygons(el, min_area=1e-4, tolerance=0.0004))
        for member in el.get("members", []):
            if member.get("type") == "way" and member.get("ref") not in seen_border_ways:
                seen_border_ways.add(member["ref"])
                geom = member.get("geometry") or []
                if len(geom) >= 2:
                    line = clean_line([(pt["lon"], pt["lat"]) for pt in geom], tolerance=0.0003)
                    if len(line) >= 2 and clip_line_to_bbox(line, cfg["bbox"]):
                        borders.append(line)

    print(f"[{name}] Fetching water bodies and rivers...")
    water_ql = f"""
    [out:json][timeout:60];
    (
      way["natural"="water"]({box});
      relation["natural"="water"]({box});
      way["waterway"~"^(river|canal)$"]({box});
      way["waterway"="riverbank"]({box});
      relation["waterway"="riverbank"]({box});
    );
    out geom;
    """
    water_data = query_overpass(water_ql)
    water_polys = []
    waterways = []
    for el in water_data.get("elements", []):
        tags = el.get("tags", {})
        if tags.get("natural") == "water" or tags.get("waterway") == "riverbank":
            water_polys.extend(element_ring(el, min_area=5e-6, tolerance=0.0002))
        elif el["type"] == "way" and tags.get("waterway") in ("river", "canal"):
            geom = el.get("geometry") or []
            if len(geom) >= 2:
                line = clean_line([(pt["lon"], pt["lat"]) for pt in geom], tolerance=0.0002)
                if len(line) >= 2:
                    waterways.append(line)

    print(f"[{name}] Fetching major parks and forests...")
    park_ql = f"""
    [out:json][timeout:60];
    (
      way["leisure"="park"]({box});
      relation["leisure"="park"]({box});
      way["landuse"="forest"]({box});
      relation["landuse"="forest"]({box});
    );
    out geom;
    """
    park_data = query_overpass(park_ql)
    parks = []
    for el in park_data.get("elements", []):
        parks.extend(element_ring(el, min_area=1.5e-5, tolerance=0.0003))

    print(f"[{name}] Fetching major roads...")
    road_ql = f"""
    [out:json][timeout:60];
    (
      way["highway"~"^(motorway|trunk|primary)$"]({box});
    );
    out geom;
    """
    road_data = query_overpass(road_ql)
    roads = []
    for el in road_data.get("elements", []):
        geom = el.get("geometry") or []
        if len(geom) >= 2:
            line = clean_line([(pt["lon"], pt["lat"]) for pt in geom], tolerance=0.00025)
            if len(line) >= 2:
                roads.append(line)

    out = {
        "countries": [city_land] if city_land else [],
        "borders": borders,
        "parks": parks,
        "water": water_polys,
        "waterways": waterways,
        "roads": roads,
        "labels": cfg["labels"],
        "credit": ["OpenStreetMap", "https://www.openstreetmap.org/copyright"],
    }
    target = ROOT / f"web/assets/{name}-map.json"
    target.write_text(json.dumps(out, ensure_ascii=False, separators=(",", ":")) + "\n")
    print(
        f"[{name}] Wrote {target} ({target.stat().st_size // 1024} KB): "
        f"city_land={len(city_land)}, borders={len(borders)}, parks={len(parks)}, "
        f"water={len(water_polys)}, waterways={len(waterways)}, roads={len(roads)}"
    )


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("city", choices=[*CITIES, "all"], default="all", nargs="?")
    args = parser.parse_args()
    targets = list(CITIES) if args.city == "all" else [args.city]
    for city in targets:
        build_city(city)
