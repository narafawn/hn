// note.com publishing through the editor's internal API, authenticated with the _note_session_v5 cookie.
// There is no official API: this follows what editor.note.com does (create -> upload images ->
// draft_save -> eyecatch -> PUT status "published"). If publishing fails, the article stays as a
// private draft so it can be published by hand from the editor.
import { config, fetchRetry, json, need } from './config.js';
import { toNoteHtml, visibleLength } from './note-html.js';

const BASE = 'https://note.com';

function headers(extra = {}) {
  return {
    Cookie: `_note_session_v5=${config.noteSession}`,
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0 Safari/537.36',
    'X-Requested-With': 'XMLHttpRequest',
    Origin: 'https://editor.note.com',
    Referer: 'https://editor.note.com/',
    ...extra,
  };
}

async function api(method, path, body, { retries = 2 } = {}) {
  need('noteSession');
  const isForm = body instanceof FormData;
  const res = await fetchRetry(`${BASE}${path}`, {
    method,
    headers: headers(isForm || body === undefined ? {} : { 'Content-Type': 'application/json' }),
    body: isForm ? body : body === undefined ? undefined : JSON.stringify(body),
  }, { retries, label: `note ${method} ${path}` });
  if (res.status === 401 || res.status === 403) {
    throw new Error(`note ${path}: HTTP ${res.status}. The NOTE_SESSION_V5 cookie has probably expired; copy a new _note_session_v5 from a logged-in browser into the secret.`);
  }
  return json(res, `note ${method} ${path}`);
}

export async function currentUser() {
  const r = await api('GET', '/api/v2/current_user');
  if (!r.data?.urlname) throw new Error('note: not logged in (NOTE_SESSION_V5 is invalid or expired)');
  return r.data;
}

/** Upload an image for use in the body. Returns the assets.st-note.com URL. */
async function uploadBodyImage(bytes, mimeType, filename) {
  const form = new FormData();
  form.append('filename', filename);
  const pre = (await api('POST', '/api/v3/images/upload/presigned_post', form)).data;
  const s3 = new FormData();
  for (const [k, v] of Object.entries(pre.post)) s3.append(k, v);
  s3.append('file', new Blob([bytes], { type: mimeType }), filename);
  const res = await fetchRetry(pre.action, { method: 'POST', body: s3 }, { retries: 2, label: 'note image upload' });
  if (!res.ok) throw new Error(`note image upload: HTTP ${res.status} ${(await res.text()).slice(0, 300)}`);
  return pre.url;
}

async function uploadEyecatch(noteId, image) {
  const form = new FormData();
  form.append('note_id', String(noteId));
  form.append('file', new Blob([image.bytes], { type: image.mimeType }), 'blob');
  form.append('width', '1280');
  form.append('height', '670');
  await api('POST', '/api/v1/image_upload/note_eyecatch', form);
}

/** Re-host every image of the article on note (note does not reliably show external images). */
async function rehostImages(markdown) {
  const urls = [...new Set([...markdown.matchAll(/!\[[^\]]*\]\((https?:\/\/[^)\s]+)/g)].map((m) => m[1]))];
  for (const [i, url] of urls.entries()) {
    try {
      const res = await fetchRetry(url, {}, { retries: 2, label: `fetch image ${url}` });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const type = res.headers.get('content-type') || 'image/png';
      const ext = type.includes('jpeg') ? 'jpg' : type.split('/')[1]?.split(';')[0] || 'png';
      const noteUrl = await uploadBodyImage(Buffer.from(await res.arrayBuffer()), type, `image${i + 1}.${ext}`);
      markdown = markdown.split(`](${url}`).join(`](${noteUrl}`);
    } catch (e) {
      console.warn(`note: image ${url} not uploaded (${e.message}); removing it`);
      markdown = markdown.replace(new RegExp(`^.*!\\[[^\\]]*\\]\\(${url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[^)]*\\).*\\n?`, 'm'), '');
    }
  }
  return markdown;
}

/** note silently drops ALL hashtags if one contains "." or a space. */
export function noteHashtags(tags) {
  return [...new Set((tags || []).map((t) => String(t).replace(/^#+/, '').replace(/[.\s　#]/g, '')).filter(Boolean))].slice(0, 10).map((t) => `#${t}`);
}

/**
 * Publish an article. article: { title, body (markdown), tags, eyecatchImage? }.
 * Returns { id, key, url, published }.
 */
export async function publishNote(article) {
  const me = await currentUser();
  const created = (await api('POST', '/api/v1/text_notes', { body: '<p></p>', body_length: 0, name: article.title, index: false, is_lead_form: false }, { retries: 0 })).data;
  const { id, key } = created;
  const editUrl = `https://editor.note.com/notes/${key}/edit/`;
  console.log(`note draft created: ${editUrl}`);

  const markdown = await rehostImages(article.body);
  const { html } = toNoteHtml(markdown);
  const bodyLength = visibleLength(html);
  await api('POST', `/api/v1/text_notes/draft_save?id=${id}&is_temp_saved=true`, { body: html, body_length: bodyLength, name: article.title, index: false, is_lead_form: false });

  if (article.eyecatchImage) {
    await uploadEyecatch(id, article.eyecatchImage).catch((e) => console.warn(`note eyecatch skipped: ${e.message}`));
  }

  const imageKeys = [...html.matchAll(/assets\.st-note\.com\/img\/([^"?/]+?)\.\w+(?=["?])/g)].map((m) => m[1]);
  const payload = {
    author_ids: [],
    body_length: bodyLength,
    circle_permissions: [],
    disable_comment: false,
    discount_campaigns: [],
    exclude_ai_learning_reward: false,
    exclude_from_creator_top: false,
    free_body: html,
    hashtags: noteHashtags(article.tags),
    image_keys: imageKeys,
    index: false,
    is_refund: false,
    lead_form: { is_active: false, consent_url: '' },
    limited: false,
    line_add_friend: { is_active: false, keyword: '', add_friend_url: '' },
    line_add_friend_access_token: '',
    magazine_ids: [],
    magazine_keys: [],
    name: article.title,
    pay_body: '',
    price: 0,
    send_notifications_flag: true,
    separator: null,
    slug: created.slug || `slug-${key}`,
    status: config.notePublish ? 'published' : 'draft',
  };
  if (!config.notePublish) {
    console.log('NOTE_PUBLISH=false: kept as a draft');
    return { id, key, url: editUrl, published: false };
  }
  try {
    await api('PUT', `/api/v1/text_notes/${id}`, payload, { retries: 0 });
  } catch (e) {
    // Leave the draft in place (it can be published by hand) and do not retry: a retry would create a duplicate.
    const err = new Error(`note publish failed, article left as a draft at ${editUrl}: ${e.message}`);
    err.noteDraft = { id, key, url: editUrl };
    throw err;
  }
  const check = await api('GET', `/api/v3/notes/${key}`).catch(() => null);
  const status = check?.data?.status;
  if (status && status !== 'published') console.warn(`note: status after publish is "${status}"`);
  return { id, key, url: `https://note.com/${me.urlname}/n/${key}`, published: true };
}

/** The latest published notes of the logged-in creator (newest first): [{ id, key, name, publishAt }]. */
export async function noteRecentNotes() {
  const me = await currentUser();
  const r = await api('GET', `/api/v2/creators/${encodeURIComponent(me.urlname)}/contents?kind=note&page=1`);
  return r.data?.contents || [];
}
