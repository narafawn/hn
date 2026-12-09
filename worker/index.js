// Cloudflare Worker:
//  - Cron Trigger (every minute) -> GitHub workflow_dispatch of the crawl workflow
//  - GET /            -> status page (crawl / prediction / posting health)
//  - GET /api/status  -> the same as JSON
//  - GET /i/<key>     -> serves article images from KV (or R2)
import { cached, statusJson, statusPage } from './status.js';

const STATUS_TTL = 300; // seconds: one D1 read of the page per 5 minutes, however many tabs are open

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(dispatch(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/i/') && (request.method === 'GET' || request.method === 'HEAD')) {
      return image(request, env, decodeURIComponent(url.pathname.slice(3)));
    }
    if (url.pathname === '/' || url.pathname === '/status') {
      try {
        return new Response((await cached(env, 'cache:status-html', STATUS_TTL, async () => ({ html: await statusPage(env) }))).html, {
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' },
        });
      } catch (e) {
        return new Response(`status page error: ${e.message}`, { status: 500 });
      }
    }
    if (url.pathname === '/api/status') {
      return Response.json(await cached(env, 'cache:status-json', STATUS_TTL, () => statusJson(env)), { headers: { 'cache-control': 'no-store' } });
    }
    return new Response('Not found', { status: 404 });
  },
};

async function image(request, env, key) {
  const headers = new Headers();
  let body;
  if (env.IMAGES) {
    const obj = await env.IMAGES.get(key);
    if (!obj) return new Response('Not found', { status: 404 });
    obj.writeHttpMetadata(headers);
    headers.set('etag', obj.httpEtag);
    body = obj.body;
  } else {
    const { value, metadata } = await env.IMAGES_KV.getWithMetadata(key, { type: 'stream', cacheTtl: 86400 });
    if (!value) return new Response('Not found', { status: 404 });
    headers.set('content-type', metadata?.contentType || 'application/octet-stream');
    body = value;
  }
  headers.set('cache-control', 'public, max-age=31536000, immutable');
  headers.set('access-control-allow-origin', '*');
  return new Response(request.method === 'HEAD' ? null : body, { headers });
}

async function dispatch(env) {
  // Pause switch: KV key "pause:dispatch" (expires by itself). Value: a reason, shown in the log.
  // e.g. while D1's daily free limit is used up, so the crawl doesn't fail every minute until the reset.
  const pause = await env.IMAGES_KV?.get('pause:dispatch').catch(() => null);
  if (pause) return console.log(`dispatch paused: ${pause}`);
  let result;
  // Tolerate a pasted token with surrounding whitespace, quotes or a "NAME=" prefix.
  const token = (env.GH_DISPATCH_TOKEN || '').trim().replace(/^GH_DISPATCH_TOKEN\s*=\s*/, '').replace(/^["']|["']$/g, '').trim();
  if (!token) {
    result = { ok: false, status: 0, message: 'GH_DISPATCH_TOKEN が Worker に設定されていません（setup ワークフローを実行してください）' };
  } else {
    try {
      const res = await fetch(
        `https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/${env.GITHUB_WORKFLOW}/dispatches`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/vnd.github+json',
            'User-Agent': 'hn-qiita-worker',
            'X-GitHub-Api-Version': '2022-11-28',
          },
          body: JSON.stringify({ ref: env.GITHUB_REF || 'main' }),
        },
      );
      result = { ok: res.ok, status: res.status, message: res.ok ? '' : (await res.text()).slice(0, 300) };
      if (res.status === 401) result.message = `GH_DISPATCH_TOKEN が無効です（期限切れ・削除済み・コピーミス）。トークンを作り直して secret を更新し、setup を再実行してください。 ${result.message}`;
    } catch (e) {
      result = { ok: false, status: 0, message: e.message };
    }
  }
  if (!result.ok) console.error(`dispatch failed: ${result.status} ${result.message}`);
  if (env.DB) {
    await env.DB.prepare("INSERT INTO meta (key, value, updated_at) VALUES ('dispatch', ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at")
      .bind(JSON.stringify(result), Math.floor(Date.now() / 1000)).run();
  }
}
