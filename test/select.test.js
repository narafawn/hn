import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.MIN_SCORE = '300';
const { config } = await import('../src/config.js');
const { scoreOf } = await import('../src/score.js');

test('real points decide for older stories', () => {
  assert.equal(scoreOf({ points: 320, comments: 10, ageH: 8 }), 320);
  assert.ok(scoreOf({ points: 120, comments: 90, ageH: 8 }) < config.minScore);
});

test('early momentum makes a young story important', () => {
  assert.ok(scoreOf({ points: 60, comments: 45, ageH: 1.5 }) >= config.minScore);
  assert.ok(scoreOf({ points: 160, comments: 5, ageH: 2 }) >= config.minScore);
  assert.ok(scoreOf({ points: 60, comments: 20, ageH: 1.5 }) < config.minScore);
});

test('predictions alone rarely pass', () => {
  // predicted is already calibrated (x0.25): a typical strong prediction is ~150
  assert.ok(scoreOf({ points: 2, comments: 0, ageH: 0.2, predicted: 150 }) < config.minScore);
});
