// Central configuration. Everything can be overridden with environment variables
// (GitHub Actions secrets / variables).

const env = process.env;
const num = (v, d) => (v === undefined || v === '' ? d : Number(v));
const bool = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));

export const config = {
  // --- credentials -------------------------------------------------------
  qiitaToken: env.QIITA_API_KEY,
  geminiKey: env.FREE_GEMINI_API_KEY,
  imageKey: env.GEMINI_KEY_FOR_IMAGE_GENERATION_ONLY,
  cfEmail: env.CLOUDFLARE_EMAIL,
  cfKey: env.CLOUDFLARE_GLOBAL_API_KEY,
  cfAccountId: env.CLOUDFLARE_ACCOUNT_ID || '',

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
  slotHours: (env.SLOT_HOURS || '7,10,12,18,21').split(',').map(Number),
  // Candidate window: stories submitted within the last N hours.
  candidateWindowHours: num(env.CANDIDATE_WINDOW_HOURS, 24),
  // Minimum score (max of predicted & actual points) required to publish.
  minScore: num(env.MIN_SCORE, 80),
  // Publish immediately (outside slots) when actual points reach this value.
  instantPublishPoints: num(env.INSTANT_PUBLISH_POINTS, 400),
  maxAttempts: num(env.MAX_ATTEMPTS, 2),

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
  platforms: (env.PLATFORMS || 'qiita,zenn').split(',').map((p) => p.trim()).filter(Boolean),
  zennMaxPostsPerDay: num(env.ZENN_MAX_POSTS_PER_DAY, 5),
  // Zenn slots are offset from Qiita's so both get fresh stories.
  zennSlotHours: (env.ZENN_SLOT_HOURS || '8,11,13,19,22').split(',').map(Number),
  zennBranch: env.ZENN_BRANCH || 'main', // the branch Zenn Connect deploys from
  zennType: env.ZENN_TYPE || 'tech',
  zennPublished: bool(env.ZENN_PUBLISHED, true),
  zennUsername: env.ZENN_USERNAME || '', // only used to build the article URL in logs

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
export async function fetchRetry(url, opts = {}, { retries = 4, label = url } = {}) {
  let last;
  for (let i = 0; i <= retries; i++) {
    try {
      const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(opts.timeoutMs || 120_000) });
      if (res.status === 429 || res.status >= 500) {
        last = new Error(`${label}: HTTP ${res.status} ${(await res.text()).slice(0, 500)}`);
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
