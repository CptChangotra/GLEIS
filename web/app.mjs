import { buildReplay, frameAt, normalizeSearch } from './replay.mjs';
import { buildTimetableReplay, formatServiceTime } from './timetable.mjs';
import { RailMap } from './map.mjs';
import { networks } from './networks.mjs';

const byId = id => document.getElementById(id);
const stateLabels = { moving: 'Moving', waiting: 'Queued', stopped: 'At station', arrived: 'Arrived', scheduled: 'Scheduled' };
const number = new Intl.NumberFormat('en');
const serviceDate = new Intl.DateTimeFormat('en', { dateStyle: 'long', timeZone: 'UTC' });
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const scenarioControl = byId('scenario');
const loadMessage = byId('load-message');
const traceView = byId('trace-view');
const traceCode = byId('trace-code');
const replayView = byId('replay-view');
const runButton = byId('run');
const runLabel = byId('run-label');
const viewJson = byId('view-json');
const pitchStatus = byId('pitch-status');
const playButton = byId('play');
const restartButton = byId('restart');
const timeline = byId('timeline');
const speed = byId('speed');
const search = byId('search');
const list = byId('train-list');
const detail = byId('train-detail');
const filters = [...document.querySelectorAll('[data-filter]')];
const railMap = new RailMap(byId('canvas'), byId('map-tooltip'), id => selectTrain(id, true));
const PAGE_SIZE = 100;

let replay;
let activeScenario;
let loadSequence = 0;
let traceSequence = 0;
let tick = 0;
let playing = false;
let selected = null;
let filter = 'all';
let query = '';
let rows = new Map();
let rowLimit;
let emptyRow;
let moreButton;
let frame;
let previousTime = null;
let lastPanelUpdate = -Infinity;
let lastPaintTime = -Infinity;
let animationRequest = null;
let detailSummary;
const traceCache = new Map();
const mapCache = new Map();
const replayCache = new Map();

const traceUrl = key => './data/' + networks[key].filename;
const displayDate = date => serviceDate.format(new Date(date + 'T00:00:00Z'));

async function fetchFile(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error('Unable to read ' + url + ' (' + response.status + ').');
  return response;
}

function loadTrace(key) {
  if (!traceCache.has(key)) {
    const loading = fetchFile(traceUrl(key)).then(async response => {
      const text = await response.text();
      return { text, output: JSON.parse(text) };
    });
    traceCache.set(key, loading);
    loading.catch(() => traceCache.delete(key));
  }
  return traceCache.get(key);
}

function loadMap(file) {
  if (!mapCache.has(file)) {
    const loading = fetchFile('./assets/' + file).then(response => response.json());
    mapCache.set(file, loading);
    loading.catch(() => mapCache.delete(file));
  }
  return mapCache.get(file);
}

function loadReplay(key) {
  if (!replayCache.has(key)) {
    const network = networks[key];
    const loading = Promise.all([
      loadTrace(key),
      network.map && loadMap('world-map.json'),
      network.map && network.map !== 'world-map.json' ? loadMap(network.map) : undefined,
    ]).then(([{ output }, world, details]) => {
      const geography = details ? { ...details, ...world } : world;
      return network.clock ? buildTimetableReplay(output, geography, network) : buildReplay(output, geography);
    });
    replayCache.set(key, loading);
    loading.catch(() => replayCache.delete(key));
  }
  return replayCache.get(key);
}

function renderTraceExcerpt(text, timetable) {
  const lines = text.trimEnd().split(/\r?\n/);
  const section = timetable ? /^\s*"trips"\s*:\s*\[/ : /^\s*"trace"\s*:\s*\[/;
  const traceStart = Math.max(0, lines.findIndex(line => section.test(line)));
  const end = Math.min(traceStart + 120, lines.length);
  const fragment = document.createDocumentFragment();
  for (let index = traceStart; index < end; index++) {
    const line = lines[index];
    const row = element('span', 'trace-line');
    const gutter = element('span', 'trace-number', String(index + 1));
    gutter.setAttribute('aria-hidden', 'true');
    row.append(gutter);
    let offset = 0;
    for (const match of line.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g)) {
      row.append(line.slice(offset, match.index));
      row.append(match[1] ? match[0] : element('span', 'trace-value', match[0]));
      offset = match.index + match[0].length;
    }
    row.append(line.slice(offset), '\n');
    fragment.append(row);
  }
  traceCode.replaceChildren(fragment);
  traceCode.parentElement.classList.add('has-lines');
  traceCode.parentElement.scrollTop = traceCode.parentElement.scrollLeft = 0;
  byId('trace-lines').textContent = (timetable ? 'Timetable excerpt' : 'Trace excerpt') + ' · lines ' + number.format(traceStart + 1)
    + '–' + number.format(end) + ' of ' + number.format(lines.length);
}

async function openTrace(key, returnFromMap = false) {
  const sequence = ++traceSequence;
  const network = networks[key];
  const timetable = Boolean(network.clock);
  setPlaying(false);
  replayView.hidden = true;
  replayView.classList.remove('revealed');
  traceView.hidden = false;
  loadMessage.hidden = true;
  pitchStatus.hidden = true;
  runButton.disabled = true;
  runLabel.textContent = 'Run & visualize';
  byId('heading-text').textContent = 'It starts with JSON';
  byId('replay-mode').textContent = timetable ? 'Timetable replay' : 'Trace replay';
  byId('lead').textContent = timetable
    ? 'Published stop times and station coordinates for ' + network.title + '.'
    : 'These are the raw train events recorded by the Rust simulator.';
  byId('pitch-copy').textContent = timetable
    ? 'Replay the timetable on a map and follow each train between its scheduled stops.'
    : 'Replay the events on a map and follow each train through the network.';
  byId('trace-file').textContent = network.filename;
  byId('raw-link').href = traceUrl(key);
  byId('trace-lines').textContent = timetable ? 'Timetable excerpt' : 'Trace excerpt';
  traceCode.parentElement.setAttribute('aria-label', timetable ? 'Raw JSON timetable excerpt' : 'Raw JSON trace excerpt');
  byId('trace-event-label').textContent = timetable ? 'Stop visits' : 'Trace events';
  byId('trace-departures').textContent = byId('trace-events').textContent = '—';
  traceCode.parentElement.classList.remove('has-lines');
  traceCode.textContent = timetable ? 'Loading timetable data…' : 'Loading simulator output…';
  if (returnFromMap) {
    byId('trace-title').focus({ preventScroll: true });
    window.scrollTo({ top: 0 });
  }

  try {
    const { text, output } = await loadTrace(key);
    if (sequence !== traceSequence) return;
    renderTraceExcerpt(text, timetable);
    const departures = timetable ? output.counts.departures ?? output.trips.length
      : output.scenario.services.reduce((total, service) => total + service.departures.length, 0);
    const events = timetable
      ? output.counts.carry_in ?? output.trips.reduce((total, trip) => total + trip.stops.length, 0)
      : output.trace.length;
    if (timetable && output.replay_window_seconds) byId('trace-event-label').textContent = 'Already en route';
    byId('trace-departures').textContent = number.format(departures);
    byId('trace-events').textContent = number.format(events);
    if (timetable) {
      const description = network.archived ? 'Archived timetable for ' : 'Published timetable for ';
      byId('lead').textContent = network.title + ' · ' + description + displayDate(output.service_date) + '.';
    }
    runButton.disabled = false;
  } catch (error) {
    if (sequence !== traceSequence) return;
    console.error(error);
    traceCode.textContent = 'Rail data could not load.';
    showRetry(pitchStatus, 'Unable to load this file.', () => void openTrace(key));
  }
}

function showRetry(container, message, retryAction) {
  const retry = element('button', 'retry', 'Retry');
  retry.type = 'button';
  retry.addEventListener('click', retryAction);
  container.replaceChildren(message, ' ', retry);
  container.hidden = false;
}

async function changeScenario(key, reveal = false) {
  const sequence = ++loadSequence;
  const network = networks[key];
  const wasPlaying = reveal || playing;
  setPlaying(false);
  scenarioControl.disabled = viewJson.disabled = true;
  playButton.disabled = restartButton.disabled = timeline.disabled = true;
  if (reveal) {
    pitchStatus.hidden = true;
    runButton.disabled = true;
    runLabel.textContent = 'Preparing map…';
  } else {
    loadMessage.textContent = 'Loading rail data…';
    loadMessage.hidden = false;
  }
  try {
    const next = await loadReplay(key);
    if (sequence !== loadSequence) return;
    replay = next;
    activeScenario = key;
    if (reveal) {
      traceView.hidden = true;
      replayView.hidden = false;
      replayView.classList.add('revealed');
    }
    tick = Math.min(network.initialTick, replay.maxTick);
    selected = null;
    search.value = query = '';
    setFilter(replay.serviceDate ? 'moving' : 'all');
    railMap.setReplay(replay);
    buildList();
    updateDetail();
    updateReplayLabels(network);
    timeline.max = replay.maxTick;
    playButton.disabled = restartButton.disabled = timeline.disabled = false;
    loadMessage.hidden = true;
    render(true);
    setPlaying(wasPlaying);
    if (reveal) {
      const title = byId('map-title');
      title.focus({ preventScroll: true });
      const bounds = title.getBoundingClientRect();
      if (window.innerWidth <= 800 || bounds.top < 0 || bounds.bottom > window.innerHeight * 0.6) {
        title.scrollIntoView({ block: 'start', behavior: reducedMotion.matches ? 'instant' : 'smooth' });
      }
    }
  } catch (error) {
    if (sequence !== loadSequence) return;
    console.error(error);
    if (reveal) {
      pitchStatus.textContent = 'The map could not load. Try running it again.';
      pitchStatus.hidden = false;
    } else {
      showRetry(loadMessage, 'This simulation could not load.', () => void changeScenario(key));
      if (replay) {
        scenarioControl.value = activeScenario;
        playButton.disabled = restartButton.disabled = timeline.disabled = false;
        setPlaying(wasPlaying);
      }
    }
  } finally {
    if (sequence === loadSequence) {
      scenarioControl.value = replayView.hidden ? key : activeScenario;
      scenarioControl.disabled = viewJson.disabled = false;
      if (reveal) {
        runButton.disabled = false;
        runLabel.textContent = 'Run & visualize';
      }
    }
  }
}

function updateReplayLabels(network) {
  const timetable = Boolean(replay.serviceDate);
  byId('replay-mode').textContent = timetable ? 'Timetable replay' : 'Trace replay';
  byId('heading-text').textContent = timetable ? network.title + ' timetable' : 'Rail network simulator';
  byId('lead').textContent = timetable
    ? displayDate(replay.serviceDate) + ' · ' + network.timeZone + ' · Estimated train positions'
    : 'Watch trains cross a simulated network, one tick at a time.';
  byId('timeline-label').textContent = timetable ? 'SCHEDULE CLOCK · ' + network.clock : 'SIMULATION TICK';
  byId('map-scenario').textContent = network.title + ' · ' + number.format(replay.departureCount ?? replay.journeys.length) + ' departures';
  byId('map-data-note').textContent = network.mapDescription ?? '';
  byId('map-data-note').hidden = !timetable;
  byId('legend-link-label').textContent = timetable ? 'Route' : 'Track';
  byId('metric-stations').textContent = number.format(replay.stations.size);
  const places = timetable ? 'Routes' : replay.geography ? 'Country zones' : 'Zones';
  byId('metric-zone-label').textContent = replay.dayWindow ? 'Departures' : places;
  byId('metric-zones').textContent = number.format(
    replay.dayWindow ? replay.departureCount : replay.routeCount ?? replay.zoneCount,
  );
  byId('metric-total').textContent = '/ ' + number.format(replay.arrivalCount ?? replay.journeys.length);

  const credit = byId('map-credit');
  credit.hidden = !replay.geography;
  if (!replay.geography) return;
  const sources = [
    ['Natural Earth', 'https://www.naturalearthdata.com/'],
    ...(replay.geography.credit ? [replay.geography.credit] : []),
    network.source ?? ['GeoNames', 'https://www.geonames.org/'],
  ];
  if (network.license) sources.push(network.license);
  credit.replaceChildren();
  for (const [label, url] of sources) {
    if (credit.childNodes.length) credit.append(' · ');
    const link = element('a', '', label);
    link.href = url;
    link.target = '_blank';
    link.rel = 'noopener';
    credit.append(link);
  }
}

function icon(name) {
  const namespace = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(namespace, 'svg');
  const use = document.createElementNS(namespace, 'use');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function label(station) {
  return replay.stations.get(station).label;
}

function route(origin, destination) {
  return label(origin) + ' → ' + label(destination);
}

function trainRow(journey) {
  const row = element('button', 'train-row');
  row.type = 'button';
  row.dataset.train = journey.id;
  row.setAttribute('aria-pressed', 'false');
  const glyph = element('span', 'train-icon');
  glyph.append(icon('rail'));
  const identity = element('span', 'train-identity');
  const title = element('strong', 'train-route', route(journey.origin, journey.destination));
  title.title = title.textContent;
  const leg = element('span', 'train-leg');
  identity.append(title, leg);
  const status = element('span', 'train-state');
  row.append(glyph, identity, status);
  return { row, leg, status };
}

function buildList() {
  rows.clear();
  emptyRow = element('p', 'empty', 'No journeys match this view.');
  moreButton = element('button', 'train-more');
  moreButton.type = 'button';
  moreButton.addEventListener('click', () => {
    rowLimit += PAGE_SIZE;
    render(true);
  });
  emptyRow.hidden = moreButton.hidden = true;
  list.replaceChildren(emptyRow, moreButton);
  resetListPage();
}

function resetListPage() {
  rowLimit = replay?.dayWindow ? PAGE_SIZE : Infinity;
  list.scrollTop = 0;
}

function setFilter(value) {
  filter = value;
  for (const button of filters) button.setAttribute('aria-pressed', String(button.dataset.filter === filter));
}

function selectTrain(id, reveal = false) {
  if (!replay) return;
  selected = id === selected ? null : id;
  updateDetail();
  render(true);
  if (selected && reveal) {
    const row = rows.get(selected)?.row;
    if (row) {
      const rowBox = row.getBoundingClientRect();
      const listBox = list.getBoundingClientRect();
      if (rowBox.top < listBox.top || rowBox.bottom > listBox.bottom) {
        list.scrollTop += rowBox.top - listBox.top;
      }
    }
  }
}

function updateDetail() {
  detail.replaceChildren();
  detail.hidden = !selected;
  byId('selected-legend').hidden = !selected;
  byId('activity-footer').hidden = Boolean(selected);
  detailSummary = null;
  if (!selected) return;

  const journey = replay.journeys[selected - 1];
  const title = element('h3', '', route(journey.origin, journey.destination));
  const close = element('button', 'icon-button close-detail');
  close.type = 'button';
  close.setAttribute('aria-label', 'Close train details');
  close.append(icon('close'));
  close.addEventListener('click', () => {
    selectTrain(journey.id);
    const row = rows.get(journey.id)?.row;
    if (row) row.focus();
    else search.focus();
  });
  detailSummary = element('p', 'detail-summary');
  const duration = replay.serviceDate
    ? formatServiceTime(journey.start) + '–' + formatServiceTime(journey.end) + ' ' + networks[activeScenario].clock
    : 'Tick ' + number.format(journey.start) + '–' + number.format(journey.end);
  const times = element('p', 'detail-times', journey.label + ' · ' + duration);
  const stops = element('details', 'route-stops');
  stops.append(element('summary', '', 'Route · ' + journey.stops.length + ' station visits'));
  const stopList = element('ol');
  for (const [index, station] of journey.stops.entries()) {
    const stop = element('li', '', label(station));
    const visit = journey.visits?.[index];
    if (visit) {
      const arrival = visit.arrival === null ? '' : 'Arr ' + formatServiceTime(visit.arrival);
      const departure = visit.departure === null ? '' : 'Dep ' + formatServiceTime(visit.departure);
      stop.append(element('span', '', [arrival, departure].filter(Boolean).join(' · ')));
    }
    stopList.append(stop);
  }
  stops.append(stopList);
  detail.append(title, close);
  if (replay.serviceDate && journey.name !== journey.label) {
    detail.append(element('p', 'detail-train-name', journey.name));
  }
  detail.append(detailSummary, times, stops);
}

function setText(node, value) {
  if (node.textContent !== value) node.textContent = value;
}

function positionLabel(position) {
  return replay.serviceDate ? formatServiceTime(position) : 'Tick ' + number.format(position);
}

function panelState(record) {
  const { journey, status, leg } = record;
  if (status === 'moving') return route(leg.origin, leg.destination);
  if (status === 'waiting') return 'Waiting at ' + label(leg.origin);
  if (status === 'stopped') return label(leg.origin) + ' · Dep ' + formatServiceTime(leg.enter);
  if (status === 'arrived') return 'Arrived · ' + positionLabel(journey.end);
  return 'Departs · ' + positionLabel(journey.start);
}

function updatePanel() {
  const matches = frame.states.filter(({ journey, status }) =>
    (filter === 'all' || filter === status) && journey.searchText.includes(query));
  const visible = matches.slice(0, rowLimit);
  if (selected && !visible.some(({ journey }) => journey.id === selected)) {
    const selectedRecord = matches.find(({ journey }) => journey.id === selected);
    if (selectedRecord) visible.unshift(selectedRecord);
  }
  const nextRows = new Map();
  let cursor = list.firstElementChild;
  for (const record of visible) {
    const { journey, status, leg } = record;
    const item = rows.get(journey.id) ?? trainRow(journey);
    if (item.row !== cursor) list.insertBefore(item.row, cursor);
    cursor = item.row.nextElementSibling;
    nextRows.set(journey.id, item);
    const pressed = String(selected === journey.id);
    if (item.row.getAttribute('aria-pressed') !== pressed) item.row.setAttribute('aria-pressed', pressed);
    const subtitle = journey.label + ' · ' + (leg ? panelState(record) : positionLabel(status === 'arrived' ? journey.end : journey.start));
    setText(item.leg, subtitle);
    if (item.status.textContent !== stateLabels[status]) {
      item.status.textContent = stateLabels[status];
      item.status.className = 'train-state ' + status;
    }
  }
  for (const [id, item] of rows) {
    if (!nextRows.has(id)) item.row.remove();
  }
  rows = nextRows;
  setText(byId('count'), number.format(matches.length));
  emptyRow.hidden = matches.length > 0;
  const remaining = matches.length - visible.length;
  moreButton.hidden = remaining === 0;
  if (remaining > 0) setText(moreButton, 'Show ' + Math.min(PAGE_SIZE, remaining) + ' more');
  if (detailSummary && selected) {
    const record = frame.states[selected - 1];
    setText(detailSummary, stateLabels[record.status] + ' · ' + panelState(record));
  }
}

function render(forcePanel = false, now = performance.now()) {
  if (!replay) return;
  lastPaintTime = now;
  frame = frameAt(replay.journeys, tick);
  railMap.update(frame, selected);
  const position = Math.floor(tick);
  if (Number(timeline.value) !== position) timeline.value = position;
  timeline.style.setProperty('--progress', (tick / replay.maxTick * 100) + '%');
  const clockValue = replay.serviceDate ? formatServiceTime(position) + ' ' + networks[activeScenario].clock : null;
  setText(byId('tick'), clockValue ?? number.format(position) + ' / ' + number.format(replay.maxTick));
  if (clockValue && timeline.getAttribute('aria-valuetext') !== clockValue) timeline.setAttribute('aria-valuetext', clockValue);
  else if (!clockValue && timeline.hasAttribute('aria-valuetext')) timeline.removeAttribute('aria-valuetext');
  setText(byId('metric-moving'), number.format(frame.moving));
  setText(byId('metric-arrivals'), number.format(frame.arrived));

  if (forcePanel || now - lastPanelUpdate >= 180) {
    lastPanelUpdate = now;
    updatePanel();
  }
}

function setPlaying(value) {
  playing = value;
  previousTime = null;
  const action = playing ? 'Pause' : 'Play';
  const label = action + ' simulation';
  playButton.replaceChildren(icon(action.toLowerCase()), element('span', '', action));
  playButton.setAttribute('aria-label', label);
  playButton.title = label;
  if (playing && !document.hidden && animationRequest === null) animationRequest = requestAnimationFrame(animate);
  if (!playing && animationRequest !== null) {
    cancelAnimationFrame(animationRequest);
    animationRequest = null;
  }
}

function animate(now) {
  animationRequest = null;
  if (!playing || document.hidden) return;
  if (previousTime !== null) {
    const elapsed = Math.min(now - previousTime, 100) / 1000;
    tick = Math.min(replay.maxTick, tick + elapsed * Number(speed.value) * networks[activeScenario].ticksPerSecond);
  }
  previousTime = now;
  const ended = tick >= replay.maxTick;
  if (ended || !replay.dayWindow || now - lastPaintTime >= 30) render(ended, now);
  if (ended) setPlaying(false);
  else animationRequest = requestAnimationFrame(animate);
}

function togglePlayback() {
  if (!replay || playButton.disabled) return;
  if (!playing && tick >= replay.maxTick) {
    tick = 0;
    render(true);
  }
  setPlaying(!playing);
}

scenarioControl.addEventListener('change', () => {
  const key = scenarioControl.value;
  if (replayView.hidden) void openTrace(key);
  else void changeScenario(key);
});
runButton.addEventListener('click', () => void changeScenario(scenarioControl.value, true));
viewJson.addEventListener('click', () => void openTrace(scenarioControl.value, true));
playButton.addEventListener('click', togglePlayback);
restartButton.addEventListener('click', () => {
  tick = 0;
  previousTime = null;
  render(true);
});
timeline.addEventListener('input', () => {
  setPlaying(false);
  tick = Number(timeline.value);
  render(true);
});
search.addEventListener('input', () => {
  query = normalizeSearch(search.value.trim());
  resetListPage();
  render(true);
});
for (const button of filters) {
  button.addEventListener('click', () => {
    setFilter(button.dataset.filter);
    resetListPage();
    render(true);
  });
}
list.addEventListener('click', event => {
  const row = event.target.closest('[data-train]');
  if (row) selectTrain(Number(row.dataset.train));
});
byId('zoom-in').addEventListener('click', () => railMap.zoom(1.35));
byId('zoom-out').addEventListener('click', () => railMap.zoom(1 / 1.35));
byId('fit-map').addEventListener('click', () => railMap.fit());
document.addEventListener('visibilitychange', () => {
  if (playing) setPlaying(true);
});
reducedMotion.addEventListener('change', event => {
  if (event.matches) setPlaying(false);
});

function setNavigation() {
  const target = location.hash === '#project' ? '#project' : '#simulator';
  for (const link of document.querySelectorAll('.nav-link')) {
    if (link.hash === target) link.setAttribute('aria-current', 'location');
    else link.removeAttribute('aria-current');
  }
}
window.addEventListener('hashchange', setNavigation);
setNavigation();
void openTrace(scenarioControl.value);
