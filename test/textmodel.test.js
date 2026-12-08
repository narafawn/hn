import test from 'node:test';
import assert from 'node:assert/strict';
import { features, textScore, words } from '../src/textmodel.js';
import { adjustPrediction } from '../src/prior.js';

test('words drops stop words and punctuation', () => {
  assert.deepEqual(words("Why GPT-5's new API is fast"), ['gpt', '5s', 'api', 'fast']);
});

test('features include site, time and title flags', () => {
  const f = features({ title: 'Show HN: A thing', url: 'https://github.com/foo/bar', time: 0 }, null);
  for (const x of ['s:github.com/foo', 's:github.com', 't:show', 'h:0', 'd:4']) assert.ok(f.includes(x), x);
});

test('model scores and adjusts predictions', () => {
  const m = { bias: 2, weights: { 'w:launch': 0.5 } };
  assert.equal(textScore({ title: 'Big launch', url: '', time: 0 }, m), 2.5);
  const show = adjustPrediction(30, { title: 'Show HN: My todo app', url: 'https://example.com', time: 1796551200 });
  const lab = adjustPrediction(30, { title: 'Introducing a new model', url: 'https://www.anthropic.com/news/x', time: 1796551200 });
  assert.ok(lab > show * 2, `${lab} > ${show}*2`);
});
