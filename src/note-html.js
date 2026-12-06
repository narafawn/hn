// Markdown -> note.com editor HTML.
// note keeps only a small set of blocks (verified against the editor API): h2, h3, p, ul/ol/li,
// blockquote, pre.codeBlock>code, hr, figure>img+figcaption, and inline strong/em/s/a/code/br.
// Tables are dropped by note, so they are turned into lists; ":::" boxes become quotes.
import { randomUUID } from 'node:crypto';
import MarkdownIt from 'markdown-it';

const md = new MarkdownIt({ html: true, linkify: true, breaks: false });
// Inline HTML (e.g. the <strong> fallback) is allowed; block HTML is parsed as paragraph text instead.
md.disable('html_block');

const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

md.renderer.rules.fence = (tokens, idx) => `<pre class="codeBlock"><code>${escapeHtml(tokens[idx].content.replace(/\n$/, ''))}</code></pre>\n`;
md.renderer.rules.code_block = md.renderer.rules.fence;

/** Markdown-level rewrites for features note does not have. */
export function preprocess(src) {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let fence = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const f = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      out.push(line);
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && line.trim() === f[1]) fence = null;
      continue;
    }
    if (f) {
      fence = f[1];
      out.push(line.replace(/^(\s*[`~]{3,})([\w+-]+):[^\s]+/, '$1$2')); // drop "lang:filename"
      continue;
    }
    // ":::note info" / ":::message" / ":::details title" ... ":::"  ->  blockquote
    const box = line.match(/^:::(note|message|details)\b\s*(.*)$/);
    if (box) {
      const body = [];
      for (i++; i < lines.length && !/^:::\s*$/.test(lines[i]); i++) body.push(lines[i]);
      const title = box[1] === 'details' && box[2] ? [`**${box[2].trim()}**`, ''] : [];
      out.push(...[...title, ...body].map((l) => (l.trim() ? `> ${l}` : '>')));
      continue;
    }
    // GFM table -> bullet list ("- **header1**: cell1 / header2: cell2")
    if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1] || '')) {
      const cells = (row) => row.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
      const head = cells(line);
      i += 2;
      for (; i < lines.length && /^\s*\|/.test(lines[i]); i++) {
        const row = cells(lines[i]);
        const [first, ...rest] = row;
        const restText = rest.map((c, k) => `${head[k + 1] ? `${head[k + 1]}: ` : ''}${c}`).join(' / ');
        out.push(`- ${first ? `**${first.replace(/\*\*/g, '')}**` : ''}${restText ? `${first ? ': ' : ''}${restText}` : ''}`);
      }
      i--;
      out.push('');
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

const ALLOWED = new Set(['h2', 'h3', 'p', 'ul', 'ol', 'li', 'blockquote', 'pre', 'code', 'hr', 'figure', 'img', 'figcaption', 'strong', 'em', 's', 'a', 'br']);
const BLOCK = /^<(h2|h3|p|ul|ol|blockquote|pre|hr|figure)\b/;

/** Convert Markdown to note HTML. Returns { html, imageUrls }. */
export function toNoteHtml(src) {
  let html = md.render(preprocess(src));
  // Headings: note has only h2 (大見出し) and h3 (小見出し).
  html = html.replace(/<h1>/g, '<h2>').replace(/<\/h1>/g, '</h2>');
  html = html.replace(/<h([4-6])>([\s\S]*?)<\/h\1>/g, '<p><strong>$2</strong></p>');
  // Stand-alone images -> figure with caption.
  html = html.replace(/<p>\s*<img src="([^"]+)" alt="([^"]*)"(?: title="[^"]*")?\s*\/?>\s*<\/p>/g,
    (_, src2, alt) => `<figure><img src="${src2}" alt="" width="620" height="auto">${alt && alt !== 'アイキャッチ' ? `<figcaption>${alt}</figcaption>` : ''}</figure>`);
  html = html.replace(/<del>/g, '<s>').replace(/<\/del>/g, '</s>');
  // Whitelist tags (keep text of anything else).
  html = html.replace(/<\/?([a-zA-Z][a-zA-Z0-9]*)\b[^>]*>/g, (tag, name) => (ALLOWED.has(name.toLowerCase()) ? tag : ''));
  // Top-level blocks need a UUID name/id like the note editor produces.
  const parts = html.split(/\n(?=<(?:h2|h3|p|ul|ol|blockquote|pre|hr|figure)\b)/);
  html = parts.map((p) => p.trim()).filter(Boolean).map((p) => {
    if (!BLOCK.test(p)) p = `<p>${p}</p>`; // loose text (e.g. from a removed <div>)
    if (!p.startsWith('<pre')) p = p.replace(/>\s*\n\s*</g, '><').replace(/\n/g, ' ');
    const id = randomUUID();
    return p.replace(BLOCK, (m) => `${m} name="${id}" id="${id}"`);
  }).join('');
  const imageUrls = [...html.matchAll(/<img src="([^"]+)"/g)].map((m) => m[1]);
  return { html, imageUrls };
}

/** Visible character count, as note's body_length expects. */
export function visibleLength(html) {
  const text = html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  return [...text].length;
}

/** Convert and report signs of broken formatting (same shape as scripts/render.rb output). */
export function noteRenderCheck(src) {
  const { html } = toNoteHtml(src);
  const text = html.replace(/<pre[\s\S]*?<\/pre>/g, '').replace(/<code>[\s\S]*?<\/code>/g, '');
  const plain = text.replace(/<[^>]+>/g, '\n').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const literal = new Set();
  for (const line of plain.split('\n')) {
    if (/\*\*|(?<!\w)__\S|^:::|\]\(http/.test(line)) literal.add(line.trim().slice(0, 80));
  }
  const broken = new Set(plain.split('\n').filter((l) => /^\s*\|.*\|\s*$/.test(l) || /\|\s*:?-{3,}/.test(l)).map((l) => l.trim().slice(0, 80)));
  return { strong: (html.match(/<strong>/g) || []).length, literal_markers: [...literal].filter(Boolean), broken_tables: [...broken], html };
}
