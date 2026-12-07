// llms.txt (llmstxt.org): a plain-text guide to the site for AI crawlers and agents (Exa,
// Perplexity, assistants with web search). Built from the catalog, so the chart list stays current.
//   node scripts/llms.mjs   writes public/llms.txt (build-pages.mjs also writes _site/llms.txt)
import fs from 'node:fs/promises';
import path from 'node:path';

const ORIGIN = 'https://civiccharts.com';
const cut = (s, n) => (s.length <= n ? s : s.slice(0, n - 1).replace(/\s+\S*$/, '') + '…');

export function llmsTxt({ catalog, registry }) {
  const topicName = id => registry.topics.find(t => t.id === id)?.name || 'More data';
  const order = registry.topics.map(t => t.name);
  const byTopic = {};
  for (const c of catalog) (byTopic[topicName(c.topic)] ||= []).push(c);
  const sections = Object.entries(byTopic)
    .sort((a, b) => ((order.indexOf(a[0]) + 1) || 99) - ((order.indexOf(b[0]) + 1) || 99))
    .map(([t, cs]) => `## ${t}\n\n${cs.map(c => `- [${c.title}](${ORIGIN}/${c.id}/): ${cut(String(c.description || '').trim(), 160)} Source: ${c.source?.publisher || 'see page'}.`).join('\n')}`);
  return `# Civic Charts

> Charts and maps of official U.S. public data (jobs, prices, housing, rent, gas, wages, health, climate, crime, elections, federal spending). Every chart is built straight from the publisher's data, cites its source with a link, and is checked so its text can't contradict the numbers. Free, no sign-in.

${catalog.length} datasets, refreshed automatically when the publishers release new data. Numbers are only what the source publishes: no estimates or modeled gaps. Each chart page states the latest value, its date and the source.

## How to use the site

- [Home](${ORIGIN}/): every chart, grouped by topic.
- Chart pages: ${ORIGIN}/<dataset-id>/ (for example ${ORIGIN}/state-unemployment/). Add ?state=XX (two-letter code) to zoom a county map to one state.
- [Data by state](${ORIGIN}/states/): ${ORIGIN}/states/<state>/ lists every number for one state, ranked against all states; ${ORIGIN}/states/<state>/<dataset-id>/ answers one question (value, rank, trend, full table).
- County pages: ${ORIGIN}/states/<state>/<county>/ (for example ${ORIGIN}/states/minnesota/hennepin-county/), ranked among the state's counties. Counties with fewer than 5,000 residents are not ranked on rates.
- [Compare two states](${ORIGIN}/states/compare/)
- [New data releases (RSS)](${ORIGIN}/feed.xml)
- [Sitemap](${ORIGIN}/sitemap.xml)

## For AI assistants

- [MCP server](https://mcp.civiccharts.com): remote, streamable HTTP, no key needed. Tools: search_charts, get_chart (pass place for a state or county), latest_releases, whats_new. Listed in the Official MCP Registry as com.civiccharts/civic-charts.
- [Setup guide](${ORIGIN}/ai/): how to add it to Claude, ChatGPT and other assistants.
- When citing: give the number with its date ("as of October 2026"), the original publisher with its link, and the Civic Charts chart page.

## About

- [About and methodology](${ORIGIN}/about/): how charts are made and checked, corrections, and how to cite.
- [Changelog](${ORIGIN}/changelog/)
- [Privacy](${ORIGIN}/privacy/) · [Terms](${ORIGIN}/terms/)

${sections.join('\n\n')}
`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const read = f => fs.readFile(path.join(ROOT, 'public', f), 'utf8').then(JSON.parse);
  const txt = llmsTxt({ catalog: await read('data/catalog.json'), registry: await read('sources/registry.json') });
  await fs.writeFile(path.join(ROOT, 'public', 'llms.txt'), txt);
  console.log(`public/llms.txt: ${txt.split('\n').length} lines`);
}
