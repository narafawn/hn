import test from 'node:test';
import assert from 'node:assert/strict';
import { autofix, lint, renderCheck } from '../src/lint.js';

const pad = '\n\n' + 'あ'.repeat(2600) + '\n';

test('zenn: converts Qiita note blocks to Zenn message blocks', () => {
  const md = autofix('## a\n\n:::note info\nx\n:::\n\n:::note warn\ny\n:::\n', 'zenn');
  assert.match(md, /^:::message\nx\n:::$/m);
  assert.match(md, /^:::message alert\ny\n:::$/m);
});

test('qiita: converts Zenn message blocks to Qiita note blocks', () => {
  const md = autofix('## a\n\n:::message\nx\n:::\n\n:::message alert\ny\n:::\n', 'qiita');
  assert.match(md, /^:::note info$/m);
  assert.match(md, /^:::note alert$/m);
});

test('zenn: unrenderable bold is unwrapped instead of using HTML', () => {
  assert.equal(autofix('**`code`**です', 'zenn').trim(), '`code`です');
  assert.equal(autofix('**「重要」**です', 'zenn').trim(), '「**重要**」です');
});

test('zenn: lint rejects HTML and Qiita-only blocks', () => {
  const p = lint('## a\n\n<strong>x</strong>\n\n:::note info\nx\n:::' + pad, 'zenn');
  assert.ok(p.some((x) => x.includes('HTML')));
  assert.ok(p.some((x) => x.includes(':::message')));
});

test('zenn: autofixed text passes lint and the real Zenn renderer', () => {
  const md = autofix('# タイトル\n## 概要\n**「重要」**です。** 空白 **もNG。**`code`**も。\n:::note info\nメモ\n:::\n:::details 詳細\n中身\n:::\n| a | b |\n|---|---|\n| 1 | 2 |\n```js:main.js\nconst a = 1;\n```' + pad, 'zenn');
  assert.deepEqual(lint(md, 'zenn'), []);
  const r = renderCheck(md, 'zenn');
  assert.ok(r, 'zenn renderer available');
  assert.deepEqual(r.problems, []);
});

test('zenn: render check detects broken bold', () => {
  const r = renderCheck('**「重要」**です。**OK**' + pad, 'zenn');
  assert.ok(r.problems.length > 0);
});
