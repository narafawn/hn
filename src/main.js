// Entry point.
//   node src/main.js crawl                  crawl /newest, predict points, store in D1, pick a story + platform
//   node src/main.js publish <id> [platform] generate the article with the Antigravity agent and post it
//                                           to Qiita (default), Zenn or note
//   node src/main.js setup          create D1/KV, apply schema, write worker/wrangler.toml
//   node src/main.js lint <file>    autofix + lint + render-check a markdown file
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { config, jstDayStart, jstHour } from './config.js';
import { setup, sql } from './cloudflare.js';
import { item, newestIds, pool, topIds, user } from './hn.js';
import { predict } from './predict.js';
import { eyecatchLine, generateArticle, startEyecatch } from './article.js';
import { cleanupEnvironments, getImageBatch } from './gemini.js';
import { postItem, prependToItem } from './qiita.js';
import { publishZenn, zennLive, zennRetryPush, zennSlug } from './zenn.js';
import { publishNote } from './note.js';
import { autofix, lint, renderCheck } from './lint.js';
import { guardPost } from './guard.js';
import { scoreOf } from './score.js';
import { adjustPrediction } from './prior.js';
import { generateVideo } from './video.js';
import { setThumbnail, uploadVideo, videoStatus } from './youtube.js';

const now = () => Math.floor(Date.now() / 1000);

function output(name, value) {
  console.log(`output ${name}=${value}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

function summary(md) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
}

async function crawl() {
  const stats = { started_at: now(), ok: 0 };
  const runId = (await sql('INSERT INTO runs (started_at) VALUES (?) RETURNING id', [stats.started_at]))[0]?.id;
  try {
    await crawlSteps(stats);
    stats.ok = 1;
  } catch (e) {
    stats.error = String(e.stack || e.message).slice(0, 2000);
    throw e;
  } finally {
    const cols = ['finished_at', 'ok', 'newest', 'unseen', 'fetched', 'fetch_failed', 'predicted', 'predict_failed', 'fallback_used', 'skipped', 'selected_id', 'platform', 'error'];
    stats.finished_at = now();
    await sql(`UPDATE runs SET ${cols.map((c) => `${c}=?`).join(', ')} WHERE id=?`, [...cols.map((c) => stats[c] ?? null), runId])
      .catch((e) => console.warn(`run log: ${e.message}`));
    // Keep two weeks of run history.
    await sql('DELETE FROM runs WHERE started_at < ?', [now() - 14 * 86400]).catch(() => {});
  }
}

async function crawlSteps(stats) {
  // 1. newest stories not yet in D1
  const ids = await newestIds(config.scanNewest);
  const known = new Set((await sql(`SELECT id FROM items WHERE id IN (${ids.map(() => '?').join(',')})`, ids)).map((r) => r.id));
  const fresh = ids.filter((id) => !known.has(id));
  console.log(`newest=${ids.length} unseen=${fresh.length}`);

  const results = await pool(fresh, 10, item);
  const fetched = results.filter((s) => s && !s.error);
  Object.assign(stats, { newest: ids.length, unseen: fresh.length, fetched: fetched.length, fetch_failed: fresh.length - fetched.length });
  const t = now();
  const toPredict = [];
  let skipped = 0;
  for (const s of fetched) {
    const ok = s.type === 'story' && !s.dead && !s.deleted && s.title && t - s.time <= config.maxAgeToPredictMin * 60;
    if (ok && toPredict.length < config.maxPredictPerRun) toPredict.push(s);
    else if (!ok) {
      skipped++;
      await sql('INSERT OR IGNORE INTO items (id, title, url, by, hn_time, status, created_at) VALUES (?,?,?,?,?,?,?)',
        [s.id, s.title || '', s.url || null, s.by || null, s.time || t, 'skipped', t]);
    }
  }
  stats.skipped = skipped;

  // 2. predict points
  stats.predicted = 0;
  stats.predict_failed = 0;
  stats.fallback_used = 0;
  if (toPredict.length) {
    const authors = await pool(toPredict, 10, (s) => user(s.by));
    const preds = await predict(toPredict.map((story, i) => ({ story, author: authors[i]?.error ? null : authors[i] })));
    await pool(toPredict, 5, async (s, i) => {
      const p = preds[i];
      if (!p || p.error) {
        stats.predict_failed++;
        return; // retried next run
      }
      const adjusted = adjustPrediction(p.predicted, s);
      await sql(`INSERT OR IGNORE INTO items (id, title, url, by, hn_time, predicted, predicted_raw, front_prob, probs, model, points, points_at, status, created_at)
                 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [s.id, s.title, s.url || null, s.by, s.time, Math.round(adjusted * 10) / 10, Math.round(p.predicted * 10) / 10, p.front, p.probs ? JSON.stringify(p.probs) : null, p.model, s.score ?? 1, t, 'new', t]);
      stats.predicted++;
      if (p.model === config.fallbackModel) stats.fallback_used++;
      console.log(`predicted ${s.id} ${Math.round(adjusted)}pt (model ${Math.round(p.predicted)}) front=${(p.front * 100).toFixed(0)}% "${s.title}"`);
    });
  }

  // 3. record the points ~24h after submission, to measure prediction accuracy
  await recordFinalPoints().catch((e) => console.warn(`final points: ${e.message}`));

  // 4a. Zenn articles held back by Zenn's rate limit: record them once live, retry once a day
  await cleanupEnvironmentsOnce().catch((e) => console.warn(`environment cleanup: ${e.message.slice(0, 200)}`));
  if (config.platforms.includes('zenn') && new Date().getUTCMinutes() % 10 === 3) await zennMaintenance().catch((e) => console.warn(`zenn: ${e.message}`));

  // 4. attach eyecatch images whose batch finished after the article was posted
  await attachPendingEyecatches().catch((e) => console.warn(`eyecatch attach: ${e.message}`));

  // 5. choose what to publish
  const { article: picked, video } = await select();
  stats.selected_id = picked?.id ?? null;
  stats.platform = picked?.platform ?? null;
  output('publish_id', picked?.id || '');
  output('platform', picked?.platform || '');
  output('video_id', video?.id || '');
}

/**
 * One-off (approved 2026-12-10): delete agent environments idle for 3 h+ on every key, to free the
 * environment storage that leftover environments filled. Runs once; the meta key records that it ran.
 * New environments are deleted right after use (src/article.js, src/video.js).
 */
async function cleanupEnvironmentsOnce() {
  const KEY = 'once:cleanup-environments-2026-12-10';
  const [done] = await sql('SELECT value FROM meta WHERE key=?', [KEY]);
  if (done) return;
  await sql('INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?)', [KEY, 'running', now()]); // claim first: runs once
  const r = await cleanupEnvironments({ idleHours: 3 });
  const msg = `deleted ${r.deleted} (${(r.bytes / 1e6).toFixed(0)} MB), kept ${r.kept}, failed ${r.failed}`;
  console.log(`agent environments: ${msg}`);
  await sql('UPDATE meta SET value=?, updated_at=? WHERE key=?', [msg, now(), KEY]);
}

async function zennMaintenance() {
  const pending = await sql(`SELECT id FROM items WHERE ${ZENN_PENDING}`);
  if (!pending.length) return;
  const still = [];
  for (const r of pending) {
    const url = await zennLive(zennSlug(r.id));
    if (url) {
      await sql('UPDATE items SET post_url=?, error=NULL WHERE id=?', [url, r.id]);
      console.log(`zenn: ${r.id} is live: ${url}`);
    } else still.push(r.id);
  }
  if (!still.length) return;
  const [m] = await sql("SELECT value FROM meta WHERE key='zenn_retry'");
  if (m && now() - Number(m.value) < 24 * 3600) return;
  await zennRetryPush(still.map((id) => `articles/${zennSlug(id)}.md`));
  await sql("INSERT INTO meta (key, value, updated_at) VALUES ('zenn_retry', ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at", [String(now()), now()]);
  console.log(`zenn: pushed an empty commit so Zenn retries ${still.length} held-back article(s)`);
}

async function recordFinalPoints() {
  const t = now();
  const rows = await sql(`SELECT id FROM items WHERE final_points IS NULL AND predicted IS NOT NULL
                          AND hn_time < ? AND hn_time > ? ORDER BY hn_time LIMIT 40`, [t - 24 * 3600, t - 72 * 3600]);
  const live = await pool(rows, 10, (r) => item(r.id));
  await pool(rows, 5, async (r, i) => {
    const s = live[i];
    if (!s || s.error) return;
    await sql('UPDATE items SET final_points=?, final_at=? WHERE id=?', [s.dead || s.deleted ? 0 : s.score || 0, t, r.id]);
  });
  if (rows.length) console.log(`final points recorded for ${rows.length} item(s)`);
}

const PLATFORM_LIMITS = {
  qiita: { max: config.maxPostsPerDay },
  zenn: { max: config.zennMaxPostsPerDay },
  note: { max: config.noteMaxPostsPerDay },
};

/** Normalized URL used to avoid publishing the same news twice (e.g. resubmissions, Qiita vs Zenn). */
function urlKey(url) {
  if (!url) return null;
  try {
    const u = new URL(url);
    return (u.hostname.replace(/^www\./, '') + u.pathname.replace(/\/+$/, '')).toLowerCase();
  } catch {
    return null;
  }
}

/** Platforms that may publish now (daily limit, gap since the last post), fewest posts today first. */
const ZENN_PENDING = "platform='zenn' AND status='posted' AND error LIKE '%not on Zenn%'";

async function openPlatforms(dayStart) {
  // Zenn counts a rolling 24h window (its own rate limit); the others count the JST day.
  const counts = await sql(`SELECT COALESCE(platform,'qiita') AS p, COUNT(*) AS n FROM items
                            WHERE (status='posted' AND posted_at >= CASE WHEN platform='zenn' THEN ? ELSE ? END) OR status='generating' GROUP BY 1`,
  [now() - 24 * 3600, dayStart]);
  const count = Object.fromEntries(counts.map((r) => [r.p, r.n]));
  const [{ n: zennPending } = { n: 0 }] = await sql(`SELECT COUNT(*) AS n FROM items WHERE ${ZENN_PENDING}`);
  const blocks = Object.fromEntries((await sql("SELECT key, value FROM meta WHERE key LIKE 'block:%'")).map((r) => [r.key.slice(6), Number(r.value)]));
  const lastRows = await sql("SELECT COALESCE(platform,'qiita') AS p, MAX(posted_at) AS t FROM items WHERE status='posted' GROUP BY 1");
  const last = Object.fromEntries(lastRows.map((r) => [r.p, r.t || 0]));
  const res = [];
  for (const platform of config.platforms) {
    const lim = PLATFORM_LIMITS[platform];
    if (!lim) continue;
    const n = count[platform] || 0;
    if (n >= lim.max) continue;
    if (now() - (last[platform] || 0) < config.minPostGapMin * 60) continue;
    if ((blocks[platform] || 0) > now()) continue; // the platform's own check said "limit reached"
    if (platform === 'zenn' && zennPending) continue; // one article waiting for Zenn at a time
    res.push({ platform, n });
  }
  console.log(`platforms open: ${res.map((r) => `${r.platform}(${r.n} today)`).join(' ') || 'none (daily limit or gap)'}`);
  return res.sort((x, y) => x.n - y.n);
}

const AGENT_PAUSE_MIN = 30;
async function blockAgent() {
  await sql("INSERT INTO meta (key, value, updated_at) VALUES ('block:agent', ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
    [String(now() + AGENT_PAUSE_MIN * 60), now()]).catch(() => {});
}

async function select() {
  const t = now();
  // Recover items stuck in "generating" (cancelled jobs etc.)
  await sql("UPDATE items SET status='failed', attempts=99, failed_at=?, error='stale generating (job died; not retried automatically to avoid a double post)' WHERE status='generating' AND points_at < ?", [t, t - 90 * 60]);
  await sql("UPDATE videos SET status='failed', error='stale generating (job died; not retried automatically to avoid a double upload)' WHERE status='generating' AND claimed_at < ?", [t - (config.videoTimeoutMin + 60) * 60]).catch(() => {});

  const hour = jstHour();
  const [from, to] = config.activeHours;
  if (hour < from || hour >= to) return console.log(`outside posting hours ${from}-${to} JST`), {};

  const scored = await candidates(t);
  const [agentBlock] = await sql("SELECT value FROM meta WHERE key='block:agent'");
  if (Number(agentBlock?.value || 0) > t) return console.log(`agent service failing; no new article/video until ${new Date(Number(agentBlock.value) * 1000).toISOString()}`), {};
  const article = await pickArticle(scored, t);
  const video = config.youtubeOauth ? await pickVideo(scored, t).catch((e) => (console.warn(`video selection: ${e.message}`), null)) : null;
  return { article, video };
}

/** Live-scored stories: the HN front page (rising now, whatever was predicted) + the best predictions. */
async function candidates(t) {
  // predicted >= 30 (a literal: it must match the partial index idx_items_hot) keeps this query to ~150 rows
  // instead of every story of the window, every minute. A prediction needs >= minScore (300) to be chosen.
  const top = await topIds(config.watchTop).catch((e) => (console.warn(`topstories: ${e.message}`), []));
  const predictedRows = await sql(`SELECT id FROM items INDEXED BY idx_items_hot WHERE predicted >= 30 AND status IN ('new','failed') AND attempts < ? AND hn_time >= ?
                                   ORDER BY predicted DESC LIMIT 30`, [config.maxAttempts, t - config.candidateWindowHours * 3600]);
  const ids = [...new Set([...top, ...predictedRows.map((r) => r.id)])];
  const rowsById = new Map();
  for (let i = 0; i < ids.length; i += 90) {
    const part = ids.slice(i, i + 90);
    for (const r of await sql(`SELECT * FROM items WHERE id IN (${part.map(() => '?').join(',')})`, part)) rowsById.set(r.id, r);
  }
  const live = await pool(ids, 10, (id) => item(id));
  const scored = [];
  const snapshot = new Date().getUTCMinutes() % 10 === 0; // write points to D1 every 10 min (D1 write quota)
  await pool(ids, 5, async (id, i) => {
    const s = live[i];
    if (!s || s.error || s.dead || s.deleted || s.type !== 'story' || !s.title) return;
    if (t - s.time > config.candidateWindowHours * 3600) return;
    let r = rowsById.get(id);
    if (!r) { // on the front page but never predicted (e.g. older than the prediction window when first seen)
      await sql('INSERT OR IGNORE INTO items (id, title, url, by, hn_time, points, points_at, status, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
        [id, s.title, s.url || null, s.by || null, s.time, s.score || 0, t, 'new', t]);
      r = { id, title: s.title, url: s.url || null, hn_time: s.time, predicted: null, status: 'new', attempts: 0 };
    } else if (r.status === 'skipped') {
      await sql("UPDATE items SET status='new' WHERE id=? AND status='skipped'", [id]);
      r.status = 'new';
    }
    const ageH = (t - s.time) / 3600;
    const score = scoreOf({ points: s.score || 0, comments: s.descendants || 0, ageH, predicted: r.predicted || 0 });
    scored.push({ ...r, url: r.url || s.url || null, points: s.score || 0, comments: s.descendants || 0, ageH, score });
    if (snapshot && ['new', 'failed'].includes(r.status)) await sql("UPDATE items SET points=?, points_at=? WHERE id=? AND status IN ('new','failed')", [s.score || 0, t, id]);
  });
  scored.sort((a, b) => b.score - a.score);
  console.table(scored.slice(0, 10).map((r) => ({ id: r.id, score: Math.round(r.score), points: r.points, comments: r.comments, ageH: r.ageH.toFixed(1), status: r.status, title: r.title.slice(0, 50) })));
  return scored;
}

async function pickArticle(scored, t) {
  // One article at a time: the publish jobs run one by one anyway, and GitHub cancels a queued
  // job when a newer one is queued, which would leave the claimed story stuck.
  const busy = await sql("SELECT id, platform FROM items WHERE status='generating' LIMIT 1");
  if (busy.length) return console.log(`article ${busy[0].id} (${busy[0].platform}) is still being written; not selecting another`), null;
  const platforms = await openPlatforms(jstDayStart());
  if (!platforms.length) return null;

  // Same news already published (or being written) on any platform -> skip.
  const done = new Set((await sql("SELECT url FROM items WHERE status IN ('posted','generating') AND url IS NOT NULL AND hn_time >= ?", [t - 14 * 86400]))
    .map((r) => urlKey(r.url)).filter(Boolean));
  const best = scored.find((r) => ['new', 'failed'].includes(r.status) && r.attempts < config.maxAttempts && !done.has(urlKey(r.url)));
  if (!best || best.score < config.minScore) return console.log('article: no candidate above MIN_SCORE'), null;
  const target = platforms[0];

  // One story -> one platform: the claim makes sure it is never written for the other one.
  const claimed = await sql("UPDATE items SET status='generating', platform=?, attempts=attempts+1, points_at=? WHERE id=? AND status IN ('new','failed') RETURNING id",
    [target.platform, t, best.id]);
  if (!claimed.length) return null;
  console.log(`selected ${best.id} for ${target.platform} (score ${Math.round(best.score)}, points ${best.points}) "${best.title}"`);
  summary(`Selected [${best.title}](https://news.ycombinator.com/item?id=${best.id}) for ${target.platform}, score=${Math.round(best.score)}`);
  return { id: best.id, platform: target.platform };
}

/** YouTube: only the most important stories, at most YOUTUBE_MAX_PER_DAY, one video at a time. */
async function pickVideo(scored, t) {
  const busy = await sql("SELECT id FROM videos WHERE status='generating' LIMIT 1");
  if (busy.length) return console.log(`video ${busy[0].id} is still being made`), null;
  const [{ n } = { n: 0 }] = await sql("SELECT COUNT(*) AS n FROM videos WHERE status='posted' AND posted_at >= ?", [jstDayStart()]);
  if (n >= config.youtubeMaxPerDay) return console.log(`video: daily limit reached (${n}/${config.youtubeMaxPerDay})`), null;
  const [{ last } = {}] = await sql("SELECT MAX(posted_at) AS last FROM videos WHERE status='posted'");
  if (last && t - last < config.youtubeGapMin * 60) return null;

  const tried = new Set((await sql('SELECT id FROM videos')).map((r) => r.id));
  const doneUrls = new Set((await sql('SELECT url FROM videos WHERE url IS NOT NULL AND claimed_at >= ?', [t - 14 * 86400])).map((r) => urlKey(r.url)).filter(Boolean));
  const best = scored.find((r) => !tried.has(r.id) && !doneUrls.has(urlKey(r.url)));
  if (!best || best.score < config.youtubeMinScore) return null;
  const claimed = await sql(`INSERT INTO videos (id, title, url, status, attempts, score, claimed_at) VALUES (?,?,?,'generating',1,?,?)
                             ON CONFLICT(id) DO NOTHING RETURNING id`, [best.id, best.title, best.url, best.score, t]);
  if (!claimed.length) return null;
  console.log(`selected ${best.id} for YouTube (score ${Math.round(best.score)}) "${best.title}"`);
  summary(`Selected [${best.title}](https://news.ycombinator.com/item?id=${best.id}) for YouTube, score=${Math.round(best.score)}`);
  return { id: best.id };
}

async function attachPendingEyecatches() {
  const rows = await sql("SELECT id, qiita_id, eyecatch_batch FROM items WHERE eyecatch_batch IS NOT NULL AND status='posted' AND qiita_id IS NOT NULL AND posted_at >= ?", [now() - 3 * 86400]);
  for (const r of rows) {
    const b = await getImageBatch(r.eyecatch_batch);
    if (b.state === 'pending') continue;
    if (b.state === 'done') {
      await prependToItem(r.qiita_id, await eyecatchLine(r.id, b.image));
      console.log(`eyecatch attached to qiita item ${r.qiita_id}`);
    } else {
      console.warn(`eyecatch batch for ${r.id} failed: ${b.error}`);
    }
    await sql('UPDATE items SET eyecatch_batch=NULL WHERE id=?', [r.id]);
  }
}

/** Record a successful post; retried hard because losing this record could lead to a re-post. */
async function recordPosted(statement, params) {
  for (let i = 0; ; i++) {
    try { return await sql(statement, params); } catch (e) {
      if (i >= 5) throw e;
      await new Promise((r) => setTimeout(r, 3000 * 2 ** i));
    }
  }
}

async function publish(id, platform = 'qiita') {
  if (!id) throw new Error('usage: publish <hn id> [qiita|zenn]');
  const story = await item(id);
  let posting = false;
  try {
    const [row] = await sql('SELECT status, platform FROM items WHERE id=?', [id]);
    if (row?.status === 'posted') throw new Error(`${id} is already posted on ${row.platform}`);
    if (row?.platform && row.platform !== platform) throw new Error(`${id} is reserved for ${row.platform}`);
    if (!config.dryRun) await guardPost(platform, id); // before spending tokens on the article
    // Submitted first so the (cheap, asynchronous) image batch runs while the agent writes.
    const eyecatchBatch = await startEyecatch(story);
    const article = await generateArticle(story, { eyecatchBatch, platform });
    mkdirSync('out', { recursive: true });
    writeFileSync(`out/${id}-${platform}.md`, `# ${article.title}\n\n${article.emoji} tags: ${article.tags.join(', ')}\n\n${article.body}`);
    if (config.dryRun) {
      console.log('DRY_RUN: not posting');
      await sql("UPDATE items SET status='new', platform=NULL, error='dry run' WHERE id=?", [id]);
      return;
    }
    await guardPost(platform, id); // again: something may have been posted meanwhile
    // From here on a failure may mean the article is online anyway: never retry automatically.
    posting = true;
    let url;
    if (platform === 'note') {
      ({ url } = await publishNote(article));
      await recordPosted("UPDATE items SET status='posted', post_url=?, posted_at=?, error=NULL WHERE id=?", [url, now(), id]);
    } else if (platform === 'zenn') {
      const z = await publishZenn(id, article);
      url = z.url;
      await recordPosted("UPDATE items SET status='posted', post_url=?, posted_at=?, error=? WHERE id=?", [url, now(), z.warning || null, id]);
      if (z.warning) console.warn(`::warning::${z.warning}`);
    } else {
      const posted = await postItem(article);
      url = posted.url;
      console.log(`qiita account: ${posted.user?.id} (chosen from ${config.qiitaTokens.length} token(s))`);
      await recordPosted("UPDATE items SET status='posted', qiita_id=?, qiita_url=?, post_url=?, posted_at=?, error=NULL, eyecatch_batch=? WHERE id=?",
        [posted.id, posted.url, posted.url, now(), article.pendingEyecatch, id]);
      if (article.pendingEyecatch) console.log('eyecatch still generating; it will be added to the article by a later crawl run');
    }
    console.log(`posted to ${platform}: ${url}`);
    summary(`Posted to ${platform}: [${article.title}](${url})`);
  } catch (e) {
    // A note draft already exists: never regenerate this story (it would create a duplicate draft).
    // Also when the post may already be online (posting) or the guard found a duplicate / the limit.
    const noRetry = e.noteDraft || posting || e.guard;
    const msg = String(e.message).slice(0, 2000);
    if (e.agentDown && !posting) {
      // The agent service is down: give the story back and pause article/video jobs for a while.
      await sql("UPDATE items SET status='new', platform=NULL, attempts=MAX(attempts-1,0), error=? WHERE id=?", [msg, id]).catch(() => {});
      await blockAgent();
      return console.warn(`::warning::not posted, agent service unavailable (paused ${AGENT_PAUSE_MIN} min): ${msg}`);
    }
    if (e.guard && !e.duplicate) {
      // Limit reached on the platform itself: give the story back, and stop choosing this platform
      // for a while (otherwise the same story is picked again every minute).
      await sql("UPDATE items SET status='new', platform=NULL, attempts=MAX(attempts-1,0), error=? WHERE id=?", [msg, id]).catch(() => {});
      const until = platform === 'zenn' ? now() + 3 * 3600 : jstDayStart() + 86400;
      await sql("INSERT INTO meta (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
        [`block:${platform}`, String(until), now()]).catch(() => {});
    } else if (e.duplicate) {
      await sql("UPDATE items SET status='posted', error=?, attempts=99 WHERE id=?", [msg, id]).catch(() => {});
    } else {
      await sql(`UPDATE items SET status='failed', failed_at=${now()}, error=?${noRetry ? ', attempts=99' : ''}${e.noteDraft ? ', post_url=?' : ''} WHERE id=?`,
        e.noteDraft ? [msg, e.noteDraft.url, id] : [msg, id]).catch(() => {});
    }
    if (e.guard) return console.warn(`::warning::not posted: ${msg}`); // a safety stop, not a failure
    throw e;
  }
}

async function publishVideo(id) {
  if (!id) throw new Error('usage: video <hn id>');
  const [row] = await sql('SELECT status FROM videos WHERE id=?', [id]);
  if (row?.status === 'posted') throw new Error(`${id} is already on YouTube`);
  const story = await item(id);
  let posting = false;
  try {
    if (!config.dryRun) await guardPost('youtube', id); // before spending hours of agent time
    const v = await generateVideo(story);
    mkdirSync('out', { recursive: true });
    writeFileSync(`out/${id}-youtube.json`, JSON.stringify({ title: v.title, description: v.description, tags: v.tags }, null, 2));
    if (v.thumbnail) writeFileSync(`out/${id}-thumbnail.${v.thumbnail.mimeType === 'image/jpeg' ? 'jpg' : 'png'}`, v.thumbnail.bytes);
    writeFileSync(`out/${id}-video.mp4`, v.video);
    if (config.dryRun) {
      console.log('DRY_RUN: not uploading');
      await sql('DELETE FROM videos WHERE id=?', [id]);
      return;
    }
    await guardPost('youtube', id);
    posting = true;
    const up = await uploadVideo(v.video, v);
    await recordPosted("UPDATE videos SET status='posted', video_id=?, video_url=?, privacy=?, posted_at=?, error=NULL WHERE id=?", [up.id, up.url, up.privacy, now(), id]);
    console.log(`uploaded to YouTube: ${up.url} (${up.privacy})`);
    summary(`YouTube: [${v.title}](${up.url})`);
    if (v.thumbnail) await setThumbnail(up.id, v.thumbnail.bytes, v.thumbnail.mimeType).catch((e) => console.warn(`thumbnail not set: ${e.message.slice(0, 300)}`));
    // Uploads from an unverified API project are locked to private by YouTube.
    await new Promise((r) => setTimeout(r, 15_000));
    const st = await videoStatus(up.id).catch(() => null);
    if (st && st.status.privacyStatus !== config.youtubePrivacy) {
      const msg = `YouTube set the video to ${st.status.privacyStatus} (requested ${config.youtubePrivacy}); uploads from an unverified Google Cloud project are locked to private until the project passes YouTube's API audit`;
      console.warn(msg);
      await sql('UPDATE videos SET privacy=?, error=? WHERE id=?', [st.status.privacyStatus, msg, id]);
    }
  } catch (e) {
    const msg = String(e.message).slice(0, 2000);
    if (e.agentDown && !posting) {
      await sql('DELETE FROM videos WHERE id=? AND status=?', [id, 'generating']).catch(() => {});
      await blockAgent();
      return console.warn(`::warning::no video, agent service unavailable (paused ${AGENT_PAUSE_MIN} min): ${msg}`);
    }
    if (e.guard && !e.duplicate) await sql('DELETE FROM videos WHERE id=? AND status=?', [id, 'generating']).catch(() => {}); // limit: try another day
    else await sql(`UPDATE videos SET status=?, error=? WHERE id=?`, [e.duplicate ? 'posted' : 'failed', posting ? `${msg} (may be uploaded anyway; not retried)` : msg, id]).catch(() => {});
    throw e;
  }
}

function lintFile(file, platform = 'qiita') {
  const md = autofix(readFileSync(file, 'utf8'), platform);
  writeFileSync(file, md);
  const problems = [...lint(md, platform), ...(renderCheck(md, platform)?.problems || [])];
  console.log(problems.length ? `- ${problems.join('\n- ')}` : 'OK');
  process.exitCode = problems.length ? 1 : 0;
}

async function setupCmd() {
  const toml = await setup(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'), process.env.GITHUB_REPOSITORY || 'narafawn/hn');
  writeFileSync(new URL('../worker/wrangler.toml', import.meta.url), toml);
  console.log('wrote worker/wrangler.toml');
}

const [cmd, arg, arg2] = process.argv.slice(2);
const commands = { crawl, setup: setupCmd, publish: () => publish(Number(arg), arg2 || 'qiita'), video: () => publishVideo(Number(arg)), lint: () => lintFile(arg, arg2 || 'qiita') };
if (!commands[cmd]) {
  console.error('usage: node src/main.js crawl | publish <id> [qiita|zenn|note] | video <id> | lint <file> [qiita|zenn|note] | setup');
  process.exit(2);
}
await commands[cmd]();
