// Renders Markdown with Zenn's official renderer (zenn-markdown-html) and reports signs of
// broken formatting as JSON (same shape as scripts/render.rb).
import { readFileSync } from 'node:fs';
import mod from 'zenn-markdown-html';

const markdownToHtml = mod.default || mod;
const md = readFileSync(process.argv[2], 'utf8');
const html = await markdownToHtml(md, { embedOrigin: 'https://embed.zenn.studio' });

const decode = (t) => t.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
// Text outside <pre>/<code>.
const text = html.replace(/<pre[\s\S]*?<\/pre>/g, '').replace(/<code[\s\S]*?<\/code>/g, '');
const paragraphs = [...text.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/g)].map((m) => decode(m[1].replace(/<[^>]+>/g, '')));
const plain = decode(text.replace(/<[^>]+>/g, '\n'));

const literal = new Set();
for (const line of plain.split('\n')) {
  if (/\*\*|(?<!\w)__\S|^:::|\]\(http|<\/?[a-zA-Z][^>]*>/.test(line)) literal.add(line.trim().slice(0, 80));
}
const brokenTables = new Set(paragraphs.filter((t) => /^\s*\|.*\|\s*$/m.test(t) || /\|\s*:?-{3,}/.test(t)).map((t) => t.trim().slice(0, 80)));

console.log(JSON.stringify({
  strong: (html.match(/<strong>/g) || []).length,
  literal_markers: [...literal].filter(Boolean),
  broken_tables: [...brokenTables],
  html,
}));
