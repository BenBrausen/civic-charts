// Dev helper: renders the transit chart through the real app at a few moments and sizes.
// node scripts/test/transit-shots.cjs <outdir> [dataset-id]
const { chromium } = require('playwright');
const http = require('http'), fs = require('fs'), path = require('path');
const ROOT = path.join(__dirname, '..', '..', 'public'), OUT = process.argv[2], ID = process.argv[3] || 'transit-twin-cities';
const TYPES = { '.js': 'text/javascript', '.css': 'text/css', '.html': 'text/html', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' };
const srv = http.createServer((q, r) => { let p = decodeURIComponent(new URL(q.url, 'http://x').pathname); if (p.endsWith('/')) p += 'index.html'; const f = path.join(ROOT, p); fs.readFile(f, (e, d) => { if (e) { r.writeHead(404); r.end(); } else { r.writeHead(200, { 'Content-Type': TYPES[path.extname(f)] || 'application/octet-stream' }); r.end(d); } }); }).listen(8124);
(async () => {
  const b = await chromium.launch(); const pg = await b.newPage();
  const errs = []; pg.on('pageerror', e => errs.push(e.message)); pg.on('console', m => m.type() === 'error' && errs.push(m.text()));
  for (const [size, theme] of [['reels', 'midnight'], ['feed', 'newsroom'], ['feed', 'civic']]) {
    await pg.goto(`http://localhost:8124/?d=${ID}&render=1&size=${size}&format=video&theme=${theme}`);
    await pg.waitForFunction(() => window.CC_RENDER?.ready, null, { timeout: 60000 });
    if (size === 'reels' && theme === 'midnight') console.log(JSON.stringify({ headline: CC_INFO = await pg.evaluate(() => CC_RENDER.info.headline), caption: await pg.evaluate(() => CC_RENDER.info.captions?.bluesky), sub: await pg.evaluate(() => CC_RENDER.info.subtitle) }, null, 1));
    for (const p of [0.3, 0.6, 1]) {
      const t0 = Date.now();
      const url = await pg.evaluate(p => CC_RENDER.frame(p), p);
      fs.writeFileSync(path.join(OUT, `${size}-${theme}-${p}.jpg`), Buffer.from(url.split(',')[1], 'base64'));
      console.log(size, theme, p, (Date.now() - t0) + 'ms');
    }
  }
  console.log('errors:', errs.slice(0, 5));
  await b.close(); srv.close();
})();
