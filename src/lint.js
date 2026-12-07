// Markdown linter & auto-fixer for Qiita (increments/qiita-markdown) and Zenn (zenn-markdown-html),
// plus a real render check with each platform's own renderer
// (scripts/render.rb for Qiita, scripts/render-zenn.mjs for Zenn).
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { noteRenderCheck } from './note-html.js';

const PUNCT = /[\p{P}\p{S}]/u;
const SPACE = /\s/u;
const isPunct = (c) => c !== undefined && PUNCT.test(c);
const isSpace = (c) => c === undefined || SPACE.test(c);

/** Split markdown into lines tagged with whether they are inside a fenced code block / math block. */
function scanLines(md) {
  const lines = md.split('\n');
  let fence = null;
  return lines.map((text) => {
    const m = text.match(/^ {0,3}(`{3,}|~{3,}|\$\$)/);
    if (fence) {
      const close = m && m[1][0] === fence[0] && m[1].length >= fence.length && text.trim().length === m[1].length;
      if (close) fence = null;
      return { text, code: true };
    }
    if (m) {
      fence = m[1];
      return { text, code: true, open: true };
    }
    return { text, code: false };
  });
}

/** Replace inline code span contents with placeholders (keeps the backticks, so flanking is correct). */
function maskCode(line) {
  return line.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (all, ticks, inner) => ticks + 'x'.repeat(inner.length) + ticks);
}

function delimiterPositions(masked, delim) {
  const pos = [];
  const re = delim === '**' ? /(?<![*\\])\*\*(?!\*)/g : /(?<![_\\\w])__(?![_])/g;
  let m;
  while ((m = re.exec(masked))) pos.push(m.index);
  return pos;
}

function leftFlanking(s, i, len) {
  const prev = s[i - 1];
  const next = s[i + len];
  if (isSpace(next)) return false;
  return !isPunct(next) || isSpace(prev) || isPunct(prev);
}

function rightFlanking(s, i, len) {
  const prev = s[i - 1];
  const next = s[i + len];
  if (isSpace(prev)) return false;
  return !isPunct(prev) || isSpace(next) || isPunct(next);
}

// Punctuation that can safely move outside of a bold span (brackets, quotes, sentence punctuation).
const MOVABLE_OPEN = /^[「『（(【［\["'“‘〈《]/u;
const MOVABLE_CLOSE = /[」』）)】］\]"'”’〉》。、．，,.!?！？:：;；]$/u;

/** Fix one `**content**` occurrence in context. Returns replacement text. */
function fixBold(before, content, after, platform) {
  let pre = '';
  let post = '';
  let c = content.replace(/^\s+|\s+$/g, ''); // rule: no whitespace just inside the markers
  const okOpen = (p, inner) => !isPunct(inner[0]) || isSpace(p) || isPunct(p);
  const okClose = (inner, n) => !isPunct(inner[inner.length - 1]) || isSpace(n) || isPunct(n);
  for (let k = 0; k < 4; k++) {
    const p = pre ? pre[pre.length - 1] : before;
    const n = post ? post[0] : after;
    if (!okOpen(p, c) && MOVABLE_OPEN.test(c) && c.length > 1) {
      pre += c[0];
      c = c.slice(1);
      continue;
    }
    if (!okClose(c, n) && MOVABLE_CLOSE.test(c) && c.length > 1) {
      post = c[c.length - 1] + post;
      c = c.slice(0, -1);
      continue;
    }
    break;
  }
  // Keep bracket pairs together: 「**重要**」 rather than **「重要**」.
  const PAIRS = { '「': '」', '『': '』', '（': '）', '(': ')', '【': '】', '［': '］', '[': ']', '“': '”', '‘': '’', '〈': '〉', '《': '》' };
  for (const [o, cl] of Object.entries(PAIRS)) {
    if (post.startsWith(cl) && c.startsWith(o) && c.length > 1) { pre += o; c = c.slice(1); }
    if (pre.endsWith(o) && c.endsWith(cl) && c.length > 1) { post = cl + post; c = c.slice(0, -1); }
  }
  const p = pre ? pre[pre.length - 1] : before;
  const n = post ? post[0] : after;
  if (okOpen(p, c) && okClose(c, n)) return `${pre}**${c}**${post}`;
  // Still not parseable as emphasis (e.g. **`code`**です). Qiita allows explicit HTML;
  // Zenn escapes raw HTML, so there the emphasis is dropped instead of leaving stray "**".
  return platform === 'zenn' ? `${pre}${c}${post}` : `${pre}<strong>${c}</strong>${post}`;
}

function fixBoldInLine(line, platform) {
  const masked = maskCode(line);
  const pos = delimiterPositions(masked, '**');
  if (pos.length < 2) return line;
  let out = '';
  let last = 0;
  for (let k = 0; k + 1 < pos.length; k += 2) {
    const a = pos[k];
    const b = pos[k + 1];
    const content = line.slice(a + 2, b);
    const valid = leftFlanking(masked, a, 2) && rightFlanking(masked, b, 2) && content.trim() === content;
    out += line.slice(last, a);
    out += valid ? line.slice(a, b + 2) : fixBold(line[a - 1], content, line[b + 2], platform);
    last = b + 2;
  }
  return out + line.slice(last);
}

/** Apply safe automatic fixes. */
export function autofix(md, platform = 'qiita') {
  md = md.replace(/\r\n?/g, '\n').replace(/^﻿/, '');
  // Strip a wrapping ```markdown fence if the whole document was wrapped.
  const wrapped = md.trim().match(/^```(?:markdown|md)?\n([\s\S]*)\n```$/);
  if (wrapped) md = wrapped[1];
  let lines = scanLines(md);
  // Title is separate on Qiita: if an H1 exists, demote every heading one level.
  const hasH1 = lines.some((l) => !l.code && /^# \S/.test(l.text));
  lines = lines.map((l) => {
    if (l.code) return l.text;
    let t = l.text;
    t = t.replace(/^(#{1,6})([^#\s])/, '$1 $2'); // "##見出し" -> "## 見出し"
    if (hasH1 && /^#{1,5} /.test(t)) t = '#' + t;
    t = t.replace(/^(#{1,6} .*?)\s*#+\s*$/, '$1'); // trailing #'s
    t = fixBoldInLine(t, platform);
    // Callout boxes differ: Qiita ":::note info|warn|alert", Zenn ":::message" / ":::message alert".
    if (platform === 'note') {
      // note has no callout boxes; they are converted to quotes when building the HTML.
    } else if (platform === 'zenn') {
      t = t.replace(/^:::note\s+(warn|alert)\s*$/, ':::message alert').replace(/^:::note(\s+info)?\s*$/, ':::message');
    } else {
      t = t.replace(/^:::message\s+alert\s*$/, ':::note alert').replace(/^:::message\s*$/, ':::note info');
    }
    return t;
  });
  // Blank line before headings, tables, fences and note blocks (outside code).
  const out = [];
  const tagged = scanLines(lines.join('\n'));
  tagged.forEach((l) => {
    const prev = out[out.length - 1];
    const needsGap = !l.code || l.open;
    const startsBlock = /^(#{1,6} |:::(note|message|details)|\|)/.test(l.text) || l.open;
    const prevIsTable = prev !== undefined && /^\|/.test(prev) && /^\|/.test(l.text);
    if (needsGap && startsBlock && !prevIsTable && prev !== undefined && prev.trim() !== '' && !/^:::(note|message|details)/.test(prev)) out.push('');
    out.push(l.text);
  });
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

/** Return a list of problems that remain (strings). */
export function lint(md, platform = 'qiita', { allowRelativeImages = false } = {}) {
  const problems = hnMentions(md).map((m) => `L${m.line}: 「${m.text}」と書かない（Hacker News / HN という名前は本文・見出し・画像の説明に使わない。「海外の開発者コミュニティ」「海外のエンジニアたち」などと言い換える。参考リンクの URL はそのままでよい）`);
  const lines = scanLines(md);
  let inNote = 0;
  let lastLevel = 1;
  let fenceOpen = false;
  lines.forEach((l, i) => {
    const n = i + 1;
    if (l.open) fenceOpen = true;
    if (l.open && platform === 'note' && /^\s*`{3,}mermaid/.test(l.text)) problems.push(`L${n}: note では mermaid 図は表示できない（画像にするか文章・箇条書きで説明する）`);
    if (l.code) {
      if (!l.open && /^ {0,3}(`{3,}|~{3,}|\$\$)\s*$/.test(l.text)) fenceOpen = false;
      return;
    }
    const t = l.text;
    const h = t.match(/^(#{1,6}) /);
    if (h) {
      const level = h[1].length;
      if (level === 1) problems.push(`L${n}: H1 見出しは使わない（タイトルが H1 になるため ## から始める）`);
      if (level > lastLevel + 1) problems.push(`L${n}: 見出しレベルが飛んでいる (h${lastLevel} → h${level})`);
      lastLevel = level;
    }
    if (platform === 'note') {
      // ":::" boxes are converted to quotes when building the HTML.
    } else if (platform === 'zenn') {
      if (/^:::(message(\s+alert)?|details\s+\S.*)\s*$/.test(t)) inNote++;
      else if (/^:::\S/.test(t)) problems.push(`L${n}: Zenn のブロックは :::message / :::message alert / :::details タイトル のみ`);
      else if (/^:::\s*$/.test(t)) inNote--;
      if (/<\/?[a-zA-Z][^>]*>/.test(maskCode(t))) problems.push(`L${n}: Zenn では HTML タグは使えない（エスケープされて表示される）`);
    } else {
      if (/^:::note(\s+(info|warn|alert))?\s*$/.test(t)) inNote++;
      else if (/^:::\S/.test(t)) problems.push(`L${n}: Qiita のブロックは :::note info / warn / alert のみ`);
      else if (/^:::\s*$/.test(t)) inNote--;
    }
    const masked = maskCode(t);
    const pos = delimiterPositions(masked, '**');
    if (pos.length % 2) problems.push(`L${n}: 太字の ** が対になっていない: ${t.slice(0, 80)}`);
    for (let k = 0; k + 1 < pos.length; k += 2) {
      const content = t.slice(pos[k] + 2, pos[k + 1]);
      if (content.trim() !== content) problems.push(`L${n}: 太字の記号の内側に空白がある: **${content}**`);
      else if (!leftFlanking(masked, pos[k], 2) || !rightFlanking(masked, pos[k + 1], 2)) {
        problems.push(`L${n}: 太字が描画されない（記号の前後の文字）: **${content}**`);
      }
    }
    const imgs = [...t.matchAll(/!\[[^\]]*\]\(([^)\s]+)/g)].map((m) => m[1]);
    for (const src of imgs) if (!/^https:\/\//.test(src) && !(allowRelativeImages && /^(\.\/)?(workspace\/)?images\/[^/]+$/.test(src))) problems.push(`L${n}: 画像は https の絶対 URL にする: ${src}`);
    if (/<\s*(script|iframe|style)\b/i.test(t)) problems.push(`L${n}: 使用できない HTML タグ`);
  });
  if (fenceOpen) problems.push('コードブロック ``` が閉じていない');
  if (inNote !== 0) problems.push('::: ブロックの開始と終了 ::: の数が合わない');
  if (platform !== 'note') problems.push(...lintTables(lines)); // note: tables become lists
  const textLen = md.replace(/```[\s\S]*?```/g, '').replace(/\s/g, '').length;
  if (textLen < 2500) problems.push(`本文が短すぎる（${textLen} 文字）。読み応えのある分量にする`);
  return problems;
}

function lintTables(lines) {
  const problems = [];
  const cells = (row) => maskCode(row.trim()).replace(/\\\|/g, '').replace(/^\||\|$/g, '').split('|').length;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (l.code || !/^\s*\|/.test(l.text)) continue;
    if (i > 0 && !lines[i - 1].code && /^\s*\|/.test(lines[i - 1].text)) continue; // not table start
    const sep = lines[i + 1];
    if (!sep || !/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(sep.text)) {
      problems.push(`L${i + 1}: 表のヘッダーの次に区切り行 |---| がない`);
      continue;
    }
    const cols = cells(l.text);
    if (cells(sep.text) !== cols) problems.push(`L${i + 2}: 表の区切り行の列数がヘッダーと違う`);
    for (let j = i + 2; j < lines.length && /^\s*\|/.test(lines[j].text) && !lines[j].code; j++) {
      if (cells(lines[j].text) !== cols) problems.push(`L${j + 1}: 表の列数がヘッダー(${cols})と違う`);
    }
    if (i > 0 && lines[i - 1].text.trim() !== '') problems.push(`L${i + 1}: 表の前に空行が必要`);
  }
  return problems;
}

/**
 * Render with the platform's real renderer and look for formatting that broke.
 * Returns { problems, html } or null when the renderer is not available.
 */
export function renderCheck(md, platform = 'qiita') {
  if (platform === 'note') return analyse(md, noteRenderCheck(md));
  const dir = mkdtempSync(join(tmpdir(), 'md-'));
  const file = join(dir, 'a.md');
  writeFileSync(file, md);
  let out;
  try {
    const [bin, args] = platform === 'zenn'
      ? [process.execPath, [new URL('../scripts/render-zenn.mjs', import.meta.url).pathname, file]]
      : ['ruby', ['-Eutf-8', new URL('../scripts/render.rb', import.meta.url).pathname, file]];
    out = execFileSync(bin, args, { encoding: 'utf8', env: { ...process.env, LANG: 'C.UTF-8' }, maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    console.warn(`render check skipped: ${e.message.split('\n')[0]}`);
    return null;
  }
  return analyse(md, JSON.parse(out));
}

function analyse(md, r) {
  const problems = [];
  // Expected number of bold spans from the source (outside code).
  let expected = 0;
  for (const l of scanLines(md)) {
    if (l.code) continue;
    expected += Math.floor(delimiterPositions(maskCode(l.text), '**').length / 2);
    expected += (l.text.match(/<strong>/g) || []).length;
  }
  if (r.strong < expected) problems.push(`描画後の太字が ${r.strong} 個しかない（ソース上は ${expected} 個）。崩れている太字がある`);
  for (const s of r.literal_markers) problems.push(`描画後に記号が残っている: 「${s}」`);
  for (const s of r.broken_tables) problems.push(`表として描画されていない行: 「${s}」`);
  return { problems, html: r.html };
}

// ------------------------------------------------------------- source naming
// The articles and videos must not name the aggregator they were found on ("Hacker News" / "HN").
// Links to it in the references are fine: URLs are ignored here.
const HN_WORDS = /[Hh]acker\s*[Nn]ews|HACKER\s*NEWS|ハッカー\s*ニュース|(?<![A-Za-z0-9_])HN(?![A-Za-z0-9_])/g;
const stripUrls = (text) => String(text || '')
  .replace(/\]\([^)]*\)/g, ']()')            // markdown link / image targets
  .replace(/<[^>]*>/g, ' ')                  // html tags and autolinks
  .replace(/https?:\/\/\S+/g, ' ');          // bare URLs

/** Lines (1-based) that mention Hacker News / HN outside URLs: [{ line, text }]. */
export function hnMentions(text) {
  return String(text || '').split('\n').flatMap((l, i) => {
    const m = stripUrls(l).match(HN_WORDS);
    return m ? [{ line: i + 1, text: m.join(', ') }] : [];
  });
}

/** Last resort when the agent did not remove them: neutral wording instead of the name. */
export function replaceHnMentions(text) {
  return String(text || '').split('\n').map((l) => {
    // keep URLs intact: only replace outside them
    const parts = l.split(/(\]\([^)]*\)|https?:\/\/\S+)/);
    return parts.map((p, i) => (i % 2 ? p : p
      .replace(/(Show|Ask|Launch|Tell)\s+HN\s*[:：]\s*/gi, '')
      .replace(/hacker\s*news|ハッカー\s*ニュース/gi, '海外の開発者コミュニティ')
      .replace(/(?<![A-Za-z0-9_])HN(?![A-Za-z0-9_])/g, '海外コミュニティ'))).join('');
  }).join('\n');
}
