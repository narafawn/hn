import { config, fetchRetry, json, need } from './config.js';

export async function postItem({ title, body, tags }) {
  need('qiitaToken');
  const res = await fetchRetry('https://qiita.com/api/v2/items', {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.qiitaToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title,
      body,
      tags: tags.map((name) => ({ name, versions: [] })),
      private: config.qiitaPrivate,
    }),
  }, { retries: 0, label: 'qiita post' }); // no retry: avoid duplicate posts
  return json(res, 'qiita post');
}

async function api(path, opts = {}) {
  need('qiitaToken');
  const res = await fetchRetry(`https://qiita.com/api/v2${path}`, {
    ...opts,
    headers: { Authorization: `Bearer ${config.qiitaToken}`, 'Content-Type': 'application/json' },
  }, { retries: 2, label: `qiita ${path}` });
  return json(res, `qiita ${path}`);
}

/** Put a line (e.g. the eyecatch image) at the top of an existing article. */
export async function prependToItem(id, line) {
  const item = await api(`/items/${id}`);
  if (item.body.includes(line)) return item;
  return api(`/items/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({
      title: item.title,
      body: `${line}\n\n${item.body}`,
      tags: item.tags.map((t) => ({ name: t.name, versions: t.versions || [] })),
      private: item.private,
    }),
  });
}

/** The authenticated user's latest items (newest first), for the duplicate / daily-limit guard. */
export async function qiitaRecentItems() {
  return api('/authenticated_user/items?per_page=50');
}
