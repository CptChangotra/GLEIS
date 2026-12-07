import { projectRailPosition } from './replay.mjs';

const CITY_LABELS = [
  'London', 'Paris', 'Madrid', 'Lisbon', 'Berlin', 'Warsow', 'Vienna', 'Rome', 'Athens', 'Istanbul',
  'Glasgow', 'Dublin', 'Copenhagen', 'Barcelona', 'Amsterdam', 'Brussels', 'Prague', 'Budapest',
  'Bucarest', 'Milan', 'Belgrade', 'Sofia', 'Hamburg', 'München', 'Lyon', 'Marseille',
];

const COUNTRY_LABELS = [
  ['UNITED KINGDOM', -4.4, 54], ['IRELAND', -8.1, 53.1], ['FRANCE', 2.8, 46.6],
  ['SPAIN', -3.2, 39], ['GERMANY', 10.1, 51.3], ['POLAND', 19.3, 52.9],
  ['ITALY', 13.1, 43.1], ['ROMANIA', 25.2, 46.9], ['SWEDEN', 15.1, 59],
  ['NORWAY', 8, 60], ['UKRAINE', 29, 49.5], ['TÜRKIYE', 32, 39.4],
  ['MOROCCO', -6, 32], ['ALGERIA', 2, 33.4],
];

const REGION_LABELS = {
  usa: [['CANADA', -105, 50.8], ['UNITED STATES', -99, 40], ['MEXICO', -103, 27], ['CUBA', -79.4, 22]],
  germany: [['GERMANY', 9.9, 51.1], ['NETHERLANDS', 5.6, 52.3], ['BELGIUM', 4.7, 50.8],
    ['FRANCE', 5.8, 47.6], ['POLAND', 15.2, 52.6], ['CZECHIA', 14.5, 49.6],
    ['SWITZERLAND', 8, 46.7], ['AUSTRIA', 13.5, 47.3], ['DENMARK', 9.5, 55.8]],
  india: [['INDIA', 79.5, 22.4], ['NEPAL', 84.4, 28.7], ['BANGLADESH', 90.2, 23.8],
    ['PAKISTAN', 71.3, 29.5], ['SRI LANKA', 80.4, 7.6], ['MYANMAR', 95.1, 21]],
  metro: [],
};

const MAP_COLORS = {
  background: '#151515', land: '#282828', boundary: '#4d4d4d',
  park: '#212b22', water: '#172533', road: '#3a3a3a', districtBorder: '#4c4c4c',
  grid: '#ffffff14', schematicGrid: '#ffffff30', country: '#a3a3a3',
  trackEdge: '#131313', track: '#b2b2b2b0',
  station: '#222222', stationEdge: '#d5d5d5', minorStationEdge: '#adadad',
  text: '#f5f5f5', activeTrack: '#ec001669', signal: '#ec0016',
  markerHalo: '#ec001638', markerEdge: '#ffdddfe6',
};

const WORLD_EDGE = projectRailPosition(180, -90);
const GRID_STEPS = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 20, 45, 90, 180];

const buildPolygonPath = rings => {
  if (!rings?.length) return null;
  const path = new Path2D();
  for (const ring of rings) {
    ring.forEach(([lon, lat], index) => {
      const point = projectRailPosition(lon, lat);
      if (index === 0) path.moveTo(point.x, point.y);
      else path.lineTo(point.x, point.y);
    });
    path.closePath();
  }
  return path;
};

const countryPaths = new WeakMap();

function getCountryPaths(countries) {
  if (!countryPaths.has(countries)) {
    countryPaths.set(countries, countries.map(rings => {
      let left = Infinity;
      let right = -Infinity;
      let top = Infinity;
      let bottom = -Infinity;
      for (const [lon, lat] of rings[0]) {
        const { x, y } = projectRailPosition(lon, lat);
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
      return { path: buildPolygonPath(rings), left, right, top, bottom };
    }));
  }
  return countryPaths.get(countries);
}

const buildLinePath = lines => {
  if (!lines?.length) return null;
  const path = new Path2D();
  for (const line of lines) {
    line.forEach(([lon, lat], index) => {
      const point = projectRailPosition(lon, lat);
      if (index === 0) path.moveTo(point.x, point.y);
      else path.lineTo(point.x, point.y);
    });
  }
  return path;
};

const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

function measurePath(points) {
  let distance = 0;
  return points.map((point, index) => {
    if (index > 0) distance += Math.hypot(point.x - points[index - 1].x, point.y - points[index - 1].y);
    return { x: point.x, y: point.y, distance };
  });
}

function pointOnPath(path, progress) {
  const distance = path[path.length - 1].distance * progress;
  let left = 0;
  let right = path.length - 1;
  while (left + 1 < right) {
    const middle = Math.floor((left + right) / 2);
    if (path[middle].distance <= distance) left = middle;
    else right = middle;
  }
  const a = path[left];
  const b = path[right];
  const length = b.distance - a.distance;
  const fraction = length ? (distance - a.distance) / length : 0;
  return { x: a.x + (b.x - a.x) * fraction, y: a.y + (b.y - a.y) * fraction };
}

export class RailMap {
  constructor(canvas, tooltip, onSelect) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.tooltip = tooltip;
    this.onSelect = onSelect;
    this.backdrop = document.createElement('canvas');
    this.base = this.backdrop.getContext('2d');
    this.camera = { x: 0, y: 0, zoom: 1 };
    this.width = 1;
    this.height = 1;
    this.dpr = 1;
    this.targets = [];
    this.pointers = new Map();

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(canvas);
    canvas.addEventListener('pointerdown', event => this.pointerDown(event));
    canvas.addEventListener('pointermove', event => this.pointerMove(event));
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      canvas.addEventListener(type, event => this.pointerEnd(event));
    }
    canvas.addEventListener('pointerleave', () => this.hideTooltip());
    canvas.addEventListener('wheel', event => {
      if (!this.replay || (!event.ctrlKey && !event.metaKey && document.activeElement !== canvas)) return;
      event.preventDefault();
      const p = this.localPoint(event);
      this.zoom(Math.exp(-clamp(event.deltaY, -150, 150) * 0.004), p.x, p.y);
    }, { passive: false });
    canvas.addEventListener('keydown', event => this.keyDown(event));
  }

  setReplay(replay) {
    this.replay = replay;
    this.frame = null;
    this.selected = null;
    this.hideTooltip();
    const stations = [...replay.stations.values()];
    this.bounds = {
      left: Math.min(...stations.map(station => station.x)),
      right: Math.max(...stations.map(station => station.x)),
      top: Math.min(...stations.map(station => station.y)),
      bottom: Math.max(...stations.map(station => station.y)),
    };
    this.tracks = new Map();
    for (const { key, origin, destination, path } of replay.links.values()) {
      const a = replay.stations.get(origin);
      const b = replay.stations.get(destination);
      const bend = replay.geography && !replay.serviceDate ? 0.095 : 0;
      this.tracks.set(key, {
        a, b, path: path && measurePath(path),
        control: { x: (a.x + b.x) / 2 + (b.y - a.y) * bend,
          y: (a.y + b.y) / 2 + (a.x - b.x) * bend },
      });
    }
    this.countries = replay.geography && getCountryPaths(replay.geography.countries);
    this.cityParks = buildPolygonPath(replay.geography?.parks);
    this.cityWater = buildPolygonPath(replay.geography?.water);
    this.cityWaterways = buildLinePath(replay.geography?.waterways);
    this.cityRoads = buildLinePath(replay.geography?.roads);
    this.cityBorders = buildLinePath(replay.geography?.borders);
    this.fitted = true;
    this.resize();
  }

  resize() {
    const worldView = this.countries && !this.fitted && this.camera.zoom === this.minimumZoom();
    this.width = Math.max(1, this.canvas.clientWidth);
    this.height = Math.max(1, this.canvas.clientHeight);
    this.dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.canvas.width = this.backdrop.width = Math.round(this.width * this.dpr);
    this.canvas.height = this.backdrop.height = Math.round(this.height * this.dpr);
    if (!this.replay) return;
    if (this.fitted) {
      this.fit();
    } else {
      const minimum = this.minimumZoom();
      this.camera.zoom = worldView ? minimum : Math.max(this.camera.zoom, minimum);
      this.constrainCamera();
      this.redraw();
    }
  }

  fit() {
    if (!this.bounds) return;
    const { left, right, top, bottom } = this.bounds;
    const tight = this.width < 550;
    const scoped = this.replay.fitNetwork;
    const paddingX = scoped ? 52 : tight ? 48 : 100;
    const paddingY = scoped ? 64 : tight ? 112 : 80;
    const minimumSpan = scoped ? 0.001 : 1;
    this.fitScale = Math.min(
      Math.max(1, this.width - paddingX) / Math.max(minimumSpan, right - left),
      Math.max(1, this.height - paddingY) / Math.max(minimumSpan, bottom - top),
    );
    this.camera = { x: (left + right) / 2, y: (top + bottom) / 2, zoom: this.fitScale };
    this.constrainCamera();
    this.fitted = true;
    this.redraw();
  }

  minimumZoom() {
    if (!this.countries) return this.fitScale * 0.7;
    return Math.min(this.width / (2 * WORLD_EDGE.x), this.height / (2 * WORLD_EDGE.y));
  }

  constrainCamera() {
    if (!this.countries) return;
    const maxX = Math.max(0, WORLD_EDGE.x - this.width / (2 * this.camera.zoom));
    const maxY = Math.max(0, WORLD_EDGE.y - this.height / (2 * this.camera.zoom));
    this.camera.x = clamp(this.camera.x, -maxX, maxX);
    this.camera.y = clamp(this.camera.y, -maxY, maxY);
  }

  zoom(factor, x = this.width / 2, y = this.height / 2) {
    if (!this.replay) return;
    const old = this.camera.zoom;
    const next = clamp(old * factor, this.minimumZoom(), this.fitScale * 9);
    this.camera.x += (x - this.width / 2) * (1 / old - 1 / next);
    this.camera.y += (y - this.height / 2) * (1 / old - 1 / next);
    this.camera.zoom = next;
    this.constrainCamera();
    this.fitted = false;
    this.redraw();
  }

  pan(x, y) {
    this.camera.x -= x / this.camera.zoom;
    this.camera.y -= y / this.camera.zoom;
    this.constrainCamera();
    this.fitted = false;
    this.redraw();
  }

  screen(point) {
    return {
      x: (point.x - this.camera.x) * this.camera.zoom + this.width / 2,
      y: (point.y - this.camera.y) * this.camera.zoom + this.height / 2,
    };
  }

  drawTrack(context, track) {
    if (track.path) {
      const first = this.screen(track.path[0]);
      context.moveTo(first.x, first.y);
      for (let i = 1; i < track.path.length; i++) {
        const point = this.screen(track.path[i]);
        context.lineTo(point.x, point.y);
      }
      return;
    }
    const a = this.screen(track.a);
    const b = this.screen(track.b);
    const c = this.screen(track.control);
    context.moveTo(a.x, a.y);
    context.quadraticCurveTo(c.x, c.y, b.x, b.y);
  }

  redraw() {
    const ctx = this.base;
    const { width, height, dpr } = this;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = MAP_COLORS.background;
    ctx.fillRect(0, 0, width, height);
    const zoom = this.camera.zoom;
    const cityDetail = this.replay.localMap ? clamp(4 * zoom / this.fitScale - 1, 0, 1) : 0;
    if (this.countries) {
      const p = this.screen({ x: 0, y: 0 });
      const scale = zoom * dpr;
      ctx.save();
      ctx.setTransform(scale, 0, 0, scale, p.x * dpr, p.y * dpr);
      const halfWidth = (width / 2 + 1) / zoom;
      const halfHeight = (height / 2 + 1) / zoom;
      const viewLeft = this.camera.x - halfWidth;
      const viewRight = this.camera.x + halfWidth;
      const viewTop = this.camera.y - halfHeight;
      const viewBottom = this.camera.y + halfHeight;
      ctx.fillStyle = MAP_COLORS.land;
      ctx.strokeStyle = MAP_COLORS.boundary;
      ctx.lineWidth = 0.77 / zoom;
      for (const { path, left, right, top, bottom } of this.countries) {
        if (right < viewLeft || left > viewRight || bottom < viewTop || top > viewBottom) continue;
        ctx.fill(path, 'evenodd');
        ctx.stroke(path);
      }
      ctx.restore();
    }

    if (cityDetail > 0) {
      const p = this.screen({ x: 0, y: 0 });
      const scale = zoom * dpr;
      ctx.save();
      ctx.setTransform(scale, 0, 0, scale, p.x * dpr, p.y * dpr);
      ctx.globalAlpha = cityDetail;
      if (this.cityParks) {
        ctx.fillStyle = MAP_COLORS.park;
        ctx.fill(this.cityParks, 'evenodd');
      }
      if (this.cityWater) {
        ctx.fillStyle = MAP_COLORS.water;
        ctx.fill(this.cityWater, 'evenodd');
      }
      if (this.cityWaterways) {
        ctx.strokeStyle = MAP_COLORS.water;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.lineWidth = Math.max(1.25 / zoom, 0.0008);
        ctx.stroke(this.cityWaterways);
      }
      if (this.cityRoads) {
        ctx.strokeStyle = MAP_COLORS.road;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.lineWidth = 0.85 / zoom;
        ctx.stroke(this.cityRoads);
      }
      if (this.cityBorders) {
        ctx.strokeStyle = MAP_COLORS.districtBorder;
        ctx.lineWidth = 0.8 / zoom;
        ctx.setLineDash([4 / zoom, 3 / zoom]);
        ctx.stroke(this.cityBorders);
        ctx.setLineDash([]);
      }
      ctx.restore();
    }

    const gridStep = GRID_STEPS.find(step => step * zoom >= 24) ?? GRID_STEPS.at(-1);
    const grid = this.countries ? gridStep * zoom : 36;
    const origin = this.screen({ x: 0, y: 0 });
    ctx.strokeStyle = this.countries ? MAP_COLORS.grid : MAP_COLORS.schematicGrid;
    ctx.lineWidth = 0.65;
    ctx.beginPath();
    for (let x = origin.x % grid; x < width; x += grid) {
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
    }
    for (let y = origin.y % grid; y < height; y += grid) {
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
    }
    ctx.stroke();

    if (this.replay.localMap ? cityDetail > 0 : this.replay.geography && zoom >= 8) {
      ctx.save();
      if (this.replay.localMap) ctx.globalAlpha = cityDetail;
      ctx.font = '600 9px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'alphabetic';
      ctx.fillStyle = MAP_COLORS.country;
      const areaLabels = this.replay.geography.labels ?? REGION_LABELS[this.replay.region] ?? COUNTRY_LABELS;
      for (const [label, lon, lat] of areaLabels) {
        const p = this.screen(projectRailPosition(lon, lat));
        ctx.fillText(label, p.x, p.y);
      }
      ctx.restore();
    }

    ctx.beginPath();
    for (const track of this.tracks.values()) this.drawTrack(ctx, track);
    ctx.strokeStyle = MAP_COLORS.trackEdge;
    ctx.lineWidth = 3.1;
    ctx.stroke();
    ctx.strokeStyle = MAP_COLORS.track;
    ctx.lineWidth = 1.15;
    ctx.stroke();

    const cityLabels = this.replay.cityLabels;
    const priorities = cityLabels ? Object.keys(cityLabels) : CITY_LABELS;
    const labeled = this.countries ? new Set(this.width < 510 ? priorities.slice(0, 10) : priorities) : new Set(this.replay.stations.keys());
    const showAll = this.camera.zoom > this.fitScale * 1.8;
    const dense = this.replay.stations.size > 1000 && this.replay.dayWindow && !showAll;
    this.stationTargets = [];
    const labels = [];
    for (const station of this.replay.stations.values()) {
      const p = this.screen(station);
      if (p.x < -25 || p.y < -25 || p.x > width + 25 || p.y > height + 25) continue;
      const major = labeled.has(station.name);
      const radius = !this.countries ? 5 : major ? 2.6 : dense ? 1.15 : 1.8;
      this.stationTargets.push({ ...p, label: station.label });
      ctx.beginPath();
      ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
      ctx.fillStyle = dense && !major ? MAP_COLORS.minorStationEdge : MAP_COLORS.station;
      ctx.fill();
      if (!dense || major) {
        ctx.lineWidth = 1;
        ctx.strokeStyle = major ? MAP_COLORS.stationEdge : MAP_COLORS.minorStationEdge;
        ctx.stroke();
      }
      if (major || showAll) labels.push({
        ...p, radius, priority: priorities.indexOf(station.name),
        text: (!showAll && cityLabels?.[station.name]) || station.label,
      });
    }

    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    ctx.font = this.countries ? '600 11px system-ui, sans-serif' : '700 14px system-ui, sans-serif';
    const used = [];
    labels.sort((a, b) => (a.priority < 0 ? 99 : a.priority) - (b.priority < 0 ? 99 : b.priority));
    for (const p of labels) {
      const textWidth = ctx.measureText(p.text).width;
      const left = p.x + p.radius + 3;
      const right = left + textWidth;
      if (right > width - 5 || left < 4 || p.y < 8 || p.y > height - 8) continue;
      if (used.some(box => right + 5 > box.left && left - 5 < box.right && Math.abs(box.y - p.y) < 14)) continue;
      used.push({ left, right, y: p.y });
      ctx.lineWidth = 2.8;
      ctx.strokeStyle = MAP_COLORS.background;
      ctx.strokeText(p.text, left, p.y);
      ctx.fillStyle = MAP_COLORS.text;
      ctx.fillText(p.text, left, p.y);
    }

    this.paint();
  }

  update(frame, selected) {
    this.frame = frame;
    this.selected = selected;
    this.paint();
  }

  paint() {
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.drawImage(this.backdrop, 0, 0, this.width, this.height);
    this.targets = [];
    if (!this.frame) return;

    const active = this.frame.states.filter(state => state.status === 'moving');
    const dense = this.replay.stations.size > 1000 && this.replay.dayWindow && this.camera.zoom <= this.fitScale * 1.8;
    const activeLinks = new Set(active.map(state => state.leg.key));
    ctx.beginPath();
    for (const key of activeLinks) this.drawTrack(ctx, this.tracks.get(key));
    ctx.strokeStyle = MAP_COLORS.activeTrack;
    ctx.lineWidth = dense ? 1.35 : 2;
    ctx.stroke();

    const selected = this.selected ? this.frame.states[this.selected - 1] : null;
    if (selected) {
      ctx.beginPath();
      for (const leg of selected.journey.legs) this.drawTrack(ctx, this.tracks.get(leg.key));
      ctx.lineCap = 'round';
      ctx.strokeStyle = MAP_COLORS.text;
      ctx.lineWidth = 4;
      ctx.stroke();
      ctx.strokeStyle = MAP_COLORS.signal;
      ctx.lineWidth = 2;
      ctx.stroke();
    }

    const points = [];
    for (const state of active) {
      const target = this.trainPoint(state);
      if (target.x < -8 || target.y < -8 || target.x > this.width + 8 || target.y > this.height + 8) continue;
      if (state !== selected) points.push(target);
    }

    // Draw each layer for all trains in a single pass so overlapping markers remain legible.
    for (const [radius, color] of [
      [dense ? 3.6 : 5.4, MAP_COLORS.markerHalo],
      [dense ? 2.4 : 3.5, MAP_COLORS.markerEdge],
      [dense ? 1.8 : 2.65, MAP_COLORS.signal],
    ]) {
      ctx.beginPath();
      for (const p of points) {
        ctx.moveTo(p.x + radius, p.y);
        ctx.arc(p.x, p.y, radius, 0, Math.PI * 2);
      }
      ctx.fillStyle = color;
      ctx.fill();
    }
    this.targets = points;

    if (selected) {
      const p = this.trainPoint(selected);
      ctx.beginPath();
      ctx.arc(p.x, p.y, 7, 0, Math.PI * 2);
      ctx.fillStyle = MAP_COLORS.background;
      ctx.fill();
      ctx.strokeStyle = MAP_COLORS.text;
      ctx.lineWidth = 1.7;
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(p.x, p.y, 3.1, 0, Math.PI * 2);
      ctx.fillStyle = MAP_COLORS.signal;
      ctx.fill();
      this.targets.unshift(p);
    }
  }

  trainPoint({ journey, status, leg, progress }) {
    let point;
    if (status === 'moving') {
      const { a, b, path, control } = this.tracks.get(leg.key);
      const t = a.name === leg.origin ? progress : 1 - progress;
      const u = 1 - t;
      point = path ? pointOnPath(path, t) : {
        x: u * u * a.x + 2 * u * t * control.x + t * t * b.x,
        y: u * u * a.y + 2 * u * t * control.y + t * t * b.y,
      };
    } else {
      const station = status === 'arrived' ? journey.destination : leg?.origin ?? journey.origin;
      point = this.replay.stations.get(station);
    }
    const label = this.replay.stations.get(journey.origin).label + ' → ' + this.replay.stations.get(journey.destination).label;
    return { ...this.screen(point), id: journey.id, label };
  }

  keyDown(event) {
    if (!this.replay) return;
    const moves = { ArrowLeft: [28, 0], ArrowRight: [-28, 0], ArrowUp: [0, 28], ArrowDown: [0, -28] };
    if (moves[event.key]) this.pan(...moves[event.key]);
    else if (event.key === '+' || event.key === '=') this.zoom(1.35);
    else if (event.key === '-') this.zoom(1 / 1.35);
    else if (event.key === 'Home') this.fit();
    else return;
    event.preventDefault();
  }

  localPoint(event) {
    const box = this.canvas.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  }

  pointerDown(event) {
    if (!this.replay || event.button !== 0) return;
    const point = this.localPoint(event);
    this.pointers.set(event.pointerId, { start: point, point });
    this.dragged = this.pointers.size > 1;
    this.canvas.setPointerCapture(event.pointerId);
    this.hideTooltip();
  }

  pointerMove(event) {
    const point = this.localPoint(event);
    const pointer = this.pointers.get(event.pointerId);
    if (!pointer) {
      if (event.pointerType === 'mouse') this.showTooltip(point);
      return;
    }

    if (this.pointers.size === 2) {
      const other = [...this.pointers.values()].find(entry => entry !== pointer).point;
      const before = Math.hypot(pointer.point.x - other.x, pointer.point.y - other.y);
      const after = Math.hypot(point.x - other.x, point.y - other.y);
      if (before > 1 && after > 1) this.zoom(after / before, (point.x + other.x) / 2, (point.y + other.y) / 2);
    } else {
      const distance = Math.hypot(point.x - pointer.start.x, point.y - pointer.start.y);
      if (this.dragged || distance > 4) {
        this.dragged = true;
        this.canvas.classList.add('is-dragging');
        this.pan(point.x - pointer.point.x, point.y - pointer.point.y);
      }
    }
    pointer.point = point;
  }

  pointerEnd(event) {
    if (!this.pointers.delete(event.pointerId)) return;
    if (this.pointers.size) return;
    this.canvas.classList.remove('is-dragging');
    if (event.type !== 'pointerup' || this.dragged) return;
    const point = this.localPoint(event);
    const target = this.nearest(point, this.targets, event.pointerType === 'touch' ? 13 : 9);
    if (target) this.onSelect(target.id);
    else this.showTooltip(point);
  }

  nearest(point, targets, range) {
    let best = null;
    for (const candidate of targets) {
      const distance = Math.hypot(candidate.x - point.x, candidate.y - point.y);
      if (distance < range) {
        range = distance;
        best = candidate;
      }
    }
    return best;
  }

  showTooltip(point) {
    if (!this.stationTargets) return;
    const train = this.nearest(point, this.targets, 8);
    const target = train ?? this.nearest(point, this.stationTargets, 7);
    this.canvas.classList.toggle('has-target', Boolean(train));
    if (!target) {
      this.hideTooltip();
      return;
    }
    this.tooltip.textContent = target.label;
    this.tooltip.hidden = false;
    this.tooltip.style.left = clamp(point.x + 12, 8, this.width - this.tooltip.offsetWidth - 8) + 'px';
    this.tooltip.style.top = clamp(point.y - 36, 8, this.height - 34) + 'px';
  }

  hideTooltip() {
    this.tooltip.hidden = true;
    this.canvas.classList.remove('has-target');
  }
}
