export const routeKey = (origin, destination) => JSON.stringify([origin, destination].sort());
export const projectRailPosition = (longitude, latitude) => ({ x: longitude * 0.84, y: -latitude });
const directedKey = (origin, destination) => JSON.stringify([origin, destination]);
const eventKey = (tick, name, station) => JSON.stringify([tick, name, station]);

export function buildReplay({ scenario, trace }, geography) {
  const stations = new Map();
  for (const zone of scenario.zones) {
    for (const { name, pos } of zone.locations) {
      const city = geography?.stations[name];
      stations.set(name, { name, zone: zone.name, label: city?.[2] ?? name,
        ...(city ? projectRailPosition(city[0], city[1]) : pos) });
    }
  }

  const links = new Map();
  const directed = new Map();
  for (const [origin, connections] of Object.entries(scenario.connections)) {
    for (const { destination, distance } of connections) {
      const key = routeKey(origin, destination);
      links.set(key, links.get(key) ?? { key, origin, destination });
      directed.set(directedKey(origin, destination), { key, distance, occupiedUntil: 0 });
    }
  }

  const journeys = [];
  const expected = new Map();
  function queue(tick, journey, station) {
    const key = eventKey(tick, journey.name, station);
    if (!expected.has(key)) expected.set(key, []);
    expected.get(key).push(journey);
  }

  for (const service of scenario.services) {
    for (const start of service.departures) {
      const id = journeys.length + 1;
      const journey = { id, label: 'GL-' + String(id).padStart(3, '0'), name: service.name,
        origin: service.origin, destination: service.destination, start, legs: [], stops: [service.origin] };
      journeys.push(journey);
      queue(start, journey, service.origin);
    }
  }

  // Service names can repeat. Match each event to a scheduled departure or a
  // previous leg whose calculated arrival is due at this tick and station.
  for (const event of [...trace].sort((a, b) => a.tick - b.tick)) {
    const { tick, train, origin, destination } = event;
    const key = eventKey(tick, train, origin);
    const candidates = expected.get(key);
    if (!candidates?.length) throw new Error('Trace event has no corresponding departure or arrival.');
    const journey = candidates.shift();
    if (!candidates.length) expected.delete(key);

    if (destination === null) {
      if (origin !== journey.destination) throw new Error('Journey ended at an unexpected station.');
      journey.end = tick;
      continue;
    }

    const track = directed.get(directedKey(origin, destination));
    if (!track) throw new Error('Trace event refers to a missing track.');
    const enter = Math.max(tick, track.occupiedUntil);
    const end = enter + track.distance;
    track.occupiedUntil = end;
    journey.legs.push({ origin, destination, enter, end, key: track.key });
    journey.stops.push(destination);
    queue(end, journey, destination);
  }

  if (!journeys.length || expected.size) throw new Error('Trace does not contain all scheduled journeys.');
  for (const journey of journeys) {
    journey.searchText = normalizeSearch([journey.label, journey.name,
      ...journey.stops.flatMap(name => [name, stations.get(name).label])].join(' '));
  }
  return {
    stations, links, journeys, geography,
    maxTick: journeys.reduce((max, journey) => Math.max(max, journey.end), 1),
    zoneCount: scenario.zones.length,
  };
}

export function normalizeSearch(value) {
  return value.toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '');
}

export function frameAt(journeys, tick) {
  let moving = 0;
  let arrived = 0;
  const states = journeys.map(journey => {
    if (tick >= journey.end) {
      arrived++;
      return { journey, status: 'arrived' };
    }
    if (tick < journey.start) return { journey, status: 'scheduled' };
    const leg = journey.legs.find(segment => tick < segment.end);
    if (tick < leg.enter) return { journey, leg, status: journey.stopStatus ?? 'waiting' };
    moving++;
    return { journey, leg, status: 'moving', progress: (tick - leg.enter) / (leg.end - leg.enter) };
  });
  return { moving, arrived, states };
}
