-- Shadoku app: friends, hideout ratings and the Inbox (the author 2026-11-29: "implement those things missing").
-- Frozen once applied anywhere: a change is a new migration.
-- Apply:  npx wrangler d1 migrations apply shadoku --local | shadoku-test --remote --env preview | shadoku --remote
-- Code: functions/_lib/app/friends.js and inbox.js; endpoints functions/api/app/friends/** and /inbox/**; the contract for the
-- app: game/audit/full-check-2026-11-29/fix/api-contract.md. Until this is applied those endpoints answer 503 schema and everything
-- else works as before (a friendly invitation is then open to any signed-in account, as before; with it, to friends only).
-- Every table here names accounts: functions/_lib/app/context.js ERASED / ERASED_ELSEWHERE erase them with the account. Guests take
-- no part (every friends call answers 403 signin_required to a guest, and a guest cannot claim an Inbox reward), so nothing here is
-- moved when a guest signs in (accounts.js).

-- ───────────── friends ─────────────
-- One row per pair of accounts, whoever asked. pending: `requester` asked `addressee`; accepted: friends. A declined, cancelled or
-- removed friendship is deleted (either may ask again later; the request endpoint is rate-limited). pair: the two ids sorted and
-- joined with a newline (friends.js pairKey), so a pair has one row whichever way it was asked. op: the batch that accepted it
-- (the "invite a friend" achievement is unlocked for the requester in that batch, guarded by it).
CREATE TABLE friendships (
  id TEXT PRIMARY KEY,
  requester TEXT NOT NULL,
  addressee TEXT NOT NULL,
  pair TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL CHECK (state IN ('pending', 'accepted')),
  created INTEGER NOT NULL,
  answered INTEGER,
  op TEXT,
  CHECK (requester <> addressee)
);
CREATE INDEX friendships_requester ON friendships (requester, state);
CREATE INDEX friendships_addressee ON friendships (addressee, state);
CREATE INDEX friendships_op ON friendships (op);

-- A friend's stars for a friend's hideout: one per rater, replaced by a new one, never one's own. Removing a friend removes the
-- ratings the two gave each other.
CREATE TABLE hideout_ratings (
  owner TEXT NOT NULL,
  rater TEXT NOT NULL,
  stars INTEGER NOT NULL CHECK (stars BETWEEN 1 AND 5),
  at INTEGER NOT NULL,
  PRIMARY KEY (owner, rater),
  CHECK (owner <> rater)
);
CREATE INDEX hideout_ratings_rater ON hideout_ratings (rater);

-- ───────────── the Inbox ─────────────
-- Notices kept for one account: someone rated its hideout (hideout_rated) or a community puzzle it made (puzzle_rated). The other
-- kinds the Inbox lists are read live from their own tables: friend requests (friendships), friendly-match invitations
-- (duel_invites) and the author's messages (inbox_broadcasts). source: the account that caused the notice (never sent to a
-- client: the notice shows from_name, the codename it had then); ref: what the notice is about, so a replaced rating updates its
-- notice instead of adding one. data: JSON { stars, puzzle?: { id, title } }. At most 100 notices an account (inbox.js keeps the newest).
CREATE TABLE inbox (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('hideout_rated', 'puzzle_rated')),
  source TEXT NOT NULL DEFAULT '',
  ref TEXT NOT NULL DEFAULT '',
  from_name TEXT NOT NULL DEFAULT '',
  data TEXT NOT NULL DEFAULT '{}',
  created INTEGER NOT NULL,
  read_at INTEGER
);
CREATE UNIQUE INDEX inbox_ref ON inbox (account_id, kind, ref);
CREATE INDEX inbox_account ON inbox (account_id, created);
CREATE INDEX inbox_source ON inbox (source);

-- The author's messages to every player: written by the author alone, with the SQL that `node scripts/inbox-broadcast.mjs`
-- PRINTS (he runs it with wrangler d1 execute himself; no endpoint writes this table). title, body: JSON { "<locale>": text }
-- ("en" always there; the app shows its own locale, else "en"). A reward (coins, hints, one pack: an `items` id of kind pack) is
-- claimed once per account through the ledger (reason "inbox", ref the message id) and only by a signed-in account. before: only
-- accounts created before this time see it (NULL: every account). expires: not shown after (NULL: never). active 0: withdrawn.
CREATE TABLE inbox_broadcasts (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  reward_coins INTEGER NOT NULL DEFAULT 0 CHECK (reward_coins BETWEEN 0 AND 10000),
  reward_hints INTEGER NOT NULL DEFAULT 0 CHECK (reward_hints BETWEEN 0 AND 100),
  reward_pack TEXT,
  created INTEGER NOT NULL,
  before INTEGER,
  expires INTEGER,
  active INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX inbox_broadcasts_created ON inbox_broadcasts (active, created);

-- An account's own state of the items the Inbox reads live: "a:<broadcast id>", "f:<friendship id>", "d:<invitation id>".
-- read_at: marked read; deleted_at: taken off the list (a friend request or an invitation stays open in its own list: deleting
-- the Inbox line only hides it); claimed_at, op: the batch that claimed the reward of an author message.
CREATE TABLE inbox_marks (
  account_id TEXT NOT NULL,
  item TEXT NOT NULL,
  read_at INTEGER,
  deleted_at INTEGER,
  claimed_at INTEGER,
  op TEXT,
  PRIMARY KEY (account_id, item)
);
CREATE INDEX inbox_marks_op ON inbox_marks (op);
