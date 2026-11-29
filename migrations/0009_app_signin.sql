-- Shadoku app: the native sign-ins (app/docs/architecture.md section 5 and 4.10): GitHub through a Chrome Custom Tab, and
-- Play Games accounts that a later sign-in or link absorbs. Code: functions/_lib/app/handoff.js, identity.js, accounts.js.
-- Until this is applied, /api/app/auth/github answers 503 "signin_unavailable" and a Play Games account is never absorbed
-- (a link answers 409 account_exists instead); everything else works as before.
-- Once applied anywhere, never edit it: add a new migration.

-- ───────────── the 60-second codes of the GitHub app flow ─────────────
-- The website's GitHub callback, started by the app (/api/auth/github/login?app=1&code_challenge=…), does not set a cookie: it
-- keeps who signed in here under a one-time code and sends the Custom Tab to /app/auth/return?code=<code>, an App Link. The
-- app sends the code with its PKCE verifier to POST /api/app/auth/github, which takes the row (DELETE … RETURNING: once).
--   code       SHA-256 of the code (the code itself is never stored)
--   challenge  the app's S256 PKCE challenge: only the phone that started the flow holds the verifier
--   expires    epoch ms, 60 seconds after the callback. Rows past it are swept by functions/_lib/retention.js (TTL).
CREATE TABLE app_signin_codes (
  code TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  sub TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  avatar TEXT NOT NULL DEFAULT '',
  challenge TEXT NOT NULL,
  expires INTEGER NOT NULL
);

-- ───────────── a Play Games account merges like a guest ─────────────
-- Section 5, "Linking and merging": a second sign-in whose account is "only a guest or a Play Games account with no codename"
-- is merged into the account it is linked to. So besides a guest, an account "pgs:<playerId>" may now merge, once, and never
-- into itself. Which Play Games accounts qualify (no codename, ranking row, community puzzle, purchase or linked sign-in) is
-- decided in accounts.js `absorbable`; this only widens what 0003's trigger allows.
DROP TRIGGER account_merges_once;
CREATE TRIGGER account_merges_once BEFORE UPDATE OF merged_into ON accounts
BEGIN
  SELECT RAISE(ABORT, 'accounts: a merged account stays merged')
  WHERE OLD.merged_into IS NOT NULL AND NEW.merged_into IS NOT OLD.merged_into;
  SELECT RAISE(ABORT, 'accounts: only a guest or a Play Games account merges into another')
  WHERE NEW.merged_into IS NOT NULL AND OLD.merged_into IS NULL
    AND ((OLD.kind <> 'guest' AND NOT (OLD.kind = 'full' AND OLD.id LIKE 'pgs:%')) OR NEW.merged_into = OLD.id);
END;
