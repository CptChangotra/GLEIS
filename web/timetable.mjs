import { normalizeSearch, projectRailPosition, routeKey } from './replay.mjs';

const MAX_STOP_OFFSET = 0.025;
const PATH_TOLERANCE = 0.001;
const DAY_SECONDS = 86400;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const distanceSquared = (a, b) => (a.x - b.x) ** 2 + (a.y - b.y) ** 2;
const asSeconds = value => {
  const match = /^(\d+):([0-5]\d):([0-5]\d)$/.exec(value);
  if (!match) throw new Error('Invalid timetable time: ' + value);
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
};

export function formatServiceTime(seconds) {
  const day = Math.floor(seconds / DAY_SECONDS);
  const clockSeconds = seconds - day * DAY_SECONDS;
  const hours = Math.floor(clockSeconds / 3600);
  const minutes = Math.floor(clockSeconds / 60) % 60;
  return String(hours).padStart(2, '0') + ':' + String(minutes).padStart(2, '0') +
    (day ? ' ' + (day > 0 ? '+' : '') + day + 'd' : '');
}

function projectOnSegment(point, a, b, minimum = 0) {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lengthSquared = dx * dx + dy * dy;
  const ratio = lengthSquared
    ? clamp(((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared, minimum, 1)
    : minimum;
  return { x: a.x + dx * ratio, y: a.y + dy * ratio, ratio };
}

// Keep the published alignment within the tolerance without drawing every GTFS vertex per frame.
function simplifyPath(points, tolerance) {
  const keep = new Set([0, points.length - 1]);
  const pending = [[0, points.length - 1]];
  while (pending.length) {
    const [start, end] = pending.pop();
    let farthest = tolerance ** 2;
    let split = start;
    for (let index = start + 1; index < end; index++) {
      const point = points[index];
      const offset = distanceSquared(point, projectOnSegment(point, points[start], points[end]));
      if (offset > farthest) {
        farthest = offset;
        split = index;
      }
    }
    if (split !== start) {
      keep.add(split);
      pending.push([start, split], [split, end]);
    }
  }
  return points.filter((_, index) => keep.has(index));
}

function matchStops(points, visits, stations, maxOffset) {
  let segment = 0;
  let fraction = 0;
  return visits.map(({ stationId }) => {
    const station = stations.get(stationId);
    let best;
    let offset = maxOffset ** 2;
    for (let index = segment; index < points.length - 1; index++) {
      const projection = projectOnSegment(station, points[index], points[index + 1],
        index === segment ? fraction : 0);
      const candidate = distanceSquared(station, projection);
      if (candidate < offset) {
        best = { x: projection.x, y: projection.y, index, fraction: projection.ratio };
        offset = candidate;
      }
    }
    if (best) {
      segment = best.index;
      fraction = best.fraction;
    }
    return best;
  });
}

function trackPath(points, from, to, tolerance) {
  if (!from || !to || from.index + from.fraction >= to.index + to.fraction) return undefined;
  return simplifyPath([from, ...points.slice(from.index + 1, to.index + 1), to], tolerance);
}

export function buildTimetableReplay(data, geography, options) {
  const stations = new Map(Object.entries(data.stations).map(([name, station]) => [
    name, { name, label: options.stationLabels?.[name] ?? station.name,
      ...projectRailPosition(station.longitude, station.latitude) },
  ]));
  const links = new Map();
  const shapes = new Map();
  const matchedPaths = new Map();
  const maxShapeOffset = options.localMap ? 0.0025 : MAX_STOP_OFFSET;
  const pathTolerance = options.localMap ? 0.00015 : PATH_TOLERANCE;

  const journeys = data.trips.map((trip, index) => {
    const dayOffset = (trip.service_day_offset ?? 0) * DAY_SECONDS;
    const visits = trip.stops.map(stop => ({
      stationId: stop.station_id,
      arrival: stop.arrival === null ? null : asSeconds(stop.arrival) + dayOffset,
      departure: stop.departure === null ? null : asSeconds(stop.departure) + dayOffset,
    }));
    if (visits.length < 2 || visits.some(visit => !stations.has(visit.stationId))) {
      throw new Error('Invalid stops on scheduled trip ' + trip.trip_id);
    }

    const stationIds = visits.map(visit => visit.stationId);
    // The same published shape may be used for multiple stopping patterns.
    const rawShape = data.shapes[trip.shape_id];
    let paths;
    if (rawShape) {
      const pattern = JSON.stringify([trip.shape_id, ...stationIds]);
      if (!matchedPaths.has(pattern)) {
        if (!shapes.has(trip.shape_id)) {
          shapes.set(trip.shape_id, rawShape.map(([lon, lat]) => projectRailPosition(lon, lat)));
        }
        const points = shapes.get(trip.shape_id);
        const matched = matchStops(points, visits, stations, maxShapeOffset);
        matchedPaths.set(pattern, matched.slice(1).map((to, i) => trackPath(points, matched[i], to, pathTolerance)));
      }
      paths = matchedPaths.get(pattern);
    }
    const legs = visits.slice(1).map((to, i) => {
      const from = visits[i];
      const origin = from.stationId;
      const destination = to.stationId;
      const enter = from.departure ?? from.arrival;
      const end = to.arrival ?? to.departure;
      if (enter === null || end === null || end < enter ||
          (i > 0 && enter < (from.arrival ?? from.departure))) {
        throw new Error('Stop times are out of sequence on trip ' + trip.trip_id);
      }
      const path = paths?.[i];
      const key = path ? JSON.stringify([trip.shape_id, origin, destination]) : routeKey(origin, destination);
      links.set(key, links.get(key) ?? { key, origin, destination, path });
      return { origin, destination, enter, end, key };
    });

    const first = legs[0];
    const last = legs[legs.length - 1];
    const { name, short_name: line } = data.routes[trip.route_id];
    const label = trip.train_number ? 'Train ' + trip.train_number : line ?? name;
    return {
      id: index + 1, name, label, stops: stationIds, visits, legs, stopStatus: 'stopped',
      origin: first.origin, destination: last.destination, start: first.enter, end: last.end,
      searchText: normalizeSearch([label, name, trip.headsign ?? '',
        ...stationIds.flatMap(id => [id, stations.get(id).label, options.cityLabels?.[id] ?? ''])].join(' ')),
    };
  });

  if (!journeys.length) throw new Error('Timetable has no scheduled trips.');
  const dayWindow = data.replay_window_seconds;
  const maxTick = dayWindow ?? journeys.reduce((max, journey) => Math.max(max, journey.end), 1);
  return {
    stations, links, journeys, geography, region: options.region, cityLabels: options.cityLabels, localMap: options.localMap,
    fitNetwork: options.localMap || options.fitNetwork,
    routeCount: Object.keys(data.routes).length, lineCount: data.counts?.lines,
    serviceDate: data.service_date, dayWindow, maxTick,
    departureCount: journeys.filter(journey => journey.start >= 0 && journey.start < maxTick).length,
    arrivalCount: journeys.filter(journey => journey.end <= maxTick).length,
  };
}
