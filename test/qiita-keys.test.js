import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.QIITA_API_KEY = 'a, b,c,a';
const { config } = await import('../src/config.js');
const { postItem, prependToItem, qiitaRecentItems } = await import('../src/qiita.js');

const article = { title: 't', body: 'b', tags: ['x'] };
let calls;
let handler;
beforeEach(() => { calls = []; });
globalThis.fetch = async (url, opts = {}) => {
  const call = { path: String(url).replace('https://qiita.com/api/v2', ''), method: opts.method || 'GET', token: opts.headers.Authorization.slice(7) };
  calls.push(call);
  const [status, body] = handler(call);
  return new Response(JSON.stringify(body), { status });
};

test('several tokens are read, duplicates removed', () => assert.deepEqual(config.qiitaTokens, ['a', 'b', 'c']));

test('each article is posted once, to a random account', async () => {
  handler = (c) => [201, { id: '1', user: { id: c.token } }];
  const used = new Set();
  for (let i = 0; i < 200; i++) used.add((await postItem(article)).user.id);
  assert.equal(calls.length, 200);
  assert.deepEqual([...used].sort(), ['a', 'b', 'c']);
});

test('a refused token falls through to another account', async () => {
  handler = (c) => (c.token === 'b' ? [201, { id: '1' }] : [403, {}]);
  assert.equal((await postItem(article)).id, '1');
});

test('any other error is not retried on another account (the post may be online)', async () => {
  handler = () => [500, {}];
  await assert.rejects(postItem(article));
  assert.equal(calls.length, 1);
});

test('the guard sees the items of all accounts', async () => {
  handler = (c) => (c.token === 'c' ? [401, {}] : [200, [{ id: c.token }, { id: 'shared' }]]);
  assert.deepEqual((await qiitaRecentItems()).map((i) => i.id).sort(), ['a', 'b', 'shared']);
});

test('the eyecatch is added by the account that owns the article', async () => {
  handler = (c) => (c.path === '/authenticated_user' ? [200, { id: `user-${c.token}` }]
    : [200, { id: '1', title: 't', body: 'b', tags: [], user: { id: 'user-b' } }]);
  await prependToItem('1', 'img');
  assert.deepEqual(calls.filter((c) => c.method === 'PATCH').map((c) => c.token), ['b']);
});
