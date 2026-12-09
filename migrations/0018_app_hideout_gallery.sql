-- Shadoku app: shared hideouts, the Social gallery (the author, 2026-12-09: "on Social, people should be able to view shared hideouts and
-- rank them with stars"). Frozen once applied anywhere: a change is a new migration.
-- Apply:  npx wrangler d1 migrations apply shadoku --local | shadoku-test --remote --env preview | shadoku --remote
-- Code: functions/_lib/app/gallery.js; endpoints functions/api/app/gallery/** and functions/api/app/hideout/share.js (app/docs/architecture.md
-- 4.29). Until this is applied those endpoints answer 503 schema and everything else works as before.
--
-- Sharing is the owner's switch (signed-in accounts only, off by default): hideouts.public, the column migration 0005 kept for this. A shared
-- hideout shows in the gallery (Top rated: the average of its stars, at least 3 ratings; New: shared_at, newest first) and any signed-in
-- player may rate it 1-5 (hideout_ratings of 0017, one rating per rater, replaceable, never one's own). Switching it off takes it out of
-- the gallery at once; its ratings stay (they count again if it is shared again). A friendship that ends keeps the ratings of a shared hideout.

-- shared_at: when the owner last switched sharing on (the New list's order); NULL: never shared.
-- reports_cleared: the author's "seen, it is fine" (scripts/hideout-reports.mjs): only reports made after it count toward hiding it.
ALTER TABLE hideouts ADD COLUMN shared_at INTEGER;
ALTER TABLE hideouts ADD COLUMN reports_cleared INTEGER NOT NULL DEFAULT 0;
CREATE INDEX hideouts_shared ON hideouts (public, shared_at);

-- A player's report of a shared hideout (its room names are typed by its owner and become public). One per reporter and hideout. A report
-- hides the hideout from its reporter at once; reports from GALLERY_HIDE_AT (3) different players made after reports_cleared hide it from
-- the gallery for everyone until the author clears it. account_id: who reported (named so, so that the account's erasure and a guest's
-- sign-in find it like every other table: context.js ERASED, accounts.js MOVED_LATER; a guest cannot report). owner: whose hideout.
-- Erasing either account deletes the row (ERASED_ELSEWHERE for the owner).
CREATE TABLE hideout_reports (
  account_id TEXT NOT NULL,
  owner TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (account_id, owner),
  CHECK (account_id <> owner)
);
CREATE INDEX hideout_reports_owner ON hideout_reports (owner, at);
