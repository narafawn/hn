// Cloudflare Worker:
//  - Cron Trigger (every minute) -> GitHub workflow_dispatch of the crawl workflow
//  - GET /i/<key> -> serves article images from KV (or R2) for the Qiita articles
export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(dispatch(env));
  },

  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/i/') && (request.method === 'GET' || request.method === 'HEAD')) {
      const key = decodeURIComponent(url.pathname.slice(3));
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
    if (url.pathname === '/') return new Response('hn-qiita ok\n');
    return new Response('Not found', { status: 404 });
  },
};

async function dispatch(env) {
  const res = await fetch(
    `https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/${env.GITHUB_WORKFLOW}/dispatches`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.GH_DISPATCH_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'hn-qiita-worker',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      body: JSON.stringify({ ref: env.GITHUB_REF || 'main' }),
    },
  );
  if (!res.ok) console.error(`dispatch failed: ${res.status} ${await res.text()}`);
}
