// Transit in one weekday, per metro area: every scheduled bus and train trip from the agencies'
// own GTFS schedule feeds, placed along its route minute by minute.
//
// Writes, for each city in transit-cities.json:
//   public/data/transit-<city>.json      a normal time-series dataset (vehicles in service through
//                                         the day, by mode), so captions, claim checks, pages, the
//                                         AI connector and the auto-poster all work unchanged
//   public/data/transit/<city>.json      the map: route shapes, trip timings, Census water outlines
//                                         and major roads
//   public/data/transit/<city>-sat/      USGS satellite tiles (public domain), fetched once and kept
//
//   node scripts/build-transit.mjs [city]          downloads the feeds (runs in GitHub Actions)
//   GTFS_FILE=feed.zip node scripts/build-transit.mjs twin-cities   uses a local feed instead
import fs from 'node:fs/promises';
import path from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const OUT = path.join(ROOT, 'public', 'data');
const CITIES = JSON.parse(await fs.readFile(path.join(ROOT, 'scripts', 'transit-cities.json'), 'utf8'));
const BIN = 5 * 60; // seconds per point in the vehicles-in-service series
const MIN_GAP = 120; // keep a stop time at least every 2 minutes of travel (positions between are interpolated along the route)

// ---------- small helpers ----------
async function download(url) {
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'CivicChartsBot/1.0 (+https://civiccharts.com/about/)' } });
      if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
      return new Uint8Array(await r.arrayBuffer());
    } catch (e) { if (i === 2) throw new Error(`${url}: ${e.message}`); await new Promise(r => setTimeout(r, 3000 * (i + 1))); }
  }
}
// GTFS CSV: header row, optional quoted fields, possible BOM and CRLF.
function* rows(text) {
  text = text.replace(/^﻿/, '');
  let i = 0, header = null;
  const n = text.length;
  while (i < n) {
    let end = text.indexOf('\n', i); if (end < 0) end = n;
    let line = text.slice(i, end); i = end + 1;
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line) continue;
    let f;
    if (!line.includes('"')) f = line.split(',');
    else {
      // Quoted fields; a quoted field may contain newlines, so keep reading until quotes balance.
      while ((line.match(/"/g) || []).length % 2 && i < n) { let e2 = text.indexOf('\n', i); if (e2 < 0) e2 = n; line += '\n' + text.slice(i, e2).replace(/\r$/, ''); i = e2 + 1; }
      f = []; let cur = '', q = false;
      for (let k = 0; k < line.length; k++) {
        const c = line[k];
        if (q) { if (c === '"') { if (line[k + 1] === '"') { cur += '"'; k++; } else q = false; } else cur += c; }
        else if (c === '"') q = true; else if (c === ',') { f.push(cur); cur = ''; } else cur += c;
      }
      f.push(cur);
    }
    if (!header) { header = f.map(h => h.trim()); continue; }
    const o = {}; header.forEach((h, k) => { o[h] = f[k] ?? ''; });
    yield o;
  }
}
const secs = s => { if (!s) return null; const [h, m, x] = s.trim().split(':').map(Number); return h * 3600 + m * 60 + (x || 0); };
const ymd = d => d.toISOString().slice(0, 10).replace(/-/g, '');
const clock = s => { const h = Math.floor(s / 3600) % 24, m = Math.floor(s / 60) % 60; return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`; };

// Douglas-Peucker on [x, y] points in meters; keeps first and last.
function simplify(pts, tol) {
  if (pts.length < 3) return pts.map((_, i) => i);
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop(); let best = -1, bi = -1;
    const [ax, ay] = pts[a], [bx, by] = pts[b], dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = pts[i];
      let t = L2 ? ((px - ax) * dx + (py - ay) * dy) / L2 : 0; t = Math.max(0, Math.min(1, t));
      const ex = ax + t * dx - px, ey = ay + t * dy - py, d = ex * ex + ey * ey;
      if (d > best) { best = d; bi = i; }
    }
    if (best > tol * tol) { keep[bi] = 1; stack.push([a, bi], [bi, b]); }
  }
  return [...keep.keys()].filter(i => keep[i]);
}
// Delta-encoded integers as one comma-separated string (compact and fast to parse).
const enc = a => { let prev = 0; return a.map(v => { const d = v - prev; prev = v; return d; }).join(','); };

// ---------- shapefile (Census TIGER water) ----------
function readShp(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength), out = [];
  let o = 100;
  while (o + 8 <= buf.byteLength) {
    const len = dv.getInt32(o + 4, false) * 2; const rec = o + 8; o = rec + len;
    if (![3, 5].includes(dv.getInt32(rec, true))) { out.push(null); continue; } // lines and polygons only
    const nParts = dv.getInt32(rec + 36, true), nPts = dv.getInt32(rec + 40, true);
    const parts = []; for (let i = 0; i < nParts; i++) parts.push(dv.getInt32(rec + 44 + i * 4, true));
    const p0 = rec + 44 + nParts * 4, rings = [];
    for (let i = 0; i < nParts; i++) {
      const a = parts[i], b = i + 1 < nParts ? parts[i + 1] : nPts, ring = [];
      for (let k = a; k < b; k++) ring.push([dv.getFloat64(p0 + k * 16, true), dv.getFloat64(p0 + k * 16 + 8, true)]);
      rings.push(ring);
    }
    out.push(rings);
  }
  return out;
}
function readDbf(buf) {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const n = dv.getUint32(4, true), hlen = dv.getUint16(8, true), rlen = dv.getUint16(10, true), fields = [];
  for (let o = 32; buf[o] !== 0x0d; o += 32) fields.push({ name: strFromU8(buf.subarray(o, o + 11)).replace(/\0.*$/, ''), len: buf[o + 16] });
  const recs = [];
  for (let r = 0; r < n; r++) {
    let o = hlen + r * rlen + 1; const rec = {};
    for (const f of fields) { rec[f.name] = strFromU8(buf.subarray(o, o + f.len)).trim(); o += f.len; }
    recs.push(rec);
  }
  return recs;
}

// ---------- one city ----------
async function buildCity(key, cfg) {
  const t0 = Date.now();
  // 1. Feeds. Several agencies in one metro are merged; ids are prefixed so they can't collide.
  const routes = new Map(), trips = new Map(), shapes = new Map(), stops = new Map(), services = new Map(), exceptions = new Map(), agencies = [];
  let range = [null, null];
  for (const [fi, feed] of cfg.feeds.entries()) {
    const zip = unzipSync(process.env.GTFS_FILE && fi === 0 ? new Uint8Array(await fs.readFile(process.env.GTFS_FILE)) : await download(feed.url));
    const txt = name => (zip[name] ? strFromU8(zip[name]) : '');
    const P = `${fi}:`;
    for (const a of rows(txt('agency.txt'))) agencies.push(a.agency_name);
    for (const r of rows(txt('routes.txt'))) routes.set(P + r.route_id, { type: +r.route_type, short: r.route_short_name, long: r.route_long_name, color: r.route_color });
    for (const c of rows(txt('calendar.txt'))) {
      services.set(P + c.service_id, { days: [c.sunday, c.monday, c.tuesday, c.wednesday, c.thursday, c.friday, c.saturday].map(Number), start: c.start_date, end: c.end_date });
      if (!range[0] || c.start_date < range[0]) range[0] = c.start_date;
      if (!range[1] || c.end_date > range[1]) range[1] = c.end_date;
    }
    for (const c of rows(txt('calendar_dates.txt'))) {
      const k = P + c.service_id; if (!exceptions.has(k)) exceptions.set(k, []);
      exceptions.get(k).push([c.date, +c.exception_type]);
    }
    for (const t of rows(txt('trips.txt'))) trips.set(P + t.trip_id, { route: P + t.route_id, service: P + t.service_id, shape: t.shape_id ? P + t.shape_id : null, times: [] });
    for (const s of rows(txt('stops.txt'))) stops.set(P + s.stop_id, [+s.stop_lon, +s.stop_lat]);
    for (const s of rows(txt('shapes.txt'))) {
      const k = P + s.shape_id; if (!shapes.has(k)) shapes.set(k, []);
      shapes.get(k).push([+s.shape_pt_sequence, +s.shape_pt_lon, +s.shape_pt_lat, s.shape_dist_traveled === '' || s.shape_dist_traveled == null ? null : +s.shape_dist_traveled]);
    }
    feed._stopTimes = txt('stop_times.txt'); // parsed below, once the service day is known
    console.log(`  feed ${feed.publisher}: ${trips.size} trips so far, ${shapes.size} shapes`);
  }

  // 2. The service day: the busiest Tuesday, Wednesday or Thursday in the next three weeks that
  // the feed covers (skips holidays, which run reduced schedules).
  const active = date => {
    const dow = date.getUTCDay(), d = ymd(date), on = new Set();
    for (const [id, s] of services) if (s.days[dow] && d >= s.start && d <= s.end) on.add(id);
    for (const [id, ex] of exceptions) for (const [dd, type] of ex) if (dd === d) { if (type === 1) on.add(id); else on.delete(id); }
    return on;
  };
  const today = new Date(); today.setUTCHours(0, 0, 0, 0);
  let best = null;
  for (let i = 1; i <= 21; i++) {
    const d = new Date(+today + i * 864e5); if (![2, 3, 4].includes(d.getUTCDay())) continue;
    const on = active(d); let n = 0; for (const t of trips.values()) if (on.has(t.service)) n++;
    if (!best || n > best.n) best = { date: d, on, n };
  }
  if (!best?.n) throw new Error(`no weekday service found in the next 3 weeks (feed covers ${range[0]}-${range[1]})`);
  const day = best.date.toISOString().slice(0, 10);
  console.log(`  service day ${day}: ${best.n} trips`);

  // 3. Stop times for that day's trips only.
  for (const [fi, feed] of cfg.feeds.entries()) {
    const P = `${fi}:`;
    for (const r of rows(feed._stopTimes)) {
      const t = trips.get(P + r.trip_id); if (!t || !best.on.has(t.service)) continue;
      const arr = secs(r.arrival_time), dep = secs(r.departure_time) ?? arr;
      t.times.push([+r.stop_sequence, P + r.stop_id, arr ?? dep, dep, r.shape_dist_traveled === '' || r.shape_dist_traveled == null ? null : +r.shape_dist_traveled]);
    }
    feed._stopTimes = null;
  }

  // 4. Projection: local meters around the metro center.
  const allStops = [...stops.values()];
  const lon0 = allStops.reduce((a, p) => a + p[0], 0) / allStops.length, lat0 = allStops.reduce((a, p) => a + p[1], 0) / allStops.length;
  const kx = Math.cos(lat0 * Math.PI / 180) * 111320, ky = 110540;
  const xy = (lon, lat) => [(lon - lon0) * kx, (lat - lat0) * ky];

  const brt = cfg.brtPattern ? new RegExp(cfg.brtPattern, 'i') : null;
  const modeOf = r => ([0, 5, 12].includes(r.type) ? 'rail' : r.type === 1 ? 'rail' : r.type === 2 ? 'commuter' : r.type === 4 ? 'ferry' : brt && (brt.test(r.long || '') || brt.test(r.short || '')) ? 'brt' : 'bus');
  const MODE_NAMES = { bus: ['Buses', 'bus', 'buses'], brt: ['Rapid bus lines', 'rapid bus', 'rapid buses'], rail: ['Light rail', 'light-rail train', 'light-rail trains'], commuter: ['Commuter rail', 'commuter train', 'commuter trains'], ferry: ['Ferries', 'ferry', 'ferries'] };

  // Shapes in meters with cumulative length. Trips without a shape get a straight line through their stops.
  const shapeOut = new Map(); // key -> index
  const shapeList = [];
  const prepShape = (k, pts) => {
    const m = pts.map(p => xy(p[0], p[1])), cl = [0];
    for (let i = 1; i < m.length; i++) cl.push(cl[i - 1] + Math.hypot(m[i][0] - m[i - 1][0], m[i][1] - m[i - 1][1]));
    const s = { k, pts, m, cl, len: cl.at(-1) || 1, sdt: pts.map(p => p[3]), trips: 0, mode: null };
    s.hasSdt = s.sdt.every(v => v != null) && s.sdt.at(-1) > 0;
    return s;
  };
  const shapeCache = new Map();
  const getShape = k => {
    if (!shapeCache.has(k)) { const raw = shapes.get(k); if (!raw) return null; raw.sort((a, b) => a[0] - b[0]); shapeCache.set(k, prepShape(k, raw.map(p => [p[1], p[2], p[3]]))); }
    return shapeCache.get(k);
  };
  // Fraction along the shape of a point, searching forward from segment `from`.
  const project = (s, x, y, from) => {
    let best = Infinity, bi = from, bt = 0;
    for (let i = from; i < s.m.length - 1; i++) {
      const [ax, ay] = s.m[i], [bx, by] = s.m[i + 1], dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
      let t = L2 ? ((x - ax) * dx + (y - ay) * dy) / L2 : 0; t = Math.max(0, Math.min(1, t));
      const d = Math.hypot(ax + t * dx - x, ay + t * dy - y);
      if (d < best - 1) { best = d; bi = i; bt = t; }
    }
    return { seg: bi, f: (s.cl[bi] + bt * (s.cl[bi + 1] - s.cl[bi])) / s.len };
  };

  // 5. Trips: [shape, mode, t0, (dt, df)...], fraction in thousandths.
  const tripOut = [], modesUsed = new Set(), stats = { trips: 0, routes: new Set(), byMode: {} };
  const projCache = new Map();
  let first = Infinity, last = 0;
  for (const t of trips.values()) {
    if (!best.on.has(t.service) || t.times.length < 2) continue;
    t.times.sort((a, b) => a[0] - b[0]);
    const r = routes.get(t.route) || { type: 3 }, mode = modeOf(r);
    let s = t.shape && getShape(t.shape);
    if (!s) {
      const k = 'stops:' + t.times.map(x => x[1]).join('|');
      if (!shapeCache.has(k)) shapeCache.set(k, prepShape(k, t.times.map(x => [...(stops.get(x[1]) || [lon0, lat0]), null])));
      s = shapeCache.get(k);
    }
    // Where each stop sits along the shape: the feed's own distances when it has them, else projected.
    const useSdt = s.hasSdt && t.times.every(x => x[4] != null);
    let fr;
    if (useSdt) fr = t.times.map(x => Math.max(0, Math.min(1, x[4] / s.sdt.at(-1))));
    else {
      const pk = s.k + '#' + t.times.map(x => x[1]).join('|');
      if (!projCache.has(pk)) { let from = 0; projCache.set(pk, t.times.map(x => { const st = stops.get(x[1]); if (!st) return null; const p = project(s, ...xy(...st), from); from = p.seg; return p.f; })); }
      fr = projCache.get(pk);
    }
    // Thin to a point every ~2 minutes of travel (plus first and last).
    const pts = [];
    t.times.forEach((x, i) => {
      if (fr[i] == null) return;
      const tt = i === 0 ? x[3] : x[2];
      const isLast = i === t.times.length - 1;
      if (!pts.length || isLast || tt - pts.at(-1)[0] >= MIN_GAP) pts.push([tt, Math.round(fr[i] * 1000)]);
    });
    for (let i = 1; i < pts.length; i++) if (pts[i][1] < pts[i - 1][1]) pts[i][1] = pts[i - 1][1]; // never backwards
    if (pts.length < 2 || pts.at(-1)[0] <= pts[0][0]) continue;
    if (!shapeOut.has(s.k)) { shapeOut.set(s.k, shapeList.length); shapeList.push(s); }
    s.trips++; s.mode = s.mode || mode;
    modesUsed.add(mode);
    const enc2 = [shapeOut.get(s.k), mode, pts[0][0], pts[0][1]];
    for (let i = 1; i < pts.length; i++) enc2.push(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
    tripOut.push(enc2);
    stats.trips++; stats.routes.add(t.route); stats.byMode[mode] = (stats.byMode[mode] || 0) + 1;
    first = Math.min(first, pts[0][0]); last = Math.max(last, pts.at(-1)[0]);
  }
  const MODE_ORDER = ['bus', 'brt', 'rail', 'commuter', 'ferry'].filter(m => modesUsed.has(m));
  for (const tr of tripOut) tr[1] = MODE_ORDER.indexOf(tr[1]);

  // 6. Vehicles in service through the day (a trip counts from its first departure to its last arrival).
  const start = Math.floor(Math.min(first, 4 * 3600) / BIN) * BIN, end = Math.ceil(last / BIN) * BIN;
  const nb = (end - start) / BIN + 1;
  const counts = Object.fromEntries(MODE_ORDER.map(m => [m, new Array(nb).fill(0)]));
  for (const tr of tripOut) {
    let tEnd = tr[2]; for (let i = 4; i < tr.length; i += 2) tEnd += tr[i];
    const m = MODE_ORDER[tr[1]];
    for (let b = Math.ceil((tr[2] - start) / BIN); b <= Math.floor((tEnd - start) / BIN) && b < nb; b++) if (b >= 0) counts[m][b]++;
  }
  const total = counts[MODE_ORDER[0]].map((_, b) => MODE_ORDER.reduce((a, m) => a + counts[m][b], 0));
  const iso = s => new Date(Date.parse(day + 'T00:00:00Z') + s * 1000).toISOString().slice(0, 16);
  const pick = arr => arr.map((v, b) => [iso(start + b * BIN), v]);
  let peakB = 0; total.forEach((v, b) => { if (v > total[peakB]) peakB = b; });
  const peak = { t: start + peakB * BIN, v: total[peakB], byMode: Object.fromEntries(MODE_ORDER.map(m => [m, counts[m][peakB]])) };
  const midB = Math.round((24 * 3600 - start) / BIN);
  const midnight = midB < nb ? total[midB] : 0;

  // 7. View box: where the service is (trip-weighted), so one long commuter line doesn't shrink the map.
  const xs = [], ys = [];
  for (const s of shapeList) for (let i = 0; i < s.m.length; i += Math.max(1, Math.floor(s.m.length / 20))) for (let k = 0; k < Math.min(20, s.trips); k++) { xs.push(s.m[i][0]); ys.push(s.m[i][1]); }
  const q = (a, p) => { const b = a.slice().sort((x, y) => x - y); return b[Math.floor(p * (b.length - 1))]; };
  let vb = [q(xs, 0.02), q(ys, 0.02), q(xs, 0.98), q(ys, 0.98)];
  const padX = (vb[2] - vb[0]) * 0.06, padY = (vb[3] - vb[1]) * 0.06;
  vb = [vb[0] - padX, vb[1] - padY, vb[2] + padX, vb[3] + padY].map(Math.round);

  // 8. Shapes out: simplified (8 m), meters rounded to 10 m, delta-encoded.
  const shapesEnc = shapeList.map(s => {
    const keep = simplify(s.m, 8);
    const flat = []; keep.forEach(i => flat.push(Math.round(s.m[i][0] / 10), Math.round(s.m[i][1] / 10)));
    return { p: enc(flat), m: MODE_ORDER.indexOf(s.mode), n: s.trips };
  });

  // 9. Water (Census TIGER area water), simplified, clipped to near the view.
  const water = [];
  for (const county of cfg.waterCounties || []) {
    try {
      const zip = unzipSync(await download(`https://www2.census.gov/geo/tiger/TIGER2024/AREAWATER/tl_2024_${county}_areawater.zip`));
      const name = Object.keys(zip).find(n => n.endsWith('.shp')), base = name.slice(0, -4);
      const polys = readShp(zip[name]), recs = readDbf(zip[base + '.dbf']);
      polys.forEach((rings, i) => {
        if (!rings || +recs[i].AWATER < 40000) return; // under 4 hectares: too small to see
        for (const ring of rings) {
          const m = ring.map(([lon, lat]) => xy(lon, lat));
          if (m.every(([x, y]) => x < vb[0] - 5000 || x > vb[2] + 5000 || y < vb[1] - 5000 || y > vb[3] + 5000)) continue;
          const keep = simplify(m, 15); if (keep.length < 4) continue;
          const flat = []; keep.forEach(k => flat.push(Math.round(m[k][0] / 10), Math.round(m[k][1] / 10)));
          water.push(enc(flat));
        }
      });
    } catch (e) { console.warn(`  water ${county}: ${e.message} (map draws without it)`); }
  }

  // The map runs full-bleed past the view box (tall videos show more north-south, wide images
  // more east-west), so roads and imagery cover a square around the center.
  const half = Math.max(vb[2] - vb[0], vb[3] - vb[1]) * 1.0, mx = (vb[0] + vb[2]) / 2, my = (vb[1] + vb[3]) / 2;
  const box = [mx - half, my - half, mx + half, my + half];
  const inBox = ([x, y]) => x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3];

  // 10. Major roads (Census TIGER primary and secondary roads): 1 = interstates and freeways, 2 = major roads.
  const roads = [];
  for (const st of [...new Set((cfg.waterCounties || []).map(c => c.slice(0, 2)))]) {
    try {
      const zip = unzipSync(await download(`https://www2.census.gov/geo/tiger/TIGER2024/PRISECROADS/tl_2024_${st}_prisecroads.zip`));
      const name = Object.keys(zip).find(n => n.endsWith('.shp')), base = name.slice(0, -4);
      const lines = readShp(zip[name]), recs = readDbf(zip[base + '.dbf']);
      lines.forEach((parts, i) => {
        const cls = recs[i].MTFCC === 'S1100' ? 1 : recs[i].MTFCC === 'S1200' ? 2 : 0;
        if (!parts || !cls) return;
        for (const part of parts) {
          const m = part.map(([lon, lat]) => xy(lon, lat));
          if (!m.some(inBox)) continue;
          const keep = simplify(m, 20); if (keep.length < 2) continue;
          const flat = []; keep.forEach(k => flat.push(Math.round(m[k][0] / 10), Math.round(m[k][1] / 10)));
          roads.push([cls, enc(flat)]);
        }
      });
    } catch (e) { console.warn(`  roads ${st}: ${e.message} (streets map draws without them)`); }
  }

  // 10b. Road traffic: FHWA's Highway Performance Monitoring System (HPMS), which every state DOT
  // submits each year. AADT = annual average daily traffic, the count of vehicles on a road
  // segment on an average day. Measured counts, not an animation: drawn as a static layer.
  // The newest HPMS_FULL_<ST>_<year> service on geo.dot.gov is found automatically.
  let traffic = null;
  if (cfg.state && !process.env.TRANSIT_NO_TRAFFIC) {
    try {
      const HOST = 'https://geo.dot.gov/server/rest/services/Hosted';
      const json = async u => JSON.parse(strFromU8(await download(u)));
      const list = await json(`${HOST}?f=json`);
      const svc = (list.services || []).map(x => /HPMS_FULL_([A-Z]{2})_(\d{4})$/i.exec(x.name.split('/').pop())).filter(m => m && m[1].toUpperCase() === cfg.state).sort((a, b) => b[2] - a[2])[0];
      if (!svc) throw new Error(`no HPMS service for ${cfg.state}`);
      const base = `${HOST}/${svc[0]}/FeatureServer`;
      const layers = (await json(`${base}/layers?f=json`)).layers || [];
      const lyr = layers.find(l => /polyline/i.test(l.geometryType) && (l.fields || []).some(f => /^aadt$/i.test(f.name)));
      if (!lyr) throw new Error(`${svc[0]}: no polyline layer with an AADT field (layers: ${layers.map(l => l.name).join(', ')})`);
      const fAadt = lyr.fields.find(f => /^aadt$/i.test(f.name)).name;
      const fSys = lyr.fields.find(f => /^f_system$/i.test(f.name))?.name;
      const fRoute = lyr.fields.find(f => /^route_number$/i.test(f.name))?.name;
      const [w, s0] = [box[0] / kx + lon0, box[1] / ky + lat0], [e, n0] = [box[2] / kx + lon0, box[3] / ky + lat0];
      // Arterials and up (functional class 1-4): the roads with measured counts that read at metro scale.
      const where = encodeURIComponent(`${fAadt} > 0${fSys ? ` AND ${fSys} <= 4` : ''}`);
      const segs = []; let off = 0, year = +svc[2];
      for (let page = 0; page < 200; page++) {
        const q = await json(`${base}/${lyr.id}/query?f=json&where=${where}&geometry=${w},${s0},${e},${n0}&geometryType=esriGeometryEnvelope&inSR=4326&spatialRel=esriSpatialRelIntersects&outFields=${[fAadt, fSys, fRoute].filter(Boolean).join(',')}&returnGeometry=true&outSR=4326&maxAllowableOffset=0.0002&geometryPrecision=5&resultOffset=${off}&resultRecordCount=2000&orderByFields=${lyr.objectIdField || 'objectid'}`);
        if (q.error) throw new Error(`${svc[0]} query: ${q.error.message}`);
        for (const ft of q.features || []) {
          const v = +ft.attributes[fAadt]; if (!(v > 0)) continue;
          for (const path of ft.geometry?.paths || []) {
            const m = path.map(([lon, lat]) => xy(lon, lat)); if (m.length < 2 || !m.some(inBox)) continue;
            const keep = simplify(m, 20);
            const flat = []; keep.forEach(k => flat.push(Math.round(m[k][0] / 10), Math.round(m[k][1] / 10)));
            segs.push([Math.round(v / 100), enc(flat)]);
          }
        }
        if (!q.exceededTransferLimit && (q.features || []).length < 2000) break;
        off += (q.features || []).length;
      }
      if (segs.length) {
        const top = segs.reduce((a, x) => Math.max(a, x[0]), 0) * 100;
        traffic = { segs, year, max: top, source: 'FHWA Highway Performance Monitoring System', service: svc[0] };
      }
      console.log(`  traffic: ${svc[0]} (layer ${lyr.name}, fields ${fAadt}/${fSys || '-'}), ${segs.length} segments, busiest ${(traffic?.max || 0).toLocaleString('en-US')} vehicles/day`);
    } catch (e) { console.warn(`  traffic: ${e.message} (traffic layer hidden)`); }
  }

  // 11. Satellite imagery: USGS National Map orthoimagery (public domain), Web Mercator tiles at
  // zoom 12 (about 25 m per pixel here). Served from our own site so videos can export it.
  // Tiles already on disk are kept: imagery changes rarely, and unchanged files don't grow the repo.
  let sat = null;
  if (!process.env.TRANSIT_NO_SAT) {
    const Z = 12, n = 2 ** Z;
    const toLL = (x, y) => [x / kx + lon0, y / ky + lat0];
    const tx = lon => Math.floor((lon + 180) / 360 * n);
    const ty = lat => { const r = lat * Math.PI / 180; return Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n); };
    const [w, s0] = toLL(box[0], box[1]), [e, n0] = toLL(box[2], box[3]);
    const x0 = tx(w), x1 = tx(e), y0 = ty(n0), y1 = ty(s0);
    const dir = `data/transit/${key}-sat`;
    const jobs = []; for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) jobs.push([x, y]);
    let got = 0, kept = 0, failedT = 0;
    const one = async ([x, y]) => {
      const f = path.join(ROOT, 'public', dir, `${Z}-${x}-${y}.jpg`);
      try { await fs.access(f); kept++; return; } catch {}
      try {
        const buf = await download(`https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/${Z}/${y}/${x}`);
        if (buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error('not a JPEG');
        await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, buf); got++;
      } catch { failedT++; }
    };
    for (let i = 0; i < jobs.length; i += 6) await Promise.all(jobs.slice(i, i + 6).map(one));
    if (failedT > jobs.length * 0.1) console.warn(`  satellite: ${failedT} of ${jobs.length} tiles failed (satellite option hidden)`);
    else sat = { z: Z, x0, x1, y0, y1, dir, credit: 'USGS The National Map' };
    console.log(`  satellite: ${jobs.length} tiles (${got} new, ${kept} kept, ${failedT} failed)`);
  }

  const labels = (cfg.labels || []).map(([n, lon, lat, rank]) => { const [x, y] = xy(lon, lat); return [n, Math.round(x / 10), Math.round(y / 10), rank]; });
  const geoFile = `data/transit/${key}.json`;
  await fs.mkdir(path.join(OUT, 'transit'), { recursive: true });
  await fs.writeFile(path.join(ROOT, 'public', geoFile), JSON.stringify({
    v: 1, city: cfg.name, day, start, end, bin: BIN, unit: 10, view: vb.map(v => Math.round(v / 10)), center: [lon0, lat0],
    modes: MODE_ORDER.map(m => ({ id: m, name: MODE_NAMES[m][0], one: MODE_NAMES[m][1], many: MODE_NAMES[m][2] })),
    shapes: shapesEnc, trips: tripOut, water, roads, traffic, sat, labels,
  }));

  // 12. The dataset: vehicles in service through the day, one series per mode.
  const pubs = cfg.feeds.map(f => f.publisher);
  const hasRail = MODE_ORDER.some(m => ['rail', 'commuter'].includes(m)), hasBus = MODE_ORDER.some(m => ['bus', 'brt'].includes(m));
  const tripWord = hasRail && hasBus ? 'bus and train' : hasRail ? 'train' : 'bus';
  const ds = {
    id: `transit-${key}`, title: cfg.title, shortTitle: `${cfg.name} transit`, category: 'Transportation', frequency: 'quarterly', kind: 'timeseries',
    unit: { label: 'Vehicles in service', format: 'number', decimals: 0 },
    description: `Every scheduled ${tripWord} trip in ${cfg.shortName || cfg.name} on one weekday (${day}), from the transit agencies' published schedules: ${stats.trips.toLocaleString('en-US')} trips on ${stats.routes.size} routes.`,
    source: { publisher: pubs.join(', '), short: cfg.feeds.map(f => f.short || f.publisher).join(', '), dataset: `GTFS schedule feed${pubs.length > 1 ? 's' : ''}, weekday service on ${new Date(day + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })}`, url: cfg.feeds[0].landing || cfg.feeds[0].url, portal: 'its GTFS schedule feed' },
    tier: 'local', geoPlace: { city: cfg.name, state: cfg.state }, hashtags: cfg.hashtags || [],
    howToRead: ['Each dot is one bus or train on its scheduled trip. Brighter routes run more often.', 'The count is vehicles on a trip at that moment, from the published weekday schedule.'],
    caveats: ['Scheduled service, not live GPS: real buses run early or late, and some trips are canceled.', 'Counts trips underway, so a vehicle waiting between trips is not counted.'],
    retrieved: new Date().toISOString(), lastObservation: day, defaultChart: 'transit', defaultSeries: ['all'],
    transit: { file: geoFile, day, noun: tripWord, peak, midnight, trips: stats.trips, routes: stats.routes.size, byMode: stats.byMode, first, last, modes: MODE_ORDER.map(m => ({ id: m, name: MODE_NAMES[m][0], one: MODE_NAMES[m][1], many: MODE_NAMES[m][2] })), city: cfg.name, agencies: [...new Set(agencies)] },
    series: [{ id: 'all', name: 'All vehicles', points: pick(total) }, ...MODE_ORDER.map(m => ({ id: m, name: MODE_NAMES[m][0], points: pick(counts[m]) }))],
  };
  await fs.writeFile(path.join(OUT, ds.id + '.json'), JSON.stringify(ds));
  const kb = async f => Math.round((await fs.stat(path.join(ROOT, 'public', f))).size / 1024);
  console.log(`ok   ${ds.id}: ${stats.trips} trips, ${stats.routes.size} routes, ${shapeList.length} shapes, ${water.length} water rings, ${roads.length} road lines; peak ${peak.v} at ${clock(peak.t)}; map ${await kb(geoFile)} KB (${Math.round((Date.now() - t0) / 1000)}s)`);
}

const only = process.argv.slice(2);
let failed = 0;
for (const [key, cfg] of Object.entries(CITIES)) {
  if (only.length && !only.includes(key)) continue;
  console.log(`${key}:`);
  try { await buildCity(key, cfg); } catch (e) { failed++; console.error(`FAIL ${key}: ${e.message} (keeping previous files)`); if (process.env.DEBUG) console.error(e.stack); }
}
process.exitCode = failed ? 1 : 0;
