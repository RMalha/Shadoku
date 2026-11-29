-- Shadoku app: push notifications (phase 15; functions/_lib/app/push.js, POST /api/app/devices, architecture 4.24).
-- The phone's FCM token itself stays where migration 0003 put it (`devices.fcm_token`, written by POST /api/app/devices); this adds what
-- the server needs to use it and to stop using it:
--   devices.fcm_at     when the phone last handed in (or changed) its token, epoch ms. NULL: never.
--   devices.push_fail  sends that failed one after the other (a 5xx or a refusal that says nothing about the token). A token Google
--                      reports as unregistered is cleared at once; one that failed 5 times in a row is cleared too (push.js).
-- push_log: one row per push the server decided to send, for three things only: the same event never pushes twice (the unique
-- index: an invitation or a request is pushed once, whatever is retried), a person is not flooded (a count per hour), and
-- looking back when something did not arrive. It holds no text and no token: the kind of push, what it was about (an invitation id)
-- and how many phones it went to. A row names the RECEIVING account; it goes with that account (context.js ERASED) and after
-- 30 days (retention.js TTL). Nothing is pushed to a guest, so a guest that signs in has nothing here to move.
-- Once applied anywhere, never edit it: add a new migration. Until it is applied POST /api/app/devices keeps working (it falls
-- back to the old columns) and the server pushes nothing.
ALTER TABLE devices ADD COLUMN fcm_at INTEGER;
ALTER TABLE devices ADD COLUMN push_fail INTEGER NOT NULL DEFAULT 0;

CREATE TABLE push_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('friend_request', 'duel_invite', 'inbox_message', 'test')),
  ref TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL,
  sent INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX push_log_account ON push_log (account_id, at);
CREATE INDEX push_log_at ON push_log (at);
CREATE UNIQUE INDEX push_log_once ON push_log (account_id, kind, ref) WHERE ref <> '';
CREATE INDEX devices_push ON devices (account_id) WHERE fcm_token <> '' AND revoked_at IS NULL;
