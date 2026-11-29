-- Shadoku app: Infinite (app/docs/architecture.md 3.6, "as built"). Code: functions/_lib/app/infinite.js, endpoints
-- /api/app/infinite/**, the solve in earn.js, the "infinite" ad ticket in ads.js. The 1v1's pool (duel_pool, 0008) and the
-- dailies are not touched: Infinite has its own boards.
-- Until this is applied the Infinite endpoints and the "infinite" ad ticket answer 503 "schema" and everything else works as before.
-- Once applied anywhere, never edit it: add a new migration.

-- The boards Infinite deals from. Loaded only by `python tools/app_pool_push.py` from engine/puzzles_infinite, never by hand.
-- The bodies (the whole case JSON, up to 300 KB: more than one D1 statement may hold) are in KV under body_key,
-- "pool:<id>:<the first 16 hex of the body's SHA-256>", so every version of a board keeps its own key.
--   difficulty  a REWARDS key of functions/_lib/app/economy.js (very_easy, easy, medium, hard, expert): what a solve pays
--   size        the board's longer side (rows x cols are kept too): what the fast-solve minimum reads
--   version     1, then + 1 each time a push brings a changed body under the same id (sha256 is that body's)
--   active      0 = switched off by `--retire`: never dealt again, never deleted (a draw already made still plays and pays)
CREATE TABLE pool (
  id TEXT PRIMARY KEY,
  difficulty TEXT NOT NULL CHECK (difficulty IN ('very_easy', 'easy', 'medium', 'hard', 'expert')),
  size INTEGER NOT NULL CHECK (size BETWEEN 4 AND 16),
  rows INTEGER NOT NULL,
  cols INTEGER NOT NULL,
  people INTEGER NOT NULL,
  theme TEXT NOT NULL DEFAULT '',
  sha256 TEXT NOT NULL,
  body_key TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  added INTEGER NOT NULL,
  updated INTEGER NOT NULL,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX pool_deal ON pool (difficulty, active);

-- Which boards each account has been served (the no-repeat rule): a board is not served again while its difficulty has an
-- active board the account has not had; after that the one served longest ago returns, as a replay that pays nothing.
--   at      the last time it was served (what "longest ago" reads); first_at the first
--   times   how many times it was served; solved how many of those draws were solved
CREATE TABLE infinite_served (
  account_id TEXT NOT NULL,
  puzzle_id TEXT NOT NULL,
  first_at INTEGER NOT NULL,
  at INTEGER NOT NULL,
  times INTEGER NOT NULL DEFAULT 1,
  solved INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, puzzle_id)
);
CREATE INDEX infinite_served_age ON infinite_served (account_id, at);

-- One row per board dealt: one play. id = the paid "infinite" ad ticket that unlocked it (so a ticket deals once: the primary
-- key), or a fresh id for an account with No ads or a membership (no ad). body_key: the version served, so the same body is
-- served again by GET /infinite/current whatever a later push does. The solve columns are written once, by the batch that
-- records the solve (solve_op is that batch's gate; solve_event the outbox event, so a resend changes nothing).
CREATE TABLE infinite_draws (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  puzzle_id TEXT NOT NULL,
  difficulty TEXT NOT NULL,
  version INTEGER NOT NULL,
  body_key TEXT NOT NULL,
  replay INTEGER NOT NULL DEFAULT 0,
  how TEXT NOT NULL CHECK (how IN ('ad', 'no_ads')),
  at INTEGER NOT NULL,
  op TEXT NOT NULL,
  solved_at INTEGER,
  seconds INTEGER,
  hints INTEGER,
  day TEXT,
  solve_op TEXT,
  solve_event TEXT
);
CREATE INDEX infinite_draws_account ON infinite_draws (account_id, at);
CREATE INDEX infinite_draws_op ON infinite_draws (op);
CREATE INDEX infinite_draws_solve ON infinite_draws (solve_op);
CREATE INDEX infinite_draws_event ON infinite_draws (account_id, solve_event);
