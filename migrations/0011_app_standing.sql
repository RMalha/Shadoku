-- Shadoku app: the speed standing of the end window (functions/_lib/app/standing.js, GET /api/app/standing).
-- Only an index: the standing reads `solves` (0001) by case, fastest first. Without it the endpoint still answers (a scan of the table).
-- Once applied anywhere, never edit it: add a new migration.
CREATE INDEX solves_case_speed ON solves (case_id, flagged, seconds);
