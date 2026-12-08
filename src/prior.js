// Adjust the model's points prediction with what the site and title usually get on HN.
// Measured on live data (1,059 stories, not used to build the prior): rank correlation 0.326 -> 0.375,
// mean absolute error 60 -> 23 points with the calibration factor.
import { existsSync, readFileSync } from 'node:fs';
import { config } from './config.js';
import { textBias, textScore } from './textmodel.js';

const host = (u) => { try { return new URL(u).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; } };

/** Keys a story's URL is looked up by, most specific first: github.com/<owner>, then the host. */
export function siteKeys(url) {
  const h = host(url);
  if (!h) return ['(self)'];
  if (h === 'github.com') {
    try {
      const owner = new URL(url).pathname.split('/')[1]?.toLowerCase();
      if (owner) return [`github.com/${owner}`, h];
    } catch { /* fall through */ }
  }
  return [h];
}

let prior = null;
function load() {
  if (prior !== null) return prior;
  const file = new URL('../data/domain-prior.json', import.meta.url);
  prior = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : false;
  return prior;
}

const K = 20; // smoothing: a site needs ~20 stories before its own average counts fully

/** log-scale lift of the site (0 = average site). */
export function siteLift(url) {
  const p = load();
  if (!p) return 0;
  for (const k of siteKeys(url)) {
    const v = p.sites[k];
    if (v) return (v[1] + K * p.global) / (v[0] + K) - p.global;
  }
  return 0;
}

/** log-scale lift from the title: Show HN rarely gets far, obituaries often do. */
export function titleLift(title) {
  let x = 0;
  if (/^Show HN/i.test(title)) x -= 1;
  if (/^Ask HN/i.test(title)) x -= 0.3;
  if (/\b(dies|died|has died|RIP|passed away)\b/i.test(title)) x += 1;
  return x;
}

export function isBoosted(url) {
  const h = host(url);
  return config.boostDomains.some((d) => h === d || h.endsWith(`.${d}`));
}

/** Final prediction stored in D1 from the model's raw expectation.
 * With data/text-model.json (title words, site, time learned from a year of stories), that model's
 * lift is used; measured on live data: rank correlation 0.373 -> 0.407, top-100 AUC 0.767 -> 0.802.
 * Without it, the older site average + title rules. */
export function adjustPrediction(raw, story) {
  const boost = isBoosted(story.url) ? config.boostFactor : 1;
  const t = config.textModelWeight > 0 ? textModelLift(story) : null;
  if (t !== null) return raw * config.textModelCalibration * Math.exp(Math.max(-2, Math.min(2, config.textModelWeight * t))) * boost;
  const lift = config.domainPriorWeight * (siteLift(story.url) + titleLift(story.title || ''));
  return raw * config.predictionCalibration * Math.exp(Math.max(-2, Math.min(2, lift))) * boost;
}

/** Text model's log-scale lift over an average story, or null without a model. */
export function textModelLift(story) {
  const v = textScore({ title: story.title || '', url: story.url || '', time: story.time ?? story.hn_time });
  return v === null ? null : v - textBias();
}
