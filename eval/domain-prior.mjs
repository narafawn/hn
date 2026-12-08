// Build data/domain-prior.json: how many points stories from each site usually get on HN.
// Source: the HN Algolia API, every story of the 30 days ending 2 days ago (final points).
//   node eval/domain-prior.mjs
// Used by src/prior.js to adjust the model's prediction (measured: rank correlation 0.33 -> 0.375).
import { writeFileSync, mkdirSync } from 'node:fs';
import { siteKeys } from '../src/prior.js';

const DAYS = 30;
const end = Math.floor(Date.now() / 1000 / 3600) * 3600 - 2 * 86400;
const start = end - DAYS * 86400;
const wins = [];
for (let a = start; a < end; a += 3 * 3600) wins.push(a);
const stories = [];
let i = 0;
async function worker() {
  while (i < wins.length) {
    const a = wins[i++];
    const url = `https://hn.algolia.com/api/v1/search_by_date?tags=story&hitsPerPage=1000&numericFilters=created_at_i>${a},created_at_i<=${a + 3 * 3600}&attributesToRetrieve=url,points`;
    for (let t = 0; ; t++) {
      try {
        const r = await (await fetch(url)).json();
        for (const h of r.hits) stories.push({ url: h.url || '', points: h.points || 0 });
        break;
      } catch (e) {
        if (t >= 3) throw e;
        await new Promise((r) => setTimeout(r, 2000 * 2 ** t));
      }
    }
  }
}
await Promise.all(Array.from({ length: 6 }, worker));
const lg = (v) => Math.log(1 + Math.max(0, v));
const global = stories.reduce((a, s) => a + lg(s.points), 0) / stories.length;
const m = new Map();
for (const s of stories) for (const k of siteKeys(s.url)) { const v = m.get(k) || [0, 0]; v[0]++; v[1] += lg(s.points); m.set(k, v); }
const sites = Object.fromEntries([...m].filter(([, v]) => v[0] >= 3).sort((a, b) => b[1][0] - a[1][0]).map(([k, v]) => [k, [v[0], Math.round(v[1] * 1000) / 1000]]));
mkdirSync('data', { recursive: true });
writeFileSync('data/domain-prior.json', JSON.stringify({ built: new Date().toISOString(), from: start, to: end, stories: stories.length, global, sites }));
console.log(`${stories.length} stories, ${Object.keys(sites).length} sites -> data/domain-prior.json`);
