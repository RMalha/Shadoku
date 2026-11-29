/**
 * Push notifications (architecture 4.24): Firebase Cloud Messaging, HTTP v1, sent by this server to the phones an account is signed
 * in on. Three kinds, all about another player: a friend request, a friendly-match invitation and an Inbox message.
 *
 *   await pushTo(ctx, toAccount, { kind: "duel_invite", ref: invitationId, args: [senderCodename] })
 *
 * What the phone holds: `devices.fcm_token` (POST /api/app/devices; migration 0003) and `fcm_at`, `push_fail` (migration 0013). A push
 * is never the only way to learn something (the Inbox and the invitations list hold it all): it is a nudge, so it never fails the
 * call that caused it, never waits for a retry beyond google.js's own three tries, and sends nothing when it cannot (no key, no
 * token, the migration not applied, a guest, a banned account).
 *
 * The text is NOT sent in the player's language by this server (it does not know it): the message carries Android's own
 * title_loc_key / body_loc_key, which the phone resolves against its native strings (android/app/src/main/res/values*, push_*),
 * plus an English `notification` title and body for a phone whose build lacks the resource. No codename travels except the
 * sender's own (the one every player sees), and no other data: `data` has the kind and what it is about.
 *
 * SETTING: FCM_SERVICE_ACCOUNT (secret: a service-account JSON key of the Firebase project, allowed to send FCM messages), else
 * PLAY_SERVICE_ACCOUNT if that account was given the same role in the same Cloud project (functions/CLAUDE.md). Neither: nothing is sent.
 * The project id is the key file's own `project_id`.
 */
import { SCOPE_FCM, serviceAccount, googleCall } from "./google.js";

/** The kinds, each with its Android string resources, its channel and how many arguments its text takes. */
export const PUSH_KINDS = Object.freeze({
  friend_request: { title: "push_friend_request_title", body: "push_friend_request_body", channel: "shadoku_social", en: ["New friend request", "{0} wants to be your friend."] },
  duel_invite: { title: "push_duel_invite_title", body: "push_duel_invite_body", channel: "shadoku_social", en: ["Friendly match", "{0} invites you to a friendly match."] },
  inbox_message: { title: "push_inbox_message_title", body: "push_inbox_message_body", channel: "shadoku_social", en: ["New message", "{0} sent you a message."] },
  test: { title: "push_test_title", body: "push_test_body", channel: "shadoku_social", en: ["Shadoku", "Notifications work on this phone."] },
});
/** At most this many pushes to one account in an hour, and phones tried per push. */
export const PUSH_PER_HOUR = 12, PUSH_PHONES = 5;
/** A token that failed this many times in a row (with answers that do not say the token is dead) is forgotten. */
const FAIL_LIMIT = 5;

const word = (v) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 40) : "");

/**
 * The FCM v1 message for one token. Pure (tested).
 */
export function pushMessage(token, kind, { ref = "", args = [] } = {}) {
  const k = PUSH_KINDS[kind];
  const a = (Array.isArray(args) ? args : []).map(word).slice(0, 2);
  const fill = (text) => text.replace(/\{(\d)\}/g, (_, i) => a[+i] || "Someone");
  return {
    message: {
      token,
      notification: { title: fill(k.en[0]), body: fill(k.en[1]) },
      android: {
        priority: "HIGH",
        notification: { channel_id: k.channel, title_loc_key: k.title, body_loc_key: k.body, ...(a.length ? { body_loc_args: a } : {}) },
      },
      data: { kind, ...(ref ? { ref: String(ref).slice(0, 80) } : {}) },
    },
  };
}

/** → the key to send as, or null. FCM_SERVICE_ACCOUNT first; PLAY_SERVICE_ACCOUNT when the Cloud project is the Firebase project. */
export const fcmAccount = (env) => {
  const own = serviceAccount(env, "FCM_SERVICE_ACCOUNT");
  if (own && own.projectId) return own;
  const play = serviceAccount(env);
  return play && play.projectId ? play : null;
};

/** What FCM answers when a token is no longer anyone's (the app was uninstalled or the token rotated). */
const dead = (r) => r.status === 404 || (r.status === 400 && JSON.stringify((r.body && r.body.error) || "").toLowerCase().includes("registration token"))
  || JSON.stringify((r.body && r.body.error) || "").includes("UNREGISTERED");

/**
 * One push to the phones `to` is signed in on. `ctx`: { d, env, id (the sender), now }. `self: true` lets the sender be the receiver (the test push).
 * → { sent, phones, skipped } where skipped is "" or why nothing was sent: unconfigured, kind, self, no_account, duplicate, limit, no_phone, schema.
 * Never throws.
 */
export async function pushTo(ctx, to, { kind, ref = "", args = [], self = false } = {}) {
  const { d, env, now } = ctx;
  const none = (skipped) => ({ sent: 0, phones: 0, skipped });
  try {
    if (!PUSH_KINDS[kind]) return none("kind");
    if (typeof to !== "string" || !to || (to === ctx.id && !self)) return none("self");
    const account = fcmAccount(env);
    if (!account) return none("unconfigured");
    const them = await d.prepare("SELECT kind, banned, merged_into FROM accounts WHERE id = ?").bind(to).first();
    if (!them || them.banned || them.merged_into || (them.kind !== "full" && kind !== "test")) return none("no_account");
    const [phones, recent] = (await d.batch([
      d.prepare("SELECT id, fcm_token FROM devices WHERE account_id = ? AND revoked_at IS NULL AND fcm_token <> '' ORDER BY last_seen DESC LIMIT ?").bind(to, PUSH_PHONES),
      d.prepare("SELECT COUNT(*) AS n FROM push_log WHERE account_id = ? AND at > ?").bind(to, now - 3600 * 1000),
    ])).map((r) => r.results);
    if (!phones.length) return none("no_phone");
    if (recent[0].n >= PUSH_PER_HOUR) return none("limit");
    // the same event is pushed once, whatever is retried: the unique index says no for a ref that is there
    const logged = await d.prepare("INSERT INTO push_log (account_id, kind, ref, at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id").bind(to, kind, String(ref).slice(0, 80), now).all();
    if (!logged.results.length) return none("duplicate");
    const url = `https://fcm.googleapis.com/v1/projects/${account.projectId}/messages:send`;
    let sent = 0, failed = 0;
    const after = [];
    for (const phone of phones) {
      const r = await googleCall(env, account, SCOPE_FCM, "POST", url, pushMessage(phone.fcm_token, kind, { ref, args }));
      if (r.status === 200) { sent++; after.push(d.prepare("UPDATE devices SET push_fail = 0 WHERE id = ?").bind(phone.id)); continue; }
      failed++;
      if (dead(r)) after.push(d.prepare("UPDATE devices SET fcm_token = '', push_fail = 0 WHERE id = ? AND fcm_token = ?").bind(phone.id, phone.fcm_token));
      else after.push(d.prepare("UPDATE devices SET push_fail = push_fail + 1, fcm_token = CASE WHEN push_fail + 1 >= ? THEN '' ELSE fcm_token END WHERE id = ?").bind(FAIL_LIMIT, phone.id));
      console.warn(JSON.stringify({ at: "push", status: r.status, kind })); // never the token or the answer's text
    }
    after.push(d.prepare("UPDATE push_log SET sent = ?, failed = ? WHERE id = ?").bind(sent, failed, logged.results[0].id));
    await d.batch(after);
    return { sent, phones: phones.length, skipped: "" };
  } catch (e) {
    const missing = /no such (table|column)/i.test(String((e && e.message) || e));
    if (!missing) console.warn(JSON.stringify({ at: "push", error: String((e && e.message) || e).slice(0, 160) }));
    return none(missing ? "schema" : "error");
  }
}
