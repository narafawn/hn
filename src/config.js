// Central configuration. Everything can be overridden with environment variables
// (GitHub Actions secrets / variables).

const env = process.env;
const num = (v, d) => (v === undefined || v === '' ? d : Number(v));
const bool = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));

export const config = {
  // --- credentials -------------------------------------------------------
  // QIITA_API_KEY may hold several tokens separated by commas: each article goes to a random account.
  qiitaTokens: [...new Set((env.QIITA_API_KEY || '').split(/[\s,]+/).filter(Boolean))],
  noteSession: env.NOTE_SESSION_V5, // _note_session_v5 cookie of note.com
  // FREE_GEMINI_API_KEY may hold several keys separated by commas: on a rate limit (429) or a
  // server error the next key is tried before waiting.
  geminiKeys: (env.FREE_GEMINI_API_KEY || '').split(/[\s,]+/).filter(Boolean),
  get geminiKey() { return this.geminiKeys[0]; },
  imageKey: env.GEMINI_KEY_FOR_IMAGE_GENERATION_ONLY,
  youtubeOauth: env.YOUTUBE_OAUTH_JSON, // {client_id, client_secret, refresh_token, token_uri}
  cfEmail: env.CLOUDFLARE_EMAIL,
  cfKey: env.CLOUDFLARE_GLOBAL_API_KEY,
  cfAccountId: env.CLOUDFLARE_ACCOUNT_ID || '',

  // --- YouTube (videos made by the Antigravity agent; only the most important stories) -------
  youtubeMaxPerDay: num(env.YOUTUBE_MAX_PER_DAY, 2),
  youtubeMinScore: num(env.YOUTUBE_MIN_SCORE, 600),     // ~ the top 5 HN stories of a day
  youtubeGapMin: num(env.YOUTUBE_GAP_MIN, 240),
  youtubePrivacy: env.YOUTUBE_PRIVACY || 'public',      // public | unlisted | private
  youtubeFormat: env.YOUTUBE_FORMAT || 'landscape',     // landscape (16:9, 2-4 min) | shorts (9:16, <60 s)
  youtubeCategory: env.YOUTUBE_CATEGORY || '28',        // Science & Technology
  ttsModel: env.TTS_MODEL || 'gemini-3.8-flash-tts',
  ttsVoice: env.TTS_VOICE || 'Kore',
  videoTimeoutMin: num(env.VIDEO_TIMEOUT_MIN, 60),

  // --- cloudflare resources ----------------------------------------------
  d1Name: env.D1_DATABASE_NAME || 'hn-qiita',
  kvImages: env.KV_IMAGES_NAME || 'hn-qiita-images',
  // Set to an R2 bucket name to store images in R2 instead of KV (R2 must be enabled on the account).
  r2Bucket: env.R2_BUCKET_NAME || '',
  workerName: env.WORKER_NAME || 'hn-qiita',
  // Public base URL that serves R2 objects (the Worker). Auto-detected when empty.
  imageBaseUrl: (env.IMAGE_BASE_URL || '').replace(/\/$/, ''),

  // --- prediction --------------------------------------------------------
  decisionModel: env.DECISION_MODEL || 'gemini-decision-1',
  fallbackModel: env.FALLBACK_MODEL || 'gemini-3.5-flash-lite',
  // How many of the newest stories to look at per run, and max predictions per run.
  scanNewest: num(env.SCAN_NEWEST, 60),
  maxPredictPerRun: num(env.MAX_PREDICT_PER_RUN, 30),
  // Ignore stories older than this when predicting (minutes).
  maxAgeToPredictMin: num(env.MAX_AGE_TO_PREDICT_MIN, 180),

  // --- selection / publishing --------------------------------------------
  timezone: 'Asia/Tokyo',
  maxPostsPerDay: num(env.MAX_POSTS_PER_DAY, 5),
  // Local (JST) hours at which a publishing slot opens. One post per slot.
  // Hours (JST, start-end) in which articles may be posted; outside them, important stories wait.
  activeHours: (env.ACTIVE_HOURS || '7-24').split('-').map(Number),
  // Early detection (measured on 14 days of HN: within 2h, >=40 comments -> ~54% end >=300 points and
  // ~72% >=150, about 15 stories/day). Such stories count as important before their points arrive.
  earlyMaxAgeH: num(env.EARLY_MAX_AGE_H, 3),
  earlyComments: num(env.EARLY_COMMENTS, 40),
  earlyPoints: num(env.EARLY_POINTS, 150),
  // How many of the HN front page stories (topstories) to watch each run, besides predicted ones.
  watchTop: num(env.WATCH_TOP, 60),
  // Candidate window: stories submitted within the last N hours.
  candidateWindowHours: num(env.CANDIDATE_WINDOW_HOURS, 24),
  // Minimum score (max of predicted & actual points) required to publish.
  // Only important stories are posted: on a typical day about 15 HN stories pass 300 points and the
  // 30th best has ~200. Days without such stories get fewer posts (or none).
  minScore: num(env.MIN_SCORE, 300),
  // The prediction alone is weak (Decision 1 over-predicts ~4x and even its top predictions have a
  // median of ~5 real points), so it only counts at this weight; real points decide.
  predictionWeight: num(env.PREDICTION_WEIGHT, 1),
  // The model over-predicts ~4x: stored predictions are scaled, then adjusted by what the site and
  // the title usually get (data/domain-prior.json, rebuilt weekly).
  predictionCalibration: num(env.PREDICTION_CALIBRATION, 0.25),
  domainPriorWeight: num(env.DOMAIN_PRIOR_WEIGHT, 1),
  textModelWeight: num(env.TEXT_MODEL_WEIGHT, 1), // 0 = use the older site average instead
  textModelCalibration: num(env.TEXT_MODEL_CALIBRATION, 0.38),
  boostDomains: (env.BOOST_DOMAINS || 'anthropic.com,openai.com,deepmind.google,blog.google,qwen.ai,mistral.ai,z.ai,kimi.com,deepseek.com,ai.meta.com,research.meta.ai,x.ai,apple.com,blog.cloudflare.com')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),
  boostFactor: num(env.BOOST_FACTOR, 2),
  // Publish immediately (outside slots) when actual points reach this value.
  maxAttempts: num(env.MAX_ATTEMPTS, 2),
  // Minimum minutes between two posts on the same platform (also stops a burst of catch-up posts
  // when several slots of the day have already passed).
  minPostGapMin: num(env.MIN_POST_GAP_MIN, 90),

  // --- article generation -----------------------------------------------
  agent: env.ANTIGRAVITY_AGENT || 'antigravity-preview-09-2026',
  agentTimeoutMin: num(env.AGENT_TIMEOUT_MIN, 40),
  fixRounds: num(env.FIX_ROUNDS, 2),
  // Cheapest Gemini image model, requested through the Batch API (about half the price).
  imageModel: env.IMAGE_MODEL || 'gemini-3.1-flash-lite-image',
  generateEyecatch: bool(env.GENERATE_EYECATCH, true),
  // How long to wait for the image batch after the article is written. If the batch is not done
  // by then, the article is posted without it and the image is added later by the crawl job.
  eyecatchWaitMin: num(env.EYECATCH_WAIT_MIN, 5),

  // --- platforms ---------------------------------------------------------
  // Each HN story is published to at most one platform (no identical article on Qiita and Zenn).
  // note is only used when its session cookie is configured.
  platforms: (env.PLATFORMS || 'qiita,zenn,note').split(',').map((p) => p.trim())
    .filter((p) => p && (p !== 'note' || env.NOTE_SESSION_V5)),
  // Zenn publishes only ~2 new articles per rolling 24h on a new account; the rest wait for a later push.
  zennMaxPostsPerDay: num(env.ZENN_MAX_POSTS_PER_DAY, 2),
  // Zenn slots are offset from Qiita's so both get fresh stories.
  zennBranch: env.ZENN_BRANCH || 'main', // the branch Zenn Connect deploys from
  zennType: env.ZENN_TYPE || 'tech',
  zennPublished: bool(env.ZENN_PUBLISHED, true),
  zennUsername: env.ZENN_USERNAME || '', // only used to build the article URL in logs
  noteMaxPostsPerDay: num(env.NOTE_MAX_POSTS_PER_DAY, 5),
  notePublish: bool(env.NOTE_PUBLISH, true), // false: leave note articles as drafts

  // --- qiita ---------------------------------------------------------------
  qiitaPrivate: bool(env.QIITA_PRIVATE, false),
  dryRun: bool(env.DRY_RUN, false),
};

export function need(...names) {
  const missing = names.filter((n) => !config[n]);
  if (missing.length) throw new Error(`Missing configuration: ${missing.join(', ')}`);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** fetch with retry on 429/5xx and network errors. */
export async function fetchRetry(url, opts = {}, { retries = 6, label = url } = {}) {
  let last;
  for (let i = 0; i <= retries; i++) {
    try {
      const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(opts.timeoutMs || 120_000) });
      if (res.status === 429 || res.status >= 500) {
        const text = await res.text();
        last = new Error(`${label}: HTTP ${res.status} ${text.slice(0, 500)}`);
        // Honour the server's hint (Retry-After / "retry in 24s"), e.g. per-minute token limits.
        const hint = Number(res.headers.get('retry-after')) || Number(text.match(/retry in (\d+(?:\.\d+)?)\s*s/i)?.[1]);
        if (res.status === 429 && hint && i < retries) {
          await sleep(Math.min(hint, 120) * 1000 + 1000);
          continue;
        }
      } else {
        return res;
      }
    } catch (e) {
      last = e;
    }
    if (i < retries) await sleep(1000 * 2 ** i + Math.random() * 500);
  }
  throw last;
}

export async function json(res, label) {
  const text = await res.text();
  if (!res.ok) throw new Error(`${label}: HTTP ${res.status} ${text.slice(0, 1000)}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label}: invalid JSON ${text.slice(0, 300)}`);
  }
}

/** Start of the current day in JST as unix seconds. */
export function jstDayStart(now = Date.now()) {
  const jst = now + 9 * 3600_000;
  return Math.floor((jst - (jst % 86400_000) - 9 * 3600_000) / 1000);
}

export function jstHour(now = Date.now()) {
  return new Date(now + 9 * 3600_000).getUTCHours();
}
