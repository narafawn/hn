// Download every HN story of the last N days (default 365, ending 2 days ago so points have settled)
// from the HN Algolia API, for eval/text-model.mjs.
//   node eval/fetch-stories.mjs [days] [out file]
import { mkdirSync } from 'node:fs';
import { writeFileSync } from 'node:fs';
const DAYS = +(process.argv[2] || 365), W = 6 * 3600;
const end = Math.floor(Date.now() / 1000 / 3600) * 3600 - 2 * 86400;
const start = end - DAYS * 86400;
const wins = []; for (let a = start; a < end; a += W) wins.push(a);
const out = []; let i = 0, done = 0;
async function get(a, b) {
  const url = `https://hn.algolia.com/api/v1/search_by_date?tags=story&hitsPerPage=1000&numericFilters=created_at_i>${a},created_at_i<=${b}&attributesToRetrieve=title,url,points,num_comments,created_at_i`;
  for (let t = 0; ; t++) { try { const r = await fetch(url); if (!r.ok) throw new Error(r.status); return await r.json(); } catch (e) { if (t >= 5) throw e; await new Promise((r) => setTimeout(r, 2000 * 2 ** t)); } }
}
async function worker() {
  while (i < wins.length) {
    const a = wins[i++];
    let r = await get(a, a + W);
    const parts = r.nbHits > r.hits.length ? [[a, a + W / 2], [a + W / 2, a + W]] : null;
    const hits = parts ? (await Promise.all(parts.map(([x, y]) => get(x, y)))).flatMap((q) => q.hits) : r.hits;
    for (const h of hits) out.push({ id: +h.objectID, title: h.title, url: h.url || '', points: h.points || 0, comments: h.num_comments || 0, time: h.created_at_i });
    if (++done % 100 === 0) console.log(done, '/', wins.length, out.length);
  }
}
await Promise.all(Array.from({ length: 8 }, worker));
const file = process.argv[3] || 'out/eval/stories-365d.json';
mkdirSync('out/eval', { recursive: true });
writeFileSync(file, JSON.stringify({ start, end, stories: out }));
console.log('done', out.length);
