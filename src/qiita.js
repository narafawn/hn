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
