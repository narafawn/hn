// Compare Gemini Decision 1 and Gemini 3.5 Flash Lite at predicting HN points.
//
// Dataset: every story submitted during one past 24h window (default: 4 to 3 days ago, so points
// have settled), from the HN Algolia API, which has the final points.
// Input to the models: title, URL/domain, text and submission time only ("blind": no points,
// no comments, no author karma). Same text for both models.
//
//   node eval/predict-eval.mjs [--days-ago 3] [--limit N]
// Results are cached in out/eval/ so a rerun only calls the models for missing stories.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { config } from '../src/config.js';
import { decide } from '../src/gemini.js';
import { pool } from '../src/hn.js';
import { DECISION_QUESTIONS, describe, expectation, predictFallback } from '../src/predict.js';

const args = Object.fromEntries(process.argv.slice(2).join(' ').split('--').filter(Boolean).map((a) => a.trim().split(/\s+/)));
const daysAgo = Number(args['days-ago'] || 3);
const limit = Number(args.limit || 0);
const DIR = 'out/eval';
mkdirSync(DIR, { recursive: true });

// ------------------------------------------------------------------ dataset
async function dataset() {
  const file = `${DIR}/dataset-${daysAgo}.json`;
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'));
  const end = Math.floor(Date.now() / 1000 / 3600) * 3600 - daysAgo * 86400;
  const start = end - 86400;
  const hits = [];
  for (let a = start; a < end; a += 4 * 3600) { // small windows: Algolia returns at most 1000 hits
    const url = `https://hn.algolia.com/api/v1/search_by_date?tags=story&hitsPerPage=1000&numericFilters=created_at_i>${a},created_at_i<=${a + 4 * 3600}`;
    const r = await (await fetch(url)).json();
    if (r.nbHits > r.hits.length) throw new Error(`window too large: ${r.nbHits} hits`);
    hits.push(...r.hits);
  }
  const stories = hits.filter((h) => h.title).map((h) => ({
    id: Number(h.objectID), title: h.title, url: h.url || null, text: h.story_text || '', time: h.created_at_i, by: h.author,
    points: h.points || 0, comments: h.num_comments || 0,
  }));
  writeFileSync(file, JSON.stringify({ start, end, stories }));
  return { start, end, stories };
}

// ------------------------------------------------------------- predictions
function cache(name) {
  const file = `${DIR}/${name}-${daysAgo}.json`;
  const data = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  return { data, save: () => writeFileSync(file, JSON.stringify(data)) };
}

async function runDecision(stories) {
  const c = cache('decision');
  const todo = stories.filter((s) => !c.data[s.id]);
  let n = 0;
  await pool(todo, 4, async (s) => {
    try {
      const res = await decide(describe(s, null, { blind: true }), DECISION_QUESTIONS);
      c.data[s.id] = { expected: expectation(res.answers.points.probabilities), front: res.answers.front.noul };
    } catch (e) {
      c.data[s.id] = { error: e.message.slice(0, 200) };
    }
    if (++n % 50 === 0) { c.save(); console.log(`decision ${n}/${todo.length}`); }
  });
  c.save();
  return c.data;
}

async function runFlashLite(stories, batch = 10) {
  const c = cache('flashlite');
  const todo = stories.filter((s) => !c.data[s.id] || c.data[s.id].error);
  for (let i = 0; i < todo.length; i += batch) {
    const part = todo.slice(i, i + batch);
    try {
      const out = await predictFallback(part.map((story) => ({ story, author: null })), { blind: true });
      part.forEach((s, k) => { c.data[s.id] = out[k]?.error ? { error: 'missing' } : { expected: out[k].predicted, front: out[k].front }; });
    } catch (e) {
      part.forEach((s) => { c.data[s.id] = { error: e.message.slice(0, 200) }; });
    }
    c.save();
    console.log(`flash-lite ${Math.min(i + batch, todo.length)}/${todo.length}`);
    await new Promise((r) => setTimeout(r, 4200)); // free tier: 15 requests per minute
  }
  return c.data;
}

// ----------------------------------------------------------------- metrics
function ranks(arr) {
  const idx = arr.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
  const r = new Array(arr.length);
  for (let i = 0; i < idx.length;) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
    for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2 + 1;
    i = j + 1;
  }
  return r;
}
function pearson(a, b) {
  const n = a.length, ma = a.reduce((x, y) => x + y) / n, mb = b.reduce((x, y) => x + y) / n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) { num += (a[i] - ma) * (b[i] - mb); da += (a[i] - ma) ** 2; db += (b[i] - mb) ** 2; }
  return num / Math.sqrt(da * db);
}
const spearman = (p, y) => pearson(ranks(p), ranks(y));
function auc(p, label) { // Mann-Whitney
  const r = ranks(p);
  const pos = label.filter(Boolean).length, neg = label.length - pos;
  if (!pos || !neg) return NaN;
  const sumPos = r.reduce((a, v, i) => a + (label[i] ? v : 0), 0);
  return (sumPos - (pos * (pos + 1)) / 2) / (pos * neg);
}
const lg = (v) => Math.log10(1 + Math.max(0, v));

function metrics(rows) {
  const p = rows.map((r) => r.pred), y = rows.map((r) => r.points);
  const order = rows.map((r, i) => i).sort((a, b) => p[b] - p[a] || a - b);
  const topK = (k) => order.slice(0, k).map((i) => rows[i]);
  const hitsTotal = rows.filter((r) => r.points >= 100).length;
  const top5 = topK(5), top20 = topK(20), top10pct = topK(Math.round(rows.length * 0.1));
  return {
    n: rows.length,
    spearman: spearman(p, y),
    auc100: auc(p, y.map((v) => v >= 100)),
    auc10: auc(p, y.map((v) => v >= 10)),
    maeLog: rows.reduce((a, r) => a + Math.abs(lg(r.pred) - lg(r.points)), 0) / rows.length,
    meanPred: p.reduce((a, v) => a + v, 0) / rows.length,
    top5Mean: top5.reduce((a, r) => a + r.points, 0) / top5.length,
    top5Median: [...top5.map((r) => r.points)].sort((a, b) => a - b)[2],
    top5Hits: top5.filter((r) => r.points >= 100).length,
    top20Hits: top20.filter((r) => r.points >= 100).length,
    recall10pct: hitsTotal ? top10pct.filter((r) => r.points >= 100).length / hitsTotal : NaN,
    top5: top5.map((r) => ({ title: r.title, pred: Math.round(r.pred), points: r.points })),
  };
}

/** Paired bootstrap of (Decision - FlashLite) for a metric. */
function bootstrap(pairs, fn, B = 1000) {
  const diffs = [];
  let seed = 42;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  for (let b = 0; b < B; b++) {
    const s = Array.from({ length: pairs.length }, () => pairs[Math.floor(rnd() * pairs.length)]);
    const d = fn(s.map((r) => ({ pred: r.d, points: r.points }))) - fn(s.map((r) => ({ pred: r.f, points: r.points })));
    if (!Number.isNaN(d)) diffs.push(d);
  }
  diffs.sort((a, b) => a - b);
  return [diffs[Math.floor(diffs.length * 0.025)], diffs[Math.floor(diffs.length * 0.975)]];
}

// -------------------------------------------------------------------- main
const { start, end, stories: all } = await dataset();
const stories = limit ? all.slice(0, limit) : all;
console.log(`dataset: ${stories.length} stories ${new Date(start * 1000).toISOString()} .. ${new Date(end * 1000).toISOString()}`);

const flash = await runFlashLite(stories);
const dec = await runDecision(stories);

const pairs = stories.filter((s) => dec[s.id]?.expected !== undefined && flash[s.id]?.expected !== undefined)
  .map((s) => ({ id: s.id, title: s.title, points: s.points, d: dec[s.id].expected, f: flash[s.id].expected }));
const errD = stories.filter((s) => dec[s.id]?.error).length;
const errF = stories.filter((s) => flash[s.id]?.error).length;
const mD = metrics(pairs.map((r) => ({ ...r, pred: r.d })));
const mF = metrics(pairs.map((r) => ({ ...r, pred: r.f })));
const ci = {
  spearman: bootstrap(pairs, (rows) => spearman(rows.map((r) => r.pred), rows.map((r) => r.points))),
  auc100: bootstrap(pairs, (rows) => auc(rows.map((r) => r.pred), rows.map((r) => r.points >= 100))),
  maeLog: bootstrap(pairs, (rows) => rows.reduce((a, r) => a + Math.abs(lg(r.pred) - lg(r.points)), 0) / rows.length),
};
const result = { start, end, n: pairs.length, errors: { decision: errD, flashlite: errF }, decision: mD, flashlite: mF, ci,
  hits100: pairs.filter((r) => r.points >= 100).length };
writeFileSync(`${DIR}/result-${daysAgo}.json`, JSON.stringify(result, null, 2));
writeFileSync(`${DIR}/pairs-${daysAgo}.json`, JSON.stringify(pairs));
console.log(JSON.stringify(result, null, 2));
