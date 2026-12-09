// Status page: is the crawl running, are items downloaded and predicted, were articles posted?
// Server-rendered HTML + inline SVG from D1. No secrets are shown.

const H = 3600;
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const jst = (ts) => (ts ? new Date((ts + 9 * H) * 1000).toISOString().slice(5, 16).replace('T', ' ') : '-');
const ago = (ts, now) => {
  if (!ts) return '-';
  const s = now - ts;
  if (s < 90) return `${s}秒前`;
  if (s < 90 * 60) return `${Math.round(s / 60)}分前`;
  if (s < 36 * H) return `${Math.round(s / H)}時間前`;
  return `${Math.round(s / 86400)}日前`;
};
const fmt = (n, d = 0) => (n === null || n === undefined || Number.isNaN(n) ? '-' : Number(n).toLocaleString('ja-JP', { maximumFractionDigits: d, minimumFractionDigits: d }));
const PLATFORM_NAME = { qiita: 'Qiita', zenn: 'Zenn', note: 'note', youtube: 'YouTube' };

// ------------------------------------------------------------------ data
/** Read-through cache in KV (D1's free tier counts every row a query reads; this page is opened often). */
export async function cached(env, key, ttl, compute) {
  const kv = env.IMAGES_KV;
  if (kv) {
    const hit = await kv.get(key, 'json').catch(() => null);
    if (hit) return hit;
  }
  const v = await compute();
  if (kv) await kv.put(key, JSON.stringify(v), { expirationTtl: Math.max(60, ttl) }).catch(() => {});
  return v;
}

async function load(env, now) {
  const db = env.DB;
  const q = (sql, ...p) => db.prepare(sql).bind(...p).all().then((r) => r.results);
  const dayStart = (() => {
    const j = (now + 9 * H) * 1000;
    return Math.floor((j - (j % 86400000)) / 1000) - 9 * H;
  })();
  const [runs, lastRuns, dispatch, itemStats, recent, articlePosts, today, accuracy, lastErrorRun, videos, zenn24] = await Promise.all([
    q('SELECT started_at, ok, fetched, predicted, predict_failed, fallback_used, fetch_failed FROM runs WHERE started_at >= ? ORDER BY started_at', now - 24 * H),
    q('SELECT * FROM runs ORDER BY started_at DESC LIMIT 60'),
    db.prepare("SELECT value, updated_at FROM meta WHERE key='dispatch'").first(),
    q('SELECT status, COUNT(*) n FROM items INDEXED BY idx_items_created WHERE created_at >= ? GROUP BY status', now - 24 * H),
    q('SELECT id, title, url, hn_time, predicted, front_prob, points, final_points, status, platform, model FROM items WHERE status != ? ORDER BY hn_time DESC LIMIT 25', 'skipped'),
    // For a failed item the time shown is when it failed: points_at keeps moving with every points snapshot.
    q("SELECT id, title, status, platform, post_url, qiita_url, posted_at, CASE WHEN status='failed' THEN COALESCE(failed_at, points_at) ELSE points_at END AS points_at, error, attempts FROM items WHERE status IN ('posted','failed','generating') ORDER BY COALESCE(posted_at, CASE WHEN status='failed' THEN COALESCE(failed_at, points_at) ELSE points_at END) DESC LIMIT 30"),
    q("SELECT COALESCE(platform,'qiita') p, COUNT(*) n FROM items WHERE status='posted' AND posted_at >= ? GROUP BY 1", dayStart),
    cached(env, 'cache:accuracy', 3600, () => q('SELECT id, title, predicted, final_points, model FROM items WHERE final_points IS NOT NULL AND hn_time >= ? ORDER BY hn_time DESC LIMIT 3000', now - 14 * 86400)),
    db.prepare('SELECT started_at, error FROM runs WHERE ok = 0 AND error IS NOT NULL ORDER BY started_at DESC LIMIT 1').first(),
    // The videos table exists once "setup" ran after the YouTube feature was added.
    q("SELECT id, title, status, 'youtube' AS platform, video_url AS post_url, posted_at, claimed_at AS points_at, error, privacy FROM videos ORDER BY COALESCE(posted_at, claimed_at) DESC LIMIT 15").catch(() => []),
    // Zenn's limit is per rolling 24 hours, not per JST day.
    db.prepare("SELECT COUNT(*) n FROM items WHERE platform='zenn' AND status='posted' AND posted_at >= ?").bind(now - 24 * H).first(),
  ]);
  const posts = [...articlePosts, ...videos].sort((a, b) => (b.posted_at || b.points_at || 0) - (a.posted_at || a.points_at || 0));
  const videosToday = videos.filter((v) => v.status === 'posted' && v.posted_at >= dayStart).length;
  let dispatchInfo = null;
  try {
    dispatchInfo = dispatch ? { ...JSON.parse(dispatch.value), at: dispatch.updated_at } : null;
  } catch { /* ignore */ }
  return { runs, lastRuns, dispatch: dispatchInfo, itemStats, recent, posts, today, accuracy, lastErrorRun, dayStart, videosToday, zenn24: zenn24?.n || 0 };
}

async function githubRuns(env) {
  if (!env.GH_DISPATCH_TOKEN) return null;
  const cache = caches.default;
  const key = new Request('https://status.cache/github-runs');
  const hit = await cache.match(key);
  if (hit) return hit.json();
  const res = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}/actions/runs?per_page=30`, {
    headers: { Authorization: `Bearer ${env.GH_DISPATCH_TOKEN}`, Accept: 'application/vnd.github+json', 'User-Agent': 'hn-qiita-status' },
  });
  if (!res.ok) return { error: `GitHub API ${res.status}` };
  const body = await res.json();
  const runs = (body.workflow_runs || []).map((r) => ({
    name: r.name, event: r.event, status: r.status, conclusion: r.conclusion, url: r.html_url,
    created: Math.floor(Date.parse(r.created_at) / 1000), updated: Math.floor(Date.parse(r.updated_at) / 1000),
  }));
  await cache.put(key, new Response(JSON.stringify(runs), { headers: { 'cache-control': 'max-age=60' } }));
  return runs;
}

// --------------------------------------------------------------- health
const STATUS = {
  good: { icon: '✓', label: '正常' },
  warning: { icon: '!', label: '注意' },
  critical: { icon: '✕', label: '異常' },
  unknown: { icon: '?', label: 'データなし' },
};

function health(d, now) {
  const out = [];
  // Worker cron -> GitHub dispatch
  if (!d.dispatch) out.push({ name: '毎分の起動（Worker → GitHub）', s: 'warning', detail: 'まだ記録がありません（Worker の cron が動いていない可能性）' });
  else if (!d.dispatch.ok) out.push({ name: '毎分の起動（Worker → GitHub）', s: 'critical', detail: `${ago(d.dispatch.at, now)}: ${d.dispatch.message || `HTTP ${d.dispatch.status}`}` });
  else out.push({ name: '毎分の起動（Worker → GitHub）', s: now - d.dispatch.at < 5 * 60 ? 'good' : 'warning', detail: `最終 ${ago(d.dispatch.at, now)}` });

  // Crawl
  const lastOk = d.lastRuns.find((r) => r.ok);
  const last = d.lastRuns[0];
  if (!last) out.push({ name: 'HN のダウンロード', s: 'unknown', detail: 'まだ実行されていません' });
  else {
    const age = now - (lastOk?.started_at || 0);
    const s = !lastOk ? 'critical' : age < 10 * 60 ? 'good' : age < 60 * 60 ? 'warning' : 'critical';
    const failed = d.lastRuns.filter((r) => !r.ok).length;
    out.push({ name: 'HN のダウンロード', s: failed > d.lastRuns.length / 2 ? 'critical' : s, detail: `最終成功 ${ago(lastOk?.started_at, now)}・直近 ${d.lastRuns.length} 回中 失敗 ${failed} 回` });
  }

  // Prediction
  const recent = d.lastRuns.filter((r) => r.ok);
  const pred = recent.reduce((a, r) => a + (r.predicted || 0), 0);
  const fail = recent.reduce((a, r) => a + (r.predict_failed || 0), 0);
  const fb = recent.reduce((a, r) => a + (r.fallback_used || 0), 0);
  if (pred + fail === 0) out.push({ name: 'points の予測', s: recent.length ? 'good' : 'unknown', detail: '直近の新着なし' });
  else {
    const rate = fail / (pred + fail);
    out.push({ name: 'points の予測', s: rate > 0.5 ? 'critical' : rate > 0.1 || fb > pred / 2 ? 'warning' : 'good', detail: `直近 ${pred + fail} 件中 失敗 ${fail} 件・代替モデル ${fb} 件` });
  }

  // Posting
  const failed24 = d.posts.filter((p) => p.status === 'failed' && (p.points_at || 0) > now - 24 * H);
  const posted24 = d.posts.filter((p) => p.status === 'posted' && p.posted_at > now - 24 * H);
  out.push({
    name: '記事の投稿',
    s: failed24.length && !posted24.length ? 'critical' : failed24.length ? 'warning' : posted24.length ? 'good' : 'unknown',
    detail: `24時間で 投稿 ${posted24.length} 件・失敗 ${failed24.length} 件`,
  });
  return out;
}

// ---------------------------------------------------------------- charts
/** Stacked hourly columns (ok + failed) with a reference line. */
function hourlyChart(hours, { series, ref, refLabel, unit }) {
  const W = 720, Hh = 180, L = 36, R = 8, T = 12, B = 26;
  const max = Math.max(ref || 0, ...hours.map((h) => series.reduce((a, s) => a + (h[s.key] || 0), 0)), 1);
  const yMax = Math.ceil(max / 10) * 10 || 10;
  const bw = (W - L - R) / hours.length;
  const y = (v) => T + (Hh - T - B) * (1 - v / yMax);
  let g = '';
  for (const t of [0, yMax / 2, yMax]) g += `<line x1="${L}" x2="${W - R}" y1="${y(t)}" y2="${y(t)}" class="grid"/><text x="${L - 6}" y="${y(t) + 4}" class="tick" text-anchor="end">${fmt(t)}</text>`;
  hours.forEach((h, i) => {
    const x = L + i * bw;
    let base = 0;
    const tip = [`${h.label}時台`, ...series.map((s) => `${s.name}: ${fmt(h[s.key] || 0)}${unit}`)].join('\n');
    series.forEach((s, k) => {
      const v = h[s.key] || 0;
      if (!v) return;
      const y1 = y(base + v), y0 = y(base);
      const gap = k > 0 ? 2 : 0; // 2px surface gap between stacked segments
      const top = series.slice(k + 1).every((n) => !h[n.key]);
      const hgt = Math.max(1, y0 - y1 - gap);
      g += top
        ? `<path d="${roundedTop(x + 1, y1, bw - 2, hgt)}" fill="var(${s.color})"/>`
        : `<rect x="${x + 1}" y="${y1}" width="${bw - 2}" height="${hgt}" fill="var(${s.color})"/>`;
      base += v;
    });
    g += `<rect x="${x}" y="${T}" width="${bw}" height="${Hh - T - B}" class="hit"><title>${esc(tip)}</title></rect>`;
    if (i % 3 === 0) g += `<text x="${x + bw / 2}" y="${Hh - 8}" class="tick" text-anchor="middle">${h.label}時</text>`;
  });
  if (ref) g += `<line x1="${L}" x2="${W - R}" y1="${y(ref)}" y2="${y(ref)}" class="ref"/><text x="${W - R}" y="${y(ref) - 4}" class="tick" text-anchor="end">${esc(refLabel)}</text>`;
  const legend = series.length > 1 ? `<div class="legend">${series.map((s) => `<span><i style="background:var(${s.color})"></i>${esc(s.name)}</span>`).join('')}</div>` : '';
  return `${legend}<svg viewBox="0 0 ${W} ${Hh}" role="img">${g}</svg>`;
}

function roundedTop(x, y, w, h) {
  const r = Math.min(4, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

/** Predicted vs actual points (log-log) with the y = x line. */
function scatter(rows) {
  const W = 420, Hh = 360, L = 44, R = 12, T = 12, B = 36;
  const lv = (v) => Math.log10(Math.max(1, v));
  const maxV = Math.max(1000, ...rows.map((r) => Math.max(r.predicted || 0, r.final_points || 0)));
  const top = Math.ceil(lv(maxV));
  const x = (v) => L + (W - L - R) * (lv(v) / top);
  const y = (v) => T + (Hh - T - B) * (1 - lv(v) / top);
  let g = '';
  for (let e = 0; e <= top; e++) {
    const v = 10 ** e;
    g += `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${L - 6}" y="${y(v) + 4}" class="tick" text-anchor="end">${fmt(v)}</text>`;
    g += `<line x1="${x(v)}" x2="${x(v)}" y1="${T}" y2="${Hh - B}" class="grid"/><text x="${x(v)}" y="${Hh - B + 14}" class="tick" text-anchor="middle">${fmt(v)}</text>`;
  }
  g += `<line x1="${x(1)}" y1="${y(1)}" x2="${x(10 ** top)}" y2="${y(10 ** top)}" class="ref"/><text x="${x(10 ** top) - 4}" y="${y(10 ** top) + 14}" class="tick" text-anchor="end">予測どおり</text>`;
  for (const r of rows) {
    g += `<circle cx="${x(r.predicted)}" cy="${y(r.final_points)}" r="4" class="dot"><title>${esc(`${r.title}\n予測 ${fmt(r.predicted)} / 実際 ${fmt(r.final_points)}`)}</title></circle>`;
  }
  g += `<text x="${(L + W - R) / 2}" y="${Hh - 4}" class="axis" text-anchor="middle">予測 points</text><text x="12" y="${(T + Hh - B) / 2}" class="axis" text-anchor="middle" transform="rotate(-90 12 ${(T + Hh - B) / 2})">24時間後の実際の points</text>`;
  return `<svg viewBox="0 0 ${W} ${Hh}" role="img" class="scatter">${g}</svg>`;
}

function accuracyTable(rows) {
  const buckets = [[0, 10], [10, 50], [50, 150], [150, 400], [400, Infinity]];
  const body = buckets.map(([lo, hi]) => {
    const b = rows.filter((r) => r.predicted >= lo && r.predicted < hi);
    const mean = b.length ? b.reduce((a, r) => a + r.final_points, 0) / b.length : null;
    const front = b.length ? b.filter((r) => r.final_points >= 100).length / b.length : null;
    return `<tr><td>${lo}〜${hi === Infinity ? '' : hi - 1}</td><td class="num">${fmt(b.length)}</td><td class="num">${fmt(mean, 1)}</td><td class="num">${front === null ? '-' : `${fmt(front * 100, 0)}%`}</td></tr>`;
  }).join('');
  return `<table><thead><tr><th>予測 points</th><th class="num">件数</th><th class="num">実際の平均</th><th class="num">100 points 以上</th></tr></thead><tbody>${body}</tbody></table>`;
}

function spearman(rows) {
  if (rows.length < 3) return null;
  const rank = (arr) => {
    const idx = arr.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
    const r = new Array(arr.length);
    for (let i = 0; i < idx.length;) {
      let j = i;
      while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
      for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2;
      i = j + 1;
    }
    return r;
  };
  const a = rank(rows.map((r) => r.predicted)), b = rank(rows.map((r) => r.final_points));
  const n = rows.length, ma = a.reduce((x, y) => x + y) / n, mb = b.reduce((x, y) => x + y) / n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) { num += (a[i] - ma) * (b[i] - mb); da += (a[i] - ma) ** 2; db += (b[i] - mb) ** 2; }
  return da && db ? num / Math.sqrt(da * db) : null;
}

// ------------------------------------------------------------------ page
function badge(s, text) {
  return `<span class="badge ${s}"><b aria-hidden="true">${STATUS[s].icon}</b>${esc(text ?? STATUS[s].label)}</span>`;
}

export async function statusPage(env) {
  const lim = (v, d) => (Number.isFinite(Number(v)) && v !== undefined && v !== '' ? Number(v) : d);
  const maxPerDay = lim(env.MAX_POSTS_PER_DAY, 5);
  const zennMax = lim(env.ZENN_MAX_POSTS_PER_DAY, 2);
  const videoMax = lim(env.YOUTUBE_MAX_PER_DAY, 2);
  const now = Math.floor(Date.now() / 1000);
  const d = await load(env, now);
  const gh = await githubRuns(env).catch((e) => ({ error: e.message }));
  const checks = health(d, now);

  // hourly buckets (JST)
  const hours = [];
  const firstHour = Math.floor((now - 23 * H) / H) * H;
  for (let i = 0; i < 24; i++) {
    const start = firstHour + i * H;
    hours.push({ start, label: new Date((start + 9 * H) * 1000).getUTCHours(), ok: 0, failed: 0, predicted: 0, predict_failed: 0, fetched: 0 });
  }
  for (const r of d.runs) {
    const h = hours[Math.floor((r.started_at - firstHour) / H)];
    if (!h) continue;
    if (r.ok) h.ok++; else h.failed++;
    h.predicted += r.predicted || 0;
    h.predict_failed += r.predict_failed || 0;
    h.fetched += r.fetched || 0;
  }
  const runs24 = d.runs.length;
  const fetched24 = d.runs.reduce((a, r) => a + (r.fetched || 0), 0);
  const predicted24 = d.runs.reduce((a, r) => a + (r.predicted || 0), 0);
  const lastRun = d.lastRuns[0];
  const todayMap = Object.fromEntries(d.today.map((t) => [t.p, t.n]));

  const acc = d.accuracy.filter((r) => r.predicted !== null);
  const mae = acc.length ? acc.reduce((a, r) => a + Math.abs(r.predicted - r.final_points), 0) / acc.length : null;
  const rho = spearman(acc);
  const overall = checks.some((c) => c.s === 'critical') ? 'critical' : checks.some((c) => c.s === 'warning') ? 'warning' : checks.every((c) => c.s === 'unknown') ? 'unknown' : 'good';

  const tiles = [
    ['最後のクロール', lastRun ? ago(lastRun.started_at, now) : '-', lastRun ? `${jst(lastRun.started_at)} JST・${lastRun.ok ? '成功' : '失敗'}` : ''],
    ['24時間の実行回数', fmt(runs24), '目安は 1,440 回（毎分）'],
    ['24時間でダウンロードした item', fmt(fetched24), `新着の詳細を取得した件数`],
    ['24時間で予測した item', fmt(predicted24), `失敗 ${fmt(d.runs.reduce((a, r) => a + (r.predict_failed || 0), 0))} 件`],
    ['今日の投稿（Qiita）', `${fmt(todayMap.qiita || 0)} / ${maxPerDay}`, 'JST 0時リセット'],
    ['24時間の投稿（Zenn）', `${fmt(d.zenn24)} / ${zennMax}`, '直近24時間で数える（Zenn の公開上限）'],
    ['今日の投稿（note）', `${fmt(todayMap.note || 0)} / ${maxPerDay}`, 'JST 0時リセット'],
    ['今日の動画（YouTube）', `${fmt(d.videosToday || 0)} / ${videoMax}`, 'もっとも重要な item だけ'],
  ];

  const postRows = d.posts.map((p) => {
    const url = p.post_url || p.qiita_url;
    const s = p.status === 'posted' ? 'good' : p.status === 'failed' ? 'critical' : 'warning';
    const label = p.status === 'posted' ? (p.privacy && p.privacy !== 'public' ? `投稿済み（${p.privacy === 'private' ? '非公開' : '限定公開'}）` : '投稿済み') : p.status === 'failed' ? '失敗' : '作成中';
    const link = url && /^https:\/\//.test(url) ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(p.title)}</a>` : esc(p.title);
    return `<tr><td>${badge(s, label)}</td><td>${esc(PLATFORM_NAME[p.platform] || p.platform || '-')}</td><td>${link}<div class="sub"><a href="https://news.ycombinator.com/item?id=${p.id}" target="_blank" rel="noopener">HN</a>${p.error ? `・<span class="err">${esc(p.error.slice(0, 300))}</span>` : ''}</div></td><td class="num">${jst(p.posted_at || p.points_at)}</td></tr>`;
  }).join('') || '<tr><td colspan="4" class="empty">まだ投稿はありません</td></tr>';

  const itemRows = d.recent.map((r) => `<tr><td class="num">${jst(r.hn_time)}</td><td><a href="https://news.ycombinator.com/item?id=${r.id}" target="_blank" rel="noopener">${esc(r.title)}</a></td><td class="num">${fmt(r.predicted)}</td><td class="num">${r.front_prob === null ? '-' : `${fmt(r.front_prob * 100)}%`}</td><td class="num">${fmt(r.points)}</td><td class="num">${fmt(r.final_points)}</td><td>${esc({ new: '候補', posted: '投稿済み', failed: '失敗', generating: '作成中' }[r.status] || r.status)}${r.platform ? `（${esc(PLATFORM_NAME[r.platform] || r.platform)}）` : ''}</td></tr>`).join('')
    || '<tr><td colspan="7" class="empty">まだ item がありません</td></tr>';

  const ghRows = Array.isArray(gh)
    ? gh.map((r) => {
      const s = r.status !== 'completed' ? 'warning' : r.conclusion === 'success' ? 'good' : r.conclusion === 'cancelled' || r.conclusion === 'skipped' ? 'unknown' : 'critical';
      const label = r.status !== 'completed' ? '実行中' : { success: '成功', failure: '失敗', cancelled: '取消', skipped: 'スキップ' }[r.conclusion] || r.conclusion;
      return `<tr><td>${badge(s, label)}</td><td><a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.name)}</a></td><td>${esc(r.event)}</td><td class="num">${jst(r.created)}</td><td class="num">${fmt(r.updated - r.created)}秒</td></tr>`;
    }).join('')
    : `<tr><td colspan="5" class="empty">${esc(gh?.error || 'GH_DISPATCH_TOKEN が未設定のため取得できません')}</td></tr>`;

  const lastErr = d.lastErrorRun ? `<details class="card"><summary>最後のクロール失敗（${jst(d.lastErrorRun.started_at)} JST）</summary><pre>${esc(d.lastErrorRun.error)}</pre></details>` : '';

  return `<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="300"><title>hn-qiita ステータス</title>
<style>
.viz-root{color-scheme:light;--surface-0:#f6f6f6;--surface-1:#ffffff;--border:#e3e3e3;--text-primary:#191919;--text-secondary:#666666;--grid:#ececec;
  --series-1:#257de0;--status-good:#0aac23;--status-warning:#fbb315;--status-critical:#dc3c3d;--unknown:#9c9c9c;--link:#1b64be}
@media (prefers-color-scheme:dark){.viz-root{color-scheme:dark;--surface-0:#111111;--surface-1:#191919;--border:#2c2c2c;--text-primary:#efefef;--text-secondary:#9c9c9c;--grid:#2a2a2a;--series-1:#338ced;--link:#6aabf1}}
*{box-sizing:border-box}body{margin:0}
.viz-root{background:var(--surface-0);color:var(--text-primary);font:14px/1.6 system-ui,-apple-system,"Segoe UI","Hiragino Sans","Noto Sans JP",sans-serif;min-height:100vh;padding:24px}
main{max-width:1180px;margin:0 auto}
h1{font-size:22px;margin:0 0 4px}h2{font-size:16px;margin:0 0 12px}
.sub,.muted{color:var(--text-secondary);font-size:12px}
a{color:var(--link)}
.grid-2{display:grid;grid-template-columns:repeat(auto-fit,minmax(340px,1fr));gap:16px}
.card{background:var(--surface-1);border:1px solid var(--border);border-radius:10px;padding:16px;margin-bottom:16px;overflow:auto}
.checks{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:12px}
.check{background:var(--surface-1);border:1px solid var(--border);border-radius:10px;padding:12px 14px}
.check .name{font-weight:600;margin-bottom:6px}
.badge{display:inline-flex;align-items:center;gap:6px;font-size:12px;font-weight:600;white-space:nowrap}
.badge b{display:inline-grid;place-items:center;width:18px;height:18px;border-radius:50%;color:#fff;font-size:11px}
.badge.good b{background:var(--status-good)}.badge.warning b{background:var(--status-warning);color:#191919}.badge.critical b{background:var(--status-critical)}.badge.unknown b{background:var(--unknown)}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:12px;margin:16px 0}
.tile{background:var(--surface-1);border:1px solid var(--border);border-radius:10px;padding:12px 14px}
.tile .v{font-size:26px;font-weight:700;font-variant-numeric:tabular-nums;line-height:1.2;margin:4px 0}
svg{width:100%;height:auto;display:block}svg text{font-family:inherit}
.grid{stroke:var(--grid);stroke-width:1}.ref{stroke:var(--text-secondary);stroke-width:1;stroke-dasharray:4 4}
.tick{fill:var(--text-secondary);font-size:11px}.axis{fill:var(--text-secondary);font-size:12px}
.hit{fill:transparent}.hit:hover{fill:var(--text-primary);fill-opacity:.06}
.dot{fill:var(--series-1);fill-opacity:.55;stroke:var(--surface-1);stroke-width:2}.dot:hover{fill-opacity:1}
.scatter{max-width:460px}
.legend{display:flex;gap:16px;font-size:12px;color:var(--text-secondary);margin-bottom:6px}.legend i{display:inline-block;width:10px;height:10px;border-radius:2px;margin-right:6px;vertical-align:-1px}
table{border-collapse:collapse;width:100%;font-size:13px}th,td{padding:6px 8px;border-bottom:1px solid var(--border);text-align:left;vertical-align:top}
th{color:var(--text-secondary);font-weight:600;font-size:12px}.num{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}
.empty{color:var(--text-secondary);text-align:center;padding:16px}.err{color:var(--status-critical);word-break:break-all}
pre{white-space:pre-wrap;word-break:break-all;font-size:12px;color:var(--text-secondary)}
.stats{display:flex;gap:24px;flex-wrap:wrap;margin-bottom:8px}.stats div b{display:block;font-size:20px;font-variant-numeric:tabular-nums}
</style></head>
<body><div class="viz-root"><main>
<header style="display:flex;justify-content:space-between;align-items:flex-end;flex-wrap:wrap;gap:8px;margin-bottom:16px">
  <div><h1>HN → Qiita / Zenn / note ステータス</h1><div class="sub">${jst(now)} JST 時点・5分ごとに更新</div></div>
  <div>${badge(overall, `全体: ${STATUS[overall].label}`)}</div>
</header>

<section class="checks">${checks.map((c) => `<div class="check"><div class="name">${esc(c.name)}</div>${badge(c.s)}<div class="sub">${esc(c.detail)}</div></div>`).join('')}</section>

<section class="tiles">${tiles.map(([k, v, s]) => `<div class="tile"><div class="sub">${esc(k)}</div><div class="v">${esc(v)}</div><div class="sub">${esc(s)}</div></div>`).join('')}</section>

<section class="grid-2">
  <div class="card"><h2>クロールの実行回数（1時間ごと・JST）</h2>
    ${hourlyChart(hours, { series: [{ key: 'ok', name: '成功', color: '--series-1' }, { key: 'failed', name: '失敗', color: '--status-critical' }], ref: 60, refLabel: '目安 60回/時', unit: '回' })}
    <div class="sub">毎分起動されていれば、1時間に約 60 回になります。</div></div>
  <div class="card"><h2>予測した item 数（1時間ごと・JST）</h2>
    ${hourlyChart(hours, { series: [{ key: 'predicted', name: '予測成功', color: '--series-1' }, { key: 'predict_failed', name: '予測失敗', color: '--status-critical' }], unit: '件' })}
    <div class="sub">新着が出るたびに Gemini Decision 1 で予測します。失敗した item は次の実行で再予測します。</div></div>
</section>

<section class="card"><h2>予測の精度（過去14日・投稿から24時間後の points と比較）</h2>
  <div class="stats"><div><span class="sub">比較できた item</span><b>${fmt(acc.length)}</b></div><div><span class="sub">平均絶対誤差</span><b>${fmt(mae, 1)} pt</b></div><div><span class="sub">順位相関（Spearman）</span><b>${rho === null ? '-' : fmt(rho, 2)}</b></div></div>
  ${acc.length ? `<div class="grid-2" style="align-items:start">${scatter(acc)}<div>${accuracyTable(acc)}<p class="sub">投稿先の選定では予測の「順位」を使うので、順位相関が 0 より十分大きければ役に立っています。点にマウスを乗せるとタイトルが出ます。</p></div></div>` : '<p class="empty">投稿から24時間たった item がまだありません（24時間後から表示されます）</p>'}
</section>

<section class="card"><h2>投稿した記事・動画</h2><table><thead><tr><th>状態</th><th>投稿先</th><th>記事</th><th class="num">日時(JST)</th></tr></thead><tbody>${postRows}</tbody></table></section>

<section class="card"><h2>最近の item（予測と points）</h2><table><thead><tr><th class="num">投稿(JST)</th><th>タイトル</th><th class="num">予測</th><th class="num">トップ掲載確率</th><th class="num">現在の points</th><th class="num">24h後</th><th>状態</th></tr></thead><tbody>${itemRows}</tbody></table>
  <p class="sub">「現在の points」は候補として再取得したときの値です。</p></section>

<section class="card"><h2>GitHub Actions の実行</h2><table><thead><tr><th>結果</th><th>ワークフロー</th><th>トリガー</th><th class="num">開始(JST)</th><th class="num">所要</th></tr></thead><tbody>${ghRows}</tbody></table></section>
${lastErr}
<p class="sub">JSON: <a href="/api/status">/api/status</a></p>
</main></div></body></html>`;
}

export async function statusJson(env) {
  const now = Math.floor(Date.now() / 1000);
  const d = await load(env, now);
  return { now, health: health(d, now), last_runs: d.lastRuns.slice(0, 10), dispatch: d.dispatch, today: d.today, posts: d.posts.slice(0, 10) };
}
