// Smoke test: renders a few datasets through the app's render hook and reports errors and the
// chart types offered for each. node scripts/test/smoke-render.cjs [id ...]
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..', '..', 'public');
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
const srv = http.createServer((q, r) => { let p = decodeURIComponent(new URL(q.url, 'http://x').pathname); if (p.endsWith('/')) p += 'index.html'; const f = path.join(ROOT, p); fs.readFile(f, (e, d) => { if (e) { r.writeHead(404); r.end(); } else { r.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' }); r.end(d); } }); }).listen(8125);
const ids = process.argv.slice(2).length ? process.argv.slice(2) : ['gas-price', 'state-unemployment', 'county-rent', 'earthquakes', 'transit-twin-cities'];
(async () => {
  const b = await chromium.launch(); let bad = 0;
  for (const id of ids) {
    const pg = await b.newPage(); const errs = [];
    pg.on('pageerror', e => errs.push(e.message)); pg.on('console', m => m.type() === 'error' && !/Failed to load resource/.test(m.text()) && errs.push(m.text()));
    await pg.goto(`http://localhost:8125/?d=${id}&render=1&size=feed&format=video`);
    try { await pg.waitForFunction(() => window.CC_RENDER?.ready, null, { timeout: 60000 }); } catch { errs.push('render hook never became ready'); }
    const r = await pg.evaluate(async () => { CC_RENDER.frame(0.5); CC_RENDER.frame(1); const ds = await PS.loadDataset(CC_RENDER.info.id); return { charts: PS.chartsFor(ds).map(c => c.id).join(','), def: PS.defaultChart(ds), head: CC_RENDER.info.headline, blocked: CC_RENDER.info.blocked }; }).catch(e => ({ err: e.message }));
    console.log(id.padEnd(22), JSON.stringify(r), errs.length ? 'ERRORS: ' + errs.join(' | ') : 'ok');
    if (errs.length || r.err || r.blocked?.length) bad++;
    await pg.close();
  }
  await b.close(); srv.close(); process.exitCode = bad ? 1 : 0;
})();
