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
  // Zenn deploys on push through the Zenn Connect app; check that the article really went live.
  for (let i = 0; i < 20; i++) {
    await sleep(15_000);
    const res = await fetch(`https://zenn.dev/api/articles/${slug}`).catch(() => null);
    if (res?.ok) {
      const a = (await res.json()).article || {};
      const url = a.path ? `https://zenn.dev${a.path}` : `https://zenn.dev/${a.user?.username || config.zennUsername}/articles/${slug}`;
      return { slug, url, published: a.published !== false };
    }
  }
  const url = config.zennUsername ? `https://zenn.dev/${config.zennUsername}/articles/${slug}` : `zenn:${slug}`;
  return {
    slug, url, published: false,
    warning: `pushed ${file} but it is not on Zenn after 5 min: check https://zenn.dev/dashboard/deploys (repository ${process.env.GITHUB_REPOSITORY || ''} and branch ${branch} linked?)`,
  };
}

/** Make sure origin/<branch> history covers the last days (Actions checks out a depth-1 clone). */
function fetchHistory(branch) {
  if (git('rev-parse', '--is-shallow-repository') === 'true') git('fetch', '--unshallow', 'origin', branch);
  else git('fetch', 'origin', branch);
}

/** Is the story's article already on the Zenn branch, and how many were pushed since `since` (unix s)? */
export function zennPosted(storyId, since) {
  const branch = config.zennBranch;
  fetchHistory(branch);
  const file = `articles/${zennSlug(storyId)}.md`;
  let exists = true;
  try { git('cat-file', '-e', `origin/${branch}:${file}`); } catch { exists = false; }
  // Count our own "Add Zenn article" commits (a file-based count breaks on shallow clones).
  const subjects = git('log', `origin/${branch}`, `--since=@${since}`, '--format=%s').split('\n');
  return { exists, file, today: subjects.filter((l) => l.startsWith('Add Zenn article:')).length };
}

/** Is the article live on Zenn? (Zenn API: 200 when published) */
export async function zennLive(slug) {
  const res = await fetch(`https://zenn.dev/api/articles/${slug}`).catch(() => null);
  if (!res?.ok) return null;
  const a = (await res.json()).article || {};
  return a.path ? `https://zenn.dev${a.path}` : `https://zenn.dev/${a.user?.username || config.zennUsername}/articles/${slug}`;
}

/** Zenn retries articles it held back (rate limit) only on the next push: push an empty commit. */
export async function zennRetryPush(slugs) {
  const branch = config.zennBranch;
  git('config', 'user.name', 'github-actions[bot]');
  git('config', 'user.email', '41898282+github-actions[bot]@users.noreply.github.com');
  git('fetch', 'origin', branch);
  git('checkout', '-B', branch, `origin/${branch}`);
  git('commit', '--allow-empty', '-m', `Retry Zenn articles held back by the rate limit\n\n${slugs.join('\n')}`);
  for (let i = 0; ; i++) {
    try {
      git('push', 'origin', `HEAD:${branch}`);
      return;
    } catch (e) {
      if (i >= 3) throw e;
      await sleep(2000 * 2 ** i);
      git('pull', '--rebase', 'origin', branch);
    }
  }
}
