CREATE TABLE IF NOT EXISTS items (
  id            INTEGER PRIMARY KEY,           -- HN item id
  title         TEXT NOT NULL,
  url           TEXT,
  by            TEXT,
  hn_time       INTEGER NOT NULL,              -- HN submission time (unix sec)
  predicted     REAL,                          -- expected final points (prediction)
  front_prob    REAL,                          -- probability of reaching the front page
  probs         TEXT,                          -- JSON of bucket probabilities
  model         TEXT,                          -- model used for the prediction
  points        INTEGER,                       -- latest observed points
  points_at     INTEGER,
  status        TEXT NOT NULL DEFAULT 'new',   -- new | generating | posted | failed | skipped
  attempts      INTEGER NOT NULL DEFAULT 0,
  qiita_id      TEXT,
  qiita_url     TEXT,
  posted_at     INTEGER,
  error         TEXT,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_status_time ON items(status, hn_time);
CREATE INDEX IF NOT EXISTS idx_items_posted_at ON items(posted_at);
-- migrations (errors such as "duplicate column" are ignored by `setup`)
ALTER TABLE items ADD COLUMN eyecatch_batch TEXT;
ALTER TABLE items ADD COLUMN platform TEXT;      -- qiita | zenn (the one platform this story is published to)
ALTER TABLE items ADD COLUMN post_url TEXT;
ALTER TABLE items ADD COLUMN final_points INTEGER;   -- points ~24h after submission (prediction accuracy)
ALTER TABLE items ADD COLUMN final_at INTEGER;
ALTER TABLE items ADD COLUMN predicted_raw REAL;    -- the model's own expectation before src/prior.js
ALTER TABLE items ADD COLUMN failed_at INTEGER;      -- when the last attempt failed (points_at keeps moving)
CREATE TABLE IF NOT EXISTS runs (                    -- one row per crawl run (status page)
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at      INTEGER NOT NULL,
  finished_at     INTEGER,
  ok              INTEGER NOT NULL DEFAULT 0,
  newest          INTEGER,                             -- ids returned by /newest
  unseen          INTEGER,                             -- not yet in D1
  fetched         INTEGER,                             -- item details downloaded
  fetch_failed    INTEGER,
  predicted       INTEGER,
  predict_failed  INTEGER,
  fallback_used   INTEGER,
  skipped         INTEGER,
  selected_id     INTEGER,
  platform        TEXT,
  error           TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_started ON runs(started_at);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER);
CREATE INDEX IF NOT EXISTS idx_items_final ON items(final_points, hn_time);
CREATE TABLE IF NOT EXISTS videos (                  -- YouTube videos (independent of the article platforms)
  id          INTEGER PRIMARY KEY,                   -- HN item id
  title       TEXT NOT NULL,
  url         TEXT,
  status      TEXT NOT NULL,                         -- generating | posted | failed
  attempts    INTEGER NOT NULL DEFAULT 0,
  video_id    TEXT,
  video_url   TEXT,
  privacy     TEXT,                                  -- privacy status YouTube reports after the upload
  score       REAL,
  claimed_at  INTEGER,
  posted_at   INTEGER,
  error       TEXT
);
CREATE INDEX IF NOT EXISTS idx_videos_posted ON videos(posted_at);

-- D1's free tier counts rows read: indexes so the frequent queries read few rows.
CREATE INDEX IF NOT EXISTS idx_items_hn_time ON items(hn_time);
CREATE INDEX IF NOT EXISTS idx_items_created ON items(created_at);
CREATE INDEX IF NOT EXISTS idx_items_hot ON items(hn_time) WHERE predicted >= 30;
CREATE INDEX IF NOT EXISTS idx_runs_ok_started ON runs(ok, started_at);
