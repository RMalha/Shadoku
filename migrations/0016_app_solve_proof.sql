-- Shadoku app: the solve proof (SEC-03, the author 2026-11-29: "solve events must carry proof"; functions/_lib/app/proof.js).
-- Frozen once applied anywhere: a change is a new migration.
-- Apply:  npx wrangler d1 migrations apply shadoku --local | shadoku-test --remote --env preview | shadoku --remote
-- Then fill the answers:  node scripts/app-case-index.mjs  and  npx wrangler d1 execute shadoku --local|--remote --file .wrangler/app_case_index.sql
--
-- case_answers: the answer of every case the server pays for by id (the bundled tutorial and classic cases, the Story's boards,
-- and the dailies whose files are at hand when the script runs), written only by scripts/app-case-index.mjs from the case files.
-- A separate table, not a case_index column: a daily is priced by the weekday plan and has no case_index row (economy.js dailyCase),
-- and a case_index row means "pays"; an answer row means only "can be checked". Infinite boards keep their answer in their KV body.
--   answer  JSON { "<piece id>": [a, b] }: every scapegoat, S. H. Adow ("S") and each extra assassin, on the pair the case file
--           writes (suspects[].solution, shadow, assassins[].solution). Never sent to a client by any endpoint.
--   sha256  the case file's hash when the answer was written (the same as case_index.sha256 for an indexed case).
CREATE TABLE case_answers (
  case_id TEXT PRIMARY KEY,
  answer TEXT NOT NULL,
  sha256 TEXT NOT NULL DEFAULT '',
  updated INTEGER NOT NULL DEFAULT 0
);

-- The verdict on each solve's proof (proof.js): 'ok' | 'missing' (no placements: every Play build 1.2.x) | 'wrong' (also a flags
-- row of kind solve_proof) | 'unchecked' (no answer known). NULL: a solve recorded before this migration.
-- SOLVE_PROOF=observe (the default) pays every verdict and keeps it here; "enforce" refuses missing and wrong (no row is written).
ALTER TABLE solves ADD COLUMN proof TEXT;
