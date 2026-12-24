// Qiita API. QIITA_API_KEY may hold several tokens (one per account): every article goes to one
// randomly chosen account, while the duplicate / daily-limit guard looks at all of them.
import { config, fetchRetry, json } from './config.js';

/** The token was refused (revoked, or without the scope): nothing was read or written. */
const refused = (e) => e.status === 401 || e.status === 403;

async function api(token, path, opts = {}, { retries = 2 } = {}) {
  const res = await fetchRetry(`https://qiita.com/api/v2${path}`, {
    ...opts,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  }, { retries, label: `qiita ${path}` });
  try {
    return await json(res, `qiita ${path}`);
  } catch (e) {
    e.status = res.status;
    throw e;
  }
}

function shuffled(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Run fn(token) for each token, skipping refused ones; stops at the first result unless `all`. */
async function withTokens(tokens, fn, { all = false } = {}) {
  if (!tokens.length) throw new Error('Missing configuration: QIITA_API_KEY');
  const results = [];
  let last;
  for (const token of tokens) {
    try {
      results.push(await fn(token));
      if (!all) break;
    } catch (e) {
      if (!refused(e)) throw e;
      last = e;
      console.warn(`::warning::Qiita token #${config.qiitaTokens.indexOf(token) + 1} refused: ${e.message.slice(0, 200)}`);
    }
  }
  if (!results.length) throw last;
  return results;
}

/** Post to a random account. Another account is tried only when Qiita refused the token (401/403). */
export async function postItem({ title, body, tags }) {
  const [posted] = await withTokens(shuffled(config.qiitaTokens), (token) => api(token, '/items', {
    method: 'POST',
    body: JSON.stringify({
      title,
      body,
      tags: tags.map((name) => ({ name, versions: [] })),
      private: config.qiitaPrivate,
    }),
  }, { retries: 0 })); // no retry: avoid duplicate posts
  return posted;
}

/** Put a line (e.g. the eyecatch image) at the top of an existing article, as the account that owns it. */
export async function prependToItem(id, line) {
  const [item] = await withTokens(config.qiitaTokens, (token) => api(token, `/items/${id}`));
  if (item.body.includes(line)) return item;
  const accounts = await withTokens(config.qiitaTokens, async (token) => ({ token, user: await api(token, '/authenticated_user') }), { all: true });
  const owner = accounts.find((a) => a.user.id === item.user.id);
  if (!owner) throw new Error(`no Qiita token for ${item.user.id}, the owner of ${id}`);
  return api(owner.token, `/items/${id}`, {
    method: 'PATCH',
    body: JSON.stringify({
      title: item.title,
      body: `${line}\n\n${item.body}`,
      tags: item.tags.map((t) => ({ name: t.name, versions: t.versions || [] })),
      private: item.private,
    }),
  });
}

/** The latest items of every account, for the duplicate / daily-limit guard. */
export async function qiitaRecentItems() {
  const lists = await withTokens(config.qiitaTokens, (token) => api(token, '/authenticated_user/items?per_page=50'), { all: true });
  return [...new Map(lists.flat().map((i) => [i.id, i])).values()]; // two tokens may belong to one account
}
