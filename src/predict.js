// Points prediction with Gemini Decision 1 (primary) / Gemini 3.5 Flash Lite (fallback).
import { config } from './config.js';
import { decide, generateJson } from './gemini.js';
import { domainOf, pool } from './hn.js';

// Rubric buckets (lowest first) and the representative point value used for the expectation.
export const BUCKETS = [
  ['0-9 points (sinks without notice, the vast majority of new submissions)', 3],
  ['10-49 points (some attention)', 25],
  ['50-149 points (front page for a while)', 90],
  ['150-399 points (top of the front page)', 250],
  ['400-999 points (one of the biggest stories of the day)', 600],
  ['1000+ points (all-time memorable)', 1300],
];

/**
 * Text given to the models. blind=true keeps only what exists at submission time
 * (no points, comments, age or author karma) - used by the evaluation.
 */
export function describe(story, author, { blind = false } = {}) {
  const posted = new Date(story.time * 1000);
  const ageMin = Math.max(0, Math.round((Date.now() / 1000 - story.time) / 60));
  const text = (story.text || '').replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  return [
    'A story was just submitted to Hacker News (news.ycombinator.com/newest).',
    `Title: ${story.title}`,
    story.url ? `URL: ${story.url}` : 'URL: (none, self post)',
    story.url ? `Domain: ${domainOf(story.url)}` : '',
    text ? `Text: ${text.slice(0, 1200)}` : '',
    ...(blind ? [`Submitted at: ${posted.toUTCString()}`] : [
      `Submitter: ${story.by}${author ? ` (karma ${author.karma}, account since ${new Date(author.created * 1000).getUTCFullYear()})` : ''}`,
      `Submitted at: ${posted.toUTCString()} (${ageMin} minutes ago)`,
      `Current points: ${story.score ?? 1}, comments: ${story.descendants ?? 0}`,
    ]),
  ].filter(Boolean).join('\n');
}

export function expectation(probs) {
  let e = 0;
  let total = 0;
  for (const [k, p] of Object.entries(probs)) {
    const v = BUCKETS[Number(k)]?.[1];
    if (v === undefined) continue;
    e += v * p;
    total += p;
  }
  return total ? e / total : 0;
}

export const DECISION_QUESTIONS = {
    points: {
      type: 'score',
      instructions: 'Predict the final number of points (upvotes) this Hacker News story will reach. Be calibrated: most new submissions get fewer than 10 points.',
      criteria: BUCKETS.map((b) => b[0]),
    },
    front: {
      type: 'noul',
      instructions: 'Will this story reach the Hacker News front page (top 30)?',
      criteria: { true_description: 'It reaches the front page', false_description: 'It never reaches the front page' },
    },
};

async function predictOneDecision(story, author) {
  const res = await decide(describe(story, author), DECISION_QUESTIONS);
  const probs = res.answers.points.probabilities;
  return { predicted: expectation(probs), front: res.answers.front.noul, probs, model: config.decisionModel };
}

export async function predictFallback(stories, { blind = false } = {}) {
  const prompt = [
    'You are an expert on Hacker News. For each newly submitted story below, predict the final points it will reach',
    'and the probability it reaches the front page. Be calibrated: most new submissions get fewer than 10 points.',
    '',
    ...stories.map(({ story, author }) => `### id=${story.id}\n${describe(story, author, { blind })}\n`),
  ].join('\n');
  const out = await generateJson(config.fallbackModel, prompt, {
    type: 'ARRAY',
    items: {
      type: 'OBJECT',
      properties: { id: { type: 'INTEGER' }, expected_points: { type: 'NUMBER' }, front_page_probability: { type: 'NUMBER' } },
      required: ['id', 'expected_points', 'front_page_probability'],
    },
  });
  const map = new Map(out.map((o) => [o.id, o]));
  return stories.map(({ story }) => {
    const o = map.get(story.id);
    return o ? { predicted: o.expected_points, front: o.front_page_probability, probs: null, model: config.fallbackModel } : { error: new Error('missing') };
  });
}

/** stories: [{story, author}] -> [{predicted, front, probs, model} | {error}] */
export async function predict(stories) {
  const results = await pool(stories, 5, ({ story, author }) => predictOneDecision(story, author));
  const failed = stories.filter((_, i) => results[i]?.error);
  if (failed.length) {
    console.warn(`Decision model failed for ${failed.length} item(s): ${results.find((r) => r?.error).error.message}`);
    try {
      const fb = await predictFallback(failed);
      let j = 0;
      for (let i = 0; i < results.length; i++) if (results[i]?.error) results[i] = fb[j++];
    } catch (e) {
      console.warn(`Fallback model failed: ${e.message}`);
    }
  }
  return results;
}
