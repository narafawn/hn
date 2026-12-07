import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hnMentions, lint, replaceHnMentions } from '../src/lint.js';

test('finds Hacker News / HN outside URLs only', () => {
  const md = [
    'Hacker News で話題になった記事です。',
    'HN のコメントでは賛否が分かれました。',
    '- [海外コミュニティでの議論](https://news.ycombinator.com/item?id=1)',
    '![図](https://hn-qiita.6j.workers.dev/i/hn/1/a.png)',
    'HNSW や JOHN, hn-item はそのまま',
    'ハッカーニュースでも',
  ].join('\n');
  assert.deepEqual(hnMentions(md).map((m) => m.line), [1, 2, 6]);
});

test('lint reports the mention', () => {
  assert.ok(lint('## はじめに\n\nHacker News で見た。\n', 'qiita').some((p) => p.startsWith('L3:')));
});

test('replacement keeps URLs and drops Show HN prefixes', () => {
  const out = replaceHnMentions('Show HN: Foo が Hacker News で人気 [議論](https://news.ycombinator.com/item?id=1) HN');
  assert.equal(out, 'Foo が 海外の開発者コミュニティ で人気 [議論](https://news.ycombinator.com/item?id=1) 海外コミュニティ');
  assert.equal(hnMentions(out).length, 0);
});
