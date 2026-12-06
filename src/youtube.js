// YouTube Data API v3: OAuth refresh token -> resumable upload, thumbnail, channel uploads.
import { config, fetchRetry, json, need } from './config.js';

const API = 'https://www.googleapis.com/youtube/v3';
let token = null;

function oauth() {
  need('youtubeOauth');
  const c = JSON.parse(config.youtubeOauth);
  const o = c.installed || c.web || c;
  if (!o.client_id || !o.client_secret || !(o.refresh_token || c.refresh_token)) {
    throw new Error('YOUTUBE_OAUTH_JSON needs client_id, client_secret and refresh_token');
  }
  return { ...o, refresh_token: o.refresh_token || c.refresh_token, token_uri: o.token_uri || 'https://oauth2.googleapis.com/token' };
}

async function accessToken() {
  if (token && token.exp > Date.now() + 60_000) return token.value;
  const o = oauth();
  const res = await fetchRetry(o.token_uri, {
    method: 'POST',
    body: new URLSearchParams({ client_id: o.client_id, client_secret: o.client_secret, refresh_token: o.refresh_token, grant_type: 'refresh_token' }),
  }, { label: 'youtube token', retries: 3 });
  const t = await json(res, 'youtube token (refresh token revoked or expired? create a new one)');
  token = { value: t.access_token, exp: Date.now() + t.expires_in * 1000 };
  return token.value;
}

async function api(path, opts = {}, { retries = 2 } = {}) {
  const res = await fetchRetry(`${API}${path}`, {
    ...opts,
    headers: { Authorization: `Bearer ${await accessToken()}`, ...(opts.body && typeof opts.body === 'string' ? { 'Content-Type': 'application/json' } : {}), ...opts.headers },
  }, { label: `youtube ${path}`, retries });
  if (res.status === 204) return null;
  return json(res, `youtube ${path}`);
}

/** The channel's latest uploads: [{ videoId, title, description, publishedAt }]. */
export async function recentUploads(max = 50) {
  const ch = await api('/channels?part=contentDetails&mine=true');
  const uploads = ch.items?.[0]?.contentDetails?.relatedPlaylists?.uploads;
  if (!uploads) return [];
  const r = await api(`/playlistItems?part=snippet,contentDetails&maxResults=${max}&playlistId=${uploads}`);
  return (r.items || []).map((i) => ({
    videoId: i.contentDetails.videoId,
    title: i.snippet.title,
    description: i.snippet.description || '',
    publishedAt: i.contentDetails.videoPublishedAt || i.snippet.publishedAt,
  }));
}

/**
 * Upload a video (resumable upload, single PUT). No automatic retry of the upload itself: a retry
 * after an ambiguous failure could create a second copy.
 */
export async function uploadVideo(bytes, { title, description, tags, privacy = config.youtubePrivacy, categoryId = config.youtubeCategory }) {
  const meta = {
    snippet: { title: title.slice(0, 100), description: description.slice(0, 4900), tags: (tags || []).slice(0, 15), categoryId, defaultLanguage: 'ja', defaultAudioLanguage: 'ja' },
    status: { privacyStatus: privacy, selfDeclaredMadeForKids: false, containsSyntheticMedia: true },
  };
  const init = await fetchRetry('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${await accessToken()}`,
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': 'video/mp4',
      'X-Upload-Content-Length': String(bytes.length),
    },
    body: JSON.stringify(meta),
  }, { label: 'youtube upload init', retries: 2 }); // nothing is created before the PUT
  const location = init.headers.get('location');
  if (!location) throw new Error(`youtube upload init: HTTP ${init.status} ${(await init.text()).slice(0, 500)}`);
  const res = await fetch(location, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'video/mp4' },
    body: bytes,
    signal: AbortSignal.timeout(30 * 60_000),
  });
  const v = await json(res, 'youtube upload');
  return { id: v.id, url: `https://www.youtube.com/watch?v=${v.id}`, privacy: v.status?.privacyStatus };
}

export async function setThumbnail(videoId, bytes, mimeType = 'image/png') {
  const res = await fetchRetry(`https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=${videoId}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': mimeType },
    body: bytes,
  }, { label: 'youtube thumbnail', retries: 2 });
  return json(res, 'youtube thumbnail (custom thumbnails need a phone-verified channel)');
}

export async function videoStatus(videoId) {
  const r = await api(`/videos?part=status,processingDetails&id=${videoId}`);
  return r.items?.[0] || null;
}
