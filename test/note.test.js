import test from 'node:test';
import assert from 'node:assert/strict';
import { autofix, lint, renderCheck } from '../src/lint.js';
import { toNoteHtml, visibleLength } from '../src/note-html.js';

const pad = '\n\n' + 'あ'.repeat(2600) + '\n';
const strip = (h) => h.replace(/ name="[^"]+" id="[^"]+"/g, '');

test('note: blocks get UUID name/id and only supported tags remain', () => {
  const { html } = toNoteHtml('## 見出し\n\n本文の**太字**と[リンク](https://a.com)と`code`\n\n#### 小さい見出し\n\n<div>x</div>\n');
  assert.match(html, /^<h2 name="([0-9a-f-]{36})" id="\1">見出し<\/h2>/);
  assert.equal(strip(html), '<h2>見出し</h2><p>本文の<strong>太字</strong>と<a href="https://a.com">リンク</a>と<code>code</code></p><p><strong>小さい見出し</strong></p><p>x</p>');
});

test('note: tables become lists, boxes become quotes, code blocks use codeBlock', () => {
  const { html } = toNoteHtml(':::note info\nメモ\n:::\n\n| 項目 | 値 | 備考 |\n|---|---|---|\n| A | 1 | x |\n\n```js:main.js\nconst a = 1 < 2;\n```\n');
  assert.equal(strip(html), '<blockquote><p>メモ</p></blockquote><ul><li><strong>A</strong>: 値: 1 / 備考: x</li></ul><pre class="codeBlock"><code>const a = 1 &lt; 2;</code></pre>');
});

test('note: stand-alone images become figures', () => {
  const { html, imageUrls } = toNoteHtml('![グラフ](https://x.test/a.png)\n');
  assert.equal(strip(html), '<figure><img src="https://x.test/a.png" alt="" width="620" height="auto"><figcaption>グラフ</figcaption></figure>');
  assert.deepEqual(imageUrls, ['https://x.test/a.png']);
});

test('note: visible length ignores tags', () => {
  assert.equal(visibleLength('<p name="a" id="a">あいう<strong>え</strong></p>'), 4);
});

test('note: autofixed article passes lint and render check; mermaid is rejected', () => {
  const md = autofix('# t\n## 概要\n**「重要」**です。**`code`**も。\n:::note info\nメモ\n:::\n| a | b |\n|---|---|\n| 1 | 2 |' + pad, 'note');
  assert.deepEqual(lint(md, 'note'), []);
  assert.deepEqual(renderCheck(md, 'note').problems, []);
  assert.ok(lint('## a\n\n```mermaid\ngraph LR\n```' + pad, 'note').some((p) => p.includes('mermaid')));
});
