import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.FREE_GEMINI_API_KEY = 'k1, k2,k3';
const { config } = await import('../src/config.js');
const { send } = await import('../src/gemini.js');

function mockFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    const key = opts.headers['x-goog-api-key'];
    calls.push(key);
    return handler(key, calls.length);
  };
  return calls;
}

test('parses comma separated keys', () => {
  assert.deepEqual(config.geminiKeys, ['k1', 'k2', 'k3']);
  assert.equal(config.geminiKey, 'k1');
});

test('rotates to the next key on 429 and sticks with it', async () => {
  const calls = mockFetch((key) => (key === 'k1' ? new Response('quota', { status: 429 }) : Response.json({ ok: key })));
  const { res, key } = await send('/x');
  assert.equal(key, 'k2');
  assert.deepEqual(await res.json(), { ok: 'k2' });
  await send('/x'); // next call starts from the key that worked
  assert.deepEqual(calls, ['k1', 'k2', 'k2']);
});

test('skips an invalid key, returns other errors as they are', async () => {
  mockFetch((key) => (key === 'k2' ? new Response('API_KEY_INVALID', { status: 400 }) : Response.json({ ok: key })));
  assert.equal((await send('/x')).key, 'k3');
  mockFetch(() => new Response('bad request', { status: 400 }));
  const { res } = await send('/x');
  assert.equal(res.status, 400);
});

test('pinned keys are not rotated', async () => {
  const calls = mockFetch((key, n) => (n === 1 ? new Response('busy', { status: 429, headers: { 'retry-after': '0.01' } }) : Response.json({ ok: key })));
  const { key } = await send('/x', { keys: ['k1'] });
  assert.equal(key, 'k1');
  assert.deepEqual(calls, ['k1', 'k1']);
});
