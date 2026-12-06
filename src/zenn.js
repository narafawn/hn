// Zenn publishing through Zenn Connect (GitHub integration): an article is a Markdown file in
// articles/<slug>.md on the branch Zenn deploys from. Committing and pushing it publishes it.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { config, sleep } from './config.js';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** Zenn slug: 12-50 chars of [a-z0-9_-], unique per article. */
export const zennSlug = (storyId) => `hn-item-${storyId}`;

export function zennMarkdown({ title, body, tags, emoji }) {
  const fm = [
    '---',
    `title: ${JSON.stringify(title)}`,
    `emoji: ${JSON.stringify(emoji || '📰')}`,
    `type: "${config.zennType}"`,
    `topics: ${JSON.stringify(tags)}`,
    `published: ${config.zennPublished}`,
    '---',
    '',
  ].join('\n');
  return `${fm}${body.trim()}\n`;
}

/** Write the article file, commit and push to the Zenn deploy branch. Returns { slug, url }. */
export async function publishZenn(storyId, article) {
  const slug = zennSlug(storyId);
  const file = `articles/${slug}.md`;
  const branch = config.zennBranch;

  git('config', 'user.name', 'github-actions[bot]');
  git('config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com');
  git('fetch', 'origin', branch);
  git('checkout', '-B', branch, `origin/${branch}`);
  if (existsSync(file)) throw new Error(`${file} already exists`);

  mkdirSync('articles', { recursive: true });
  writeFileSync(file, zennMarkdown(article));
  git('add', file);
  git('commit', '-m', `Add Zenn article: ${article.title}\n\nSource: https://news.ycombinator.com/item?id=${storyId}`);

  for (let i = 0; ; i++) {
    try {
      git('push', 'origin', `HEAD:${branch}`);
      break;
    } catch (e) {
      if (i >= 3) throw e;
      await sleep(2000 * 2 ** i);
      git('pull', '--rebase', 'origin', branch);
    }
  }
  const url = config.zennUsername ? `https://zenn.dev/${config.zennUsername}/articles/${slug}` : `zenn:${slug}`;
  return { slug, url };
}

/** Is the story's article already on the Zenn branch, and how many were added since `since` (unix s)? */
export function zennPosted(storyId, since) {
  const branch = config.zennBranch;
  git('fetch', 'origin', branch);
  const file = `articles/${zennSlug(storyId)}.md`;
  let exists = true;
  try { git('cat-file', '-e', `origin/${branch}:${file}`); } catch { exists = false; }
  const added = git('log', `origin/${branch}`, `--since=@${since}`, '--diff-filter=A', '--name-only', '--format=', '--', 'articles/')
    .split('\n').filter((f) => /^articles\/hn-item-\d+\.md$/.test(f.trim()));
  return { exists, file, today: new Set(added).size };
}
