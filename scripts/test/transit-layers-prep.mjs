// Test helper: adds Census roads and placeholder satellite tiles to the local Twin Cities map
// file so the layer options can be checked where the imagery host isn't reachable.
// node scripts/test/transit-layers-prep.mjs   (restore with git checkout + rm -r the -sat dir)
import fs from 'node:fs';
import { unzipSync, strFromU8 } from 'fflate';
import { chromium } from 'playwright';
const f = 'public/data/transit/twin-cities.json', g = JSON.parse(fs.readFileSync(f, 'utf8'));
const [lon0, lat0] = g.center, kx = Math.cos(lat0 * Math.PI / 180) * 111320, ky = 110540;
const vb = g.view.map(v => v * 10), half = Math.max(vb[2] - vb[0], vb[3] - vb[1]), mx = (vb[0] + vb[2]) / 2, my = (vb[1] + vb[3]) / 2;
const box = [mx - half, my - half, mx + half, my + half];
const zip = unzipSync(new Uint8Array(await (await fetch('https://www2.census.gov/geo/tiger/TIGER2024/PRISECROADS/tl_2024_27_prisecroads.zip')).arrayBuffer()));
const shp = zip[Object.keys(zip).find(n => n.endsWith('.shp'))], dbfN = Object.keys(zip).find(n => n.endsWith('.dbf'));
const dv = new DataView(shp.buffer, shp.byteOffset, shp.byteLength), buf = zip[dbfN], dd = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
const hlen = dd.getUint16(8, true), rlen = dd.getUint16(10, true), fields = []; for (let o = 32; buf[o] !== 0x0d; o += 32) fields.push({ name: strFromU8(buf.subarray(o, o + 11)).replace(/\0.*$/, ''), len: buf[o + 16] });
const mt = r => { let o = hlen + r * rlen + 1; for (const fl of fields) { if (fl.name === 'MTFCC') return strFromU8(buf.subarray(o, o + fl.len)).trim(); o += fl.len; } };
const enc = a => { let p = 0; return a.map(v => { const d = v - p; p = v; return d; }).join(','); };
g.roads = []; let o = 100, r = 0;
while (o + 8 <= shp.byteLength) {
  const len = dv.getInt32(o + 4, false) * 2, rec = o + 8; o = rec + len;
  const cls = { S1100: 1, S1200: 2 }[mt(r++)]; if (!cls) continue;
  const nP = dv.getInt32(rec + 36, true), nPts = dv.getInt32(rec + 40, true), p0 = rec + 44 + nP * 4;
  const parts = []; for (let i = 0; i < nP; i++) parts.push(dv.getInt32(rec + 44 + i * 4, true));
  for (let i = 0; i < nP; i++) {
    const m = []; for (let k = parts[i]; k < (i + 1 < nP ? parts[i + 1] : nPts); k += 3) { const lon = dv.getFloat64(p0 + k * 16, true), lat = dv.getFloat64(p0 + k * 16 + 8, true); m.push([Math.round((lon - lon0) * kx / 10), Math.round((lat - lat0) * ky / 10)]); }
    if (m.length > 1 && m.some(([x, y]) => x * 10 >= box[0] && x * 10 <= box[2] && y * 10 >= box[1] && y * 10 <= box[3])) g.roads.push([cls, enc(m.flat())]);
  }
}
const Z = 12, n = 2 ** Z, tx = lon => Math.floor((lon + 180) / 360 * n), ty = lat => { const q = lat * Math.PI / 180; return Math.floor((1 - Math.log(Math.tan(q) + 1 / Math.cos(q)) / Math.PI) / 2 * n); };
const x0 = tx(box[0] / kx + lon0), x1 = tx(box[2] / kx + lon0), y0 = ty(box[3] / ky + lat0), y1 = ty(box[1] / ky + lat0);
g.sat = { z: Z, x0, x1, y0, y1, dir: 'data/transit/twin-cities-sat', credit: 'USGS The National Map' };
fs.mkdirSync('public/data/transit/twin-cities-sat', { recursive: true });
const b = await chromium.launch(), pg = await b.newPage();
for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
  const url = await pg.evaluate(([x, y]) => { const c = document.createElement('canvas'); c.width = c.height = 256; const t = c.getContext('2d'); t.fillStyle = `hsl(${90 + (x * 7 + y * 13) % 40},30%,${28 + (x + y) % 3 * 6}%)`; t.fillRect(0, 0, 256, 256); t.fillStyle = 'rgba(255,255,255,.15)'; for (let i = 0; i < 40; i++) t.fillRect((i * 53) % 256, (i * 97) % 256, 18, 12); return c.toDataURL('image/jpeg', 0.7); }, [x, y]);
  fs.writeFileSync(`public/data/transit/twin-cities-sat/${Z}-${x}-${y}.jpg`, Buffer.from(url.split(',')[1], 'base64'));
}
await b.close();
fs.writeFileSync(f, JSON.stringify(g));
console.log(`roads ${g.roads.length}, tiles ${(x1 - x0 + 1) * (y1 - y0 + 1)}`);
