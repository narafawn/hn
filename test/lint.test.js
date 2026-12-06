import test from 'node:test';
import assert from 'node:assert/strict';
import { autofix, lint, renderCheck } from '../src/lint.js';

const pad = '\n\n' + 'あ'.repeat(2600) + '\n';

test('trims whitespace inside bold markers', () => {
  assert.equal(autofix('これは** 重要 **です').trim(), 'これは**重要**です');
});

test('moves brackets outside bold so it renders with Japanese text', () => {
  assert.equal(autofix('**「重要」**です').trim(), '「**重要**」です');
  assert.equal(autofix('これは**重要。**です').trim(), 'これは**重要**。です');
});

test('falls back to <strong> when markers cannot render', () => {
  assert.equal(autofix('**`code`**です').trim(), '<strong>`code`</strong>です');
});

test('leaves valid bold and code untouched', () => {
  const md = '## 見出し\n\n**OK**です。`**not bold**`\n\n```js\nconst a = "** x **";\n```\n';
  assert.equal(autofix(md), md);
});

test('demotes H1 and fixes heading spacing', () => {
  assert.equal(autofix('# A\n\n##B\n').trim(), '## A\n\n### B');
});

test('lint finds table and fence problems', () => {
  const p = lint('## a\n\n| a | b |\n|---|---|\n| 1 |\n\n```js\nx' + pad);
  assert.ok(p.some((x) => x.includes('列数')));
  assert.ok(p.some((x) => x.includes('閉じていない')));
});

test('autofixed text passes lint and the real Qiita renderer', () => {
  const md = autofix('# タイトル\n## 概要\n**「重要」**です。** 空白 **もNG。**`code`**も。\n:::note info\nメモ\n:::\n| a | b |\n|---|---|\n| 1 | 2 |' + pad);
  assert.deepEqual(lint(md), []);
  const r = renderCheck(md);
  if (r) assert.deepEqual(r.problems, []);
});

test('render check detects broken bold', () => {
  const r = renderCheck('**「重要」**です。**OK**' + pad);
  if (r) assert.ok(r.problems.length > 0);
});
