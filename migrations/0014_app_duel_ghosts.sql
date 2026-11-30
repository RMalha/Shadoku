-- Shadoku app: the 1v1's ghost runs (app/docs/architecture.md 4.27). Frozen once applied anywhere: a change is a new migration.
-- Apply:  npx wrangler d1 migrations apply shadoku --local | shadoku-test --remote --env preview | shadoku --remote
-- Until it is applied the 1v1 works as before: a bot match replays a recording or the walkthrough (duel.js checks the table).
--
-- A ghost run is a human-paced run of one duel_pool board, made offline by scripts/duel-ghosts-push.mjs with
-- functions/_lib/app/duel_rules.js ghostRun: the solver's placements in its order with thinking pauses, and in some runs a
-- piece put on a wrong tile and moved to its own a few seconds later. When nobody is in the queue, a bot match replays, per
-- board, a real recording within 150 points when there is one, else the ghost run of the style that fits the player's
-- rating (scaled to it: botFromGhost), else the walkthrough. The server replays it: nothing of it ever comes from a phone.
--   skill     shaky | steady | sharp (GHOST.skills), all made at GHOST.refRating
--   track     [[ms, "A", [r, c]], ...] since the board's start, the format duel_rules.js fold reads
--   ms        the last event: the board is solved there
--   mistakes  wrong placements in the run (each corrected)
--   gen       GHOST.gen of the generator that made it; the push replaces a run of another version
-- No account id: the table is not in the erase, move or retention lists (accounts.js ERASED / MOVED, retention.js TTL).
CREATE TABLE duel_ghosts (
  board_id TEXT NOT NULL,
  skill TEXT NOT NULL CHECK (skill IN ('shaky', 'steady', 'sharp')),
  track TEXT NOT NULL,
  ms INTEGER NOT NULL,
  mistakes INTEGER NOT NULL DEFAULT 0,
  gen INTEGER NOT NULL,
  made INTEGER NOT NULL,
  PRIMARY KEY (board_id, skill)
);
