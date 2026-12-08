// Last line of defence against posting too much: before an article is generated and again right
// before it is posted, ask the platform itself (not D1) what was posted today and whether this
// HN story is already there. D1 can be wrong (a job killed between posting and recording it);
// the platform cannot.
import { config, jstDayStart } from './config.js';
import { qiitaRecentItems } from './qiita.js';
import { zennPosted } from './zenn.js';
import { noteRecentNotes } from './note.js';
import { recentUploads } from './youtube.js';

export const DAILY_MAX = () => ({ qiita: config.maxPostsPerDay, zenn: config.zennMaxPostsPerDay, note: config.noteMaxPostsPerDay, youtube: config.youtubeMaxPerDay });

export class GuardError extends Error {
  constructor(message, { duplicate = false } = {}) {
    super(message);
    this.guard = true;
    this.duplicate = duplicate;
  }
}

const hnLink = /news\.ycombinator\.com\/item\?id=(\d+)/g;
const linksTo = (text, id) => [...String(text || '').matchAll(hnLink)].some((m) => m[1] === String(id));

/** Throws GuardError when posting `storyId` to `platform` now would be a duplicate or over the daily limit. */
export async function guardPost(platform, storyId) {
  const dayStart = jstDayStart() * 1000;
  const max = DAILY_MAX()[platform];
  let today;
  if (platform === 'qiita') {
    const items = await qiitaRecentItems();
    const dup = items.find((i) => linksTo(i.body, storyId));
    if (dup) throw new GuardError(`already on Qiita: ${dup.url}`, { duplicate: true });
    // Only the articles of this pipeline (they link to an HN thread) count; the user's own do not.
    today = items.filter((i) => Date.parse(i.created_at) >= dayStart && /news\.ycombinator\.com\/item\?id=\d+/.test(i.body || '')).length;
  } else if (platform === 'zenn') {
    const z = zennPosted(storyId, Math.floor(Date.now() / 1000) - 24 * 3600); // Zenn's limit is per rolling 24h
    if (z.exists) throw new GuardError(`already on Zenn: ${z.file}`, { duplicate: true });
    today = z.today;
  } else if (platform === 'note') {
    const notes = await noteRecentNotes();
    // Every note published today counts (the list does not show the body), so this is conservative.
    today = notes.filter((n) => Date.parse(n.publishAt) >= dayStart).length;
  } else if (platform === 'youtube') {
    const uploads = await recentUploads();
    const dup = uploads.find((v) => linksTo(v.description, storyId));
    if (dup) throw new GuardError(`already on YouTube: https://www.youtube.com/watch?v=${dup.videoId}`, { duplicate: true });
    // Only this pipeline's videos (their description links to an HN thread) count.
    today = uploads.filter((v) => Date.parse(v.publishedAt) >= dayStart && /news\.ycombinator\.com\/item\?id=\d+/.test(v.description)).length;
  } else {
    throw new GuardError(`unknown platform ${platform}`);
  }
  if (today >= max) throw new GuardError(`${platform}: ${today} article(s) already posted ${platform === 'zenn' ? 'in the last 24h' : 'today'} (limit ${max})`);
  console.log(`guard ok: ${platform} has ${today}/${max} today, story ${storyId} not posted yet`);
}
