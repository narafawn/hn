// Hacker News access via the official Firebase API (same data as /newest) and Algolia (comments).
import { fetchRetry, json } from './config.js';

const FB = 'https://hacker-news.firebaseio.com/v0';

export async function newestIds(limit) {
  const ids = await json(await fetchRetry(`${FB}/newstories.json`), 'hn newstories');
  return ids.slice(0, limit);
}

export async function topIds(limit) {
  const ids = await json(await fetchRetry(`${FB}/topstories.json`), 'hn topstories');
  return ids.slice(0, limit);
}

export async function item(id) {
  return json(await fetchRetry(`${FB}/item/${id}.json`, {}, { label: `hn item ${id}` }), `hn item ${id}`);
}

export async function user(id) {
  try {
    return await json(await fetchRetry(`${FB}/user/${id}.json`, {}, { retries: 1 }), `hn user ${id}`);
  } catch {
    return null;
  }
}

/** Run async fn over items with limited concurrency. */
export async function pool(items, size, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      try {
        out[idx] = await fn(items[idx], idx);
      } catch (e) {
        out[idx] = { error: e };
      }
    }
  }));
  return out;
}

export function domainOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

export const hnUrl = (id) => `https://news.ycombinator.com/item?id=${id}`;
