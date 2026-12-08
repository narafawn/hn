// Train a small linear model on one year of HN stories: log(1+points) from title words, site and time.
//   node eval/text-model.mjs [stories.json] [--before <unix>] [--out data/text-model.json]
// The stories file comes from eval/fetch-stories.mjs (title, url, points, time).
import { readFileSync, writeFileSync } from 'node:fs';
import { features } from '../src/textmodel.js';

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const file = argv.find((a) => !a.startsWith('--') && !argv[argv.indexOf(a) - 1]?.startsWith('--')) || 'out/eval/stories-365d.json';
const before = Number(opt('before', Infinity));
const out = opt('out', 'data/text-model.json');
const MIN_WORD = Number(opt('min-word', 30)), MIN_SITE = Number(opt('min-site', 5));
const EPOCHS = Number(opt('epochs', 4)), L2 = Number(opt('l2', 1e-6));

const all = JSON.parse(readFileSync(file, 'utf8')).stories.filter((s) => s.title && s.time < before);
const y = (s) => Math.log1p(Math.max(0, s.points));

// vocabulary: words and sites seen often enough to learn from
const count = new Map();
for (const s of all) for (const f of new Set(features(s, null))) count.set(f, (count.get(f) || 0) + 1);
const vocab = {};
for (const [f, c] of count) if (c >= (f.startsWith('s:') ? MIN_SITE : f.startsWith('w:') || f.startsWith('b:') ? MIN_WORD : 1)) vocab[f] = 0;
const keys = Object.keys(vocab);
console.log(`${all.length} stories, ${keys.length} features`);

// shuffle, then AdaGrad SGD on squared error
const idx = all.map((_, i) => i);
for (let i = idx.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
const w = new Map(keys.map((k) => [k, 0])), g2 = new Map(keys.map((k) => [k, 1e-8]));
let bias = all.reduce((a, s) => a + y(s), 0) / all.length, gb = 1e-8;
const LR = 0.05;
const feats = all.map((s) => features(s, vocab));
for (let e = 0; e < EPOCHS; e++) {
  let loss = 0;
  for (const i of idx) {
    const fs = feats[i];
    let p = bias; for (const f of fs) p += w.get(f);
    const err = p - y(all[i]); loss += err * err;
    gb += err * err; bias -= LR * err / Math.sqrt(gb);
    for (const f of fs) { const gr = err / Math.sqrt(fs.length) + L2 * w.get(f); const a = g2.get(f) + gr * gr; g2.set(f, a); w.set(f, w.get(f) - LR * gr / Math.sqrt(a)); }
  }
  console.log(`epoch ${e + 1}: rmse ${Math.sqrt(loss / all.length).toFixed(4)}`);
}
const weights = {};
for (const [k, v] of w) if (Math.abs(v) >= 0.01) weights[k] = Math.round(v * 1000) / 1000;
writeFileSync(out, JSON.stringify({ built: new Date().toISOString(), stories: all.length, bias: Math.round(bias * 1000) / 1000, weights }));
console.log(`${Object.keys(weights).length} weights -> ${out}`);
