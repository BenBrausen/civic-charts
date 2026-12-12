// Dev helper: renders the transit map with different layer settings (via share-link hashes)
// and drives the Chart step's controls once. node scripts/test/transit-layer-shots.cjs <outdir>
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..', '..', 'public'), OUT = process.argv[2], ID = 'transit-twin-cities';
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg' };
const srv = http.createServer((q, r) => { let p = decodeURIComponent(new URL(q.url, 'http://x').pathname); if (p.endsWith('/')) p += 'index.html'; const f = path.join(ROOT, p); fs.readFile(f, (e, d) => { if (e) { r.writeHead(404); r.end(); } else { r.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' }); r.end(d); } }); }).listen(8125);
const hash = o => '#c=' + Buffer.from(JSON.stringify({ d: ID, o })).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
(async () => {
  const b = await chromium.launch(); const pg = await b.newPage();
  const errs = []; pg.on('pageerror', e => errs.push(e.message)); pg.on('console', m => m.type() === 'error' && !/api\.civiccharts|Failed to load resource/.test(m.text()) && errs.push(m.text()));
  const cases = [
    ['streets-midnight', 'reels', 'midnight', { basemap: 'streets' }],
    ['sat-midnight', 'reels', 'midnight', { basemap: 'satellite' }],
    ['sat-newsroom-feed', 'feed', 'newsroom', { basemap: 'satellite' }],
    ['rail-only', 'reels', 'midnight', { hideModes: ['bus', 'brt'] }],
    ['traffic-midnight', 'reels', 'midnight', { traffic: true }],
    ['traffic-sat-newsroom', 'feed', 'newsroom', { traffic: true, basemap: 'satellite' }],
    ['no-routes-labels', 'feed', 'civic', { transitRoutes: false, transitLabels: false, basemap: 'streets' }],
  ];
  for (const [name, size, theme, o] of cases) {
    await pg.goto(`http://localhost:8125/?d=${ID}&render=1&size=${size}&format=video&theme=${theme}&case=${name}${hash(o)}`);
    await pg.waitForFunction(() => window.CC_RENDER?.ready, null, { timeout: 60000 });
    const info = await pg.evaluate(() => ({ facts: CC_RENDER.info.facts, h: CC_RENDER.info.headline, sub: CC_RENDER.info.subtitle, blocked: CC_RENDER.info.blocked }));
    console.log(name, JSON.stringify(info));
    for (const p of [0.6, 1]) { const url = await pg.evaluate(p => CC_RENDER.frame(p), p); fs.writeFileSync(path.join(OUT, `L-${name}-${p}.jpg`), Buffer.from(url.split(',')[1], 'base64')); }
  }
  // The controls: Advanced > Chart, untick buses, pick Satellite.
  await pg.setViewportSize({ width: 1300, height: 900 });
  await pg.goto(`http://localhost:8125/?d=${ID}`);
  await pg.waitForSelector('[data-mode-go="advanced"], [data-mode="advanced"]', { timeout: 30000 }).catch(() => {});
  await pg.evaluate(() => { localStorage.clear(); });
  const adv = await pg.$('[data-mode-go="advanced"]') || await pg.$('[data-mode="advanced"]'); if (adv) await adv.click();
  await pg.click('[data-step="chart"], [data-nav="chart"]').catch(async () => { const n = await pg.$$('nav button'); for (const x of n) if (/Chart/.test(await x.textContent())) { await x.click(); break; } });
  await pg.waitForSelector('[data-hidemode]', { timeout: 15000 });
  await pg.uncheck('[data-hidemode][value="bus"]'); await pg.uncheck('[data-hidemode][value="brt"]');
  await pg.click('[data-hidemode][value="rail"]'); // last one: should refuse
  console.log('rail still on:', await pg.isChecked('[data-hidemode][value="rail"]'));
  await pg.click('[data-basemap="satellite"]'); await pg.waitForTimeout(1500);
  console.log('subtitle field:', await pg.evaluate(() => document.querySelector('#stage canvas') ? 'canvas ok' : 'no canvas'));
  await pg.screenshot({ path: path.join(OUT, 'L-ui.png') });
  console.log('errors:', errs.slice(0, 6));
  await b.close(); srv.close();
})();
