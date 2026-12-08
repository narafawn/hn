// A small linear model learned from one year of HN stories (eval/text-model.mjs):
// expected log(1+points) from the title's words, the site and the time of submission.
// Used next to the Gemini prediction in src/prior.js.
import { existsSync, readFileSync } from 'node:fs';
import { siteKeys } from './prior.js';

const STOP = new Set('a an the of to in on for and or is are was be with by at from as it its this that how why what your you we i my our new vs via'.split(' '));

export function words(title) {
  return title.toLowerCase().replace(/[’']/g, '').split(/[^a-z0-9+#.]+/).map((t) => t.replace(/^\.+|\.+$/g, '')).filter((t) => t && !STOP.has(t));
}

/** Feature names of a story; with a vocabulary, only the ones the model knows. */
export function features(s, vocab) {
  const t = s.title || '';
  const ws = words(t);
  const f = ws.map((x) => `w:${x}`);
  for (let i = 1; i < ws.length; i++) f.push(`b:${ws[i - 1]}_${ws[i]}`);
  for (const k of siteKeys(s.url)) f.push(`s:${k}`);
  const d = new Date((s.time || 0) * 1000);
  f.push(`h:${d.getUTCHours()}`, `d:${d.getUTCDay()}`);
  if (/^Show HN/i.test(t)) f.push('t:show');
  if (/^Ask HN/i.test(t)) f.push('t:ask');
  if (/^Tell HN/i.test(t)) f.push('t:tell');
  if (!s.url) f.push('t:self');
  if (/\[pdf\]/i.test(t)) f.push('t:pdf');
  if (/\((19|20)\d\d\)/.test(t)) f.push('t:year');
  if (/\?$/.test(t)) f.push('t:question');
  f.push(`l:${Math.min(12, Math.floor(t.length / 8))}`);
  const uniq = [...new Set(f)];
  return vocab ? uniq.filter((x) => x in vocab) : uniq;
}

let model = null;
function load() {
  if (model !== null) return model;
  const file = new URL('../data/text-model.json', import.meta.url);
  model = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : false;
  return model;
}

/** The model's average story (log scale). */
export function textBias() { const m = load(); return m ? m.bias : 0; }

/** Expected log(1+points) of a story, or null when no model is built. */
export function textScore(s, m = load()) {
  if (!m) return null;
  let p = m.bias;
  for (const f of features(s, null)) p += m.weights[f] || 0;
  return p;
}
