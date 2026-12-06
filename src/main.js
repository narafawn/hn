// Entry point.
//   node src/main.js crawl          crawl /newest, predict points, store in D1, pick a story to publish
//   node src/main.js publish <id>   generate the article with the Antigravity agent and post it to Qiita
//   node src/main.js setup          create D1/KV, apply schema, write worker/wrangler.toml
//   node src/main.js lint <file>    autofix + lint + render-check a markdown file
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { config, jstDayStart, jstHour } from './config.js';
import { setup, sql } from './cloudflare.js';
import { item, newestIds, pool, user } from './hn.js';
import { predict } from './predict.js';
import { eyecatchLine, generateArticle, startEyecatch } from './article.js';
import { getImageBatch } from './gemini.js';
import { postItem, prependToItem } from './qiita.js';
import { autofix, lint, renderCheck } from './lint.js';

const now = () => Math.floor(Date.now() / 1000);

function output(name, value) {
  console.log(`output ${name}=${value}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

function summary(md) {
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
}

async function crawl() {
  // 1. newest stories not yet in D1
  const ids = await newestIds(config.scanNewest);
  const known = new Set((await sql(`SELECT id FROM items WHERE id IN (${ids.map(() => '?').join(',')})`, ids)).map((r) => r.id));
  const fresh = ids.filter((id) => !known.has(id));
  console.log(`newest=${ids.length} unseen=${fresh.length}`);

  const fetched = (await pool(fresh, 10, item)).filter((s) => s && !s.error);
  const t = now();
  const toPredict = [];
  for (const s of fetched) {
    const ok = s.type === 'story' && !s.dead && !s.deleted && s.title && t - s.time <= config.maxAgeToPredictMin * 60;
    if (ok && toPredict.length < config.maxPredictPerRun) toPredict.push(s);
    else if (!ok) {
      await sql('INSERT OR IGNORE INTO items (id, title, url, by, hn_time, status, created_at) VALUES (?,?,?,?,?,?,?)',
        [s.id, s.title || '', s.url || null, s.by || null, s.time || t, 'skipped', t]);
    }
  }

  // 2. predict points
  if (toPredict.length) {
    const authors = await pool(toPredict, 10, (s) => user(s.by));
    const preds = await predict(toPredict.map((story, i) => ({ story, author: authors[i]?.error ? null : authors[i] })));
    await pool(toPredict, 5, async (s, i) => {
      const p = preds[i];
      if (!p || p.error) return; // retried next run
      await sql(`INSERT OR IGNORE INTO items (id, title, url, by, hn_time, predicted, front_prob, probs, model, points, points_at, status, created_at)
                 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [s.id, s.title, s.url || null, s.by, s.time, Math.round(p.predicted * 10) / 10, p.front, p.probs ? JSON.stringify(p.probs) : null, p.model, s.score ?? 1, t, 'new', t]);
      console.log(`predicted ${s.id} ${Math.round(p.predicted)}pt front=${(p.front * 100).toFixed(0)}% "${s.title}"`);
    });
  }

  // 3. attach eyecatch images whose batch finished after the article was posted
  await attachPendingEyecatches().catch((e) => console.warn(`eyecatch attach: ${e.message}`));

  // 4. choose what to publish
  const id = await select();
  output('publish_id', id || '');
}

async function select() {
  const t = now();
  // Recover items stuck in "generating" (cancelled jobs etc.)
  await sql("UPDATE items SET status='failed', error='stale generating' WHERE status='generating' AND points_at < ?", [t - 90 * 60]);

  const dayStart = jstDayStart();
  const [{ n: postedToday }] = await sql("SELECT COUNT(*) AS n FROM items WHERE (status='posted' AND posted_at >= ?) OR status='generating'", [dayStart]);
  if (postedToday >= config.maxPostsPerDay) return console.log(`daily limit reached (${postedToday})`);
  const slotsOpen = config.slotHours.filter((h) => h <= jstHour()).length;

  const rows = await sql(`SELECT * FROM items WHERE status IN ('new','failed') AND attempts < ? AND hn_time >= ?
                          ORDER BY MAX(COALESCE(predicted,0), COALESCE(points,0)) DESC LIMIT 30`,
  [config.maxAttempts, t - config.candidateWindowHours * 3600]);
  if (!rows.length) return;

  // Refresh actual points for the candidates.
  const live = await pool(rows, 10, (r) => item(r.id));
  const scored = [];
  await pool(rows, 5, async (r, i) => {
    const s = live[i];
    if (!s || s.error || s.dead || s.deleted) return;
    const ageH = (t - r.hn_time) / 3600;
    // Trust the prediction while the story is young, then the real points.
    const score = Math.max(s.score || 0, (r.predicted || 0) * Math.max(0, 1 - ageH / 4));
    scored.push({ ...r, points: s.score || 0, score });
    await sql('UPDATE items SET points=?, points_at=? WHERE id=? AND status IN (\'new\',\'failed\')', [s.score || 0, t, r.id]);
  });
  scored.sort((a, b) => b.score - a.score);
  console.table(scored.slice(0, 10).map((r) => ({ id: r.id, score: Math.round(r.score), points: r.points, predicted: Math.round(r.predicted || 0), title: r.title.slice(0, 60) })));

  const best = scored[0];
  if (!best || best.score < config.minScore) return console.log('no candidate above MIN_SCORE');
  const instant = best.points >= config.instantPublishPoints;
  if (postedToday >= slotsOpen && !instant) return console.log(`waiting for next slot (posted ${postedToday}, open slots ${slotsOpen})`);

  const claimed = await sql("UPDATE items SET status='generating', attempts=attempts+1, points_at=? WHERE id=? AND status IN ('new','failed') RETURNING id", [t, best.id]);
  if (!claimed.length) return;
  console.log(`selected ${best.id} (score ${Math.round(best.score)}, points ${best.points}) "${best.title}"`);
  summary(`Selected [${best.title}](https://news.ycombinator.com/item?id=${best.id}) score=${Math.round(best.score)}`);
  return best.id;
}

async function attachPendingEyecatches() {
  const rows = await sql("SELECT id, qiita_id, eyecatch_batch FROM items WHERE eyecatch_batch IS NOT NULL AND status='posted' AND posted_at >= ?", [now() - 3 * 86400]);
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

async function publish(id) {
  if (!id) throw new Error('usage: publish <hn id>');
  const story = await item(id);
  try {
    // Submitted first so the (cheap, asynchronous) image batch runs while the agent writes.
    const eyecatchBatch = await startEyecatch(story);
    const article = await generateArticle(story, { eyecatchBatch });
    mkdirSync('out', { recursive: true });
    writeFileSync(`out/${id}.md`, `# ${article.title}\n\ntags: ${article.tags.join(', ')}\n\n${article.body}`);
    if (config.dryRun) {
      console.log('DRY_RUN: not posting');
      await sql("UPDATE items SET status='new', error='dry run' WHERE id=?", [id]);
      return;
    }
    const posted = await postItem(article);
    await sql("UPDATE items SET status='posted', qiita_id=?, qiita_url=?, posted_at=?, error=NULL, eyecatch_batch=? WHERE id=?",
      [posted.id, posted.url, now(), article.pendingEyecatch, id]);
    if (article.pendingEyecatch) console.log('eyecatch still generating; it will be added to the article by a later crawl run');
    console.log(`posted: ${posted.url}`);
    summary(`Posted: [${article.title}](${posted.url})`);
  } catch (e) {
    await sql("UPDATE items SET status='failed', error=? WHERE id=?", [String(e.message).slice(0, 2000), id]).catch(() => {});
    throw e;
  }
}

function lintFile(file) {
  const md = autofix(readFileSync(file, 'utf8'));
  writeFileSync(file, md);
  const problems = [...lint(md), ...(renderCheck(md)?.problems || [])];
  console.log(problems.length ? `- ${problems.join('\n- ')}` : 'OK');
  process.exitCode = problems.length ? 1 : 0;
}

async function setupCmd() {
  const toml = await setup(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'), process.env.GITHUB_REPOSITORY || 'narafawn/hn');
  writeFileSync(new URL('../worker/wrangler.toml', import.meta.url), toml);
  console.log('wrote worker/wrangler.toml');
}

const [cmd, arg] = process.argv.slice(2);
const commands = { crawl, setup: setupCmd, publish: () => publish(Number(arg)), lint: () => lintFile(arg) };
if (!commands[cmd]) {
  console.error('usage: node src/main.js crawl | publish <id> | lint <file>');
  process.exit(2);
}
await commands[cmd]();
