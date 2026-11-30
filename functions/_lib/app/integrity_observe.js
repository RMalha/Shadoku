/**
 * Play Integrity in OBSERVE MODE on the calls that matter (architecture 4.8 item 5, 4.21, 4.24): guest creation, a sync that carries a
 * reward, an ad claim, a purchase to verify, and joining the 1v1 queue. Built on integrity.js (the verifier: decodeIntegrityToken,
 * the verdict states, `integrityHash`), which this file only calls.
 *
 * THE RULE: NOTHING IS EVER REFUSED HERE, and nothing here can fail the call it rides on. A verdict is written to the phone's
 * `devices` row (integrity, integrity_at) when Google decoded the token; a verdict that is not a pass files a `flags` row of kind
 * "integrity" (at most one per account and action an hour, so a phone that cannot get tokens does not fill the table). Google being
 * unreachable files nothing. Without PLAY_SERVICE_ACCOUNT the whole thing is a no-op.
 *
 * ENFORCEMENT (INTEGRITY_ENFORCE=1, architecture 4.26) is not here: integrity_enforce.js (ad tickets, reward-bearing syncs, the direct
 * claims) and admob.js (the ad claim) refuse on the rule of integrity_rules.js, and keep verdicts with `observeStatements` below. Guest
 * creation, billing and the 1v1 queue stay here, in observe mode, either way.
 *
 * The token travels as the request header `X-Shadoku-Integrity` (CORS lets it through: cors.js). Its request hash is bound to the call,
 * `integrityHash(action, ref)` = base64url(SHA-256("shadoku-integrity|<action>|<ref>")), so a token cannot be lifted from another action:
 *
 *   action        ref (the phone computes the same string before it asks Play for the token)
 *   guest         the installId sent in the body of POST /auth/guest
 *   sync          the eventId of the FIRST reward-bearing event of the batch (solve, streak_claim, quest_claim)
 *   ad_claim      the ticket id (as before; the body's `integrity` still works)
 *   billing       the purchase token sent to POST /billing/verify
 *   duel_queue    the account id + "|" + the invitation id ("" for the ranked queue)
 *   device        the account id (POST /api/app/integrity: the phone reports in; integrity.js)
 *
 * A "sync" without a token is not flagged: the phone asks for one at most every 5 minutes (Play's own limits are per app instance), so
 * the batches in between carry none, and a token is decoded at most once every 5 minutes per phone for the same reason.
 */
import { checkIntegrity, integrityHash } from "./integrity.js";
import { serviceAccount } from "./google.js";
import { flag } from "./context.js";

export const INTEGRITY_HEADER = "x-shadoku-integrity";
export const OBSERVED = Object.freeze(["guest", "sync", "ad_claim", "billing", "duel_queue", "device"]);
/** The events of a sync that move money or standing: the ones whose batch is worth a token. */
export const REWARD_EVENTS = Object.freeze(["solve", "streak_claim", "quest_claim"]);
const SYNC_EVERY_MS = 5 * 60 * 1000, FLAG_EVERY_MS = 3600 * 1000;

/** → the token in the request's header ("" when there is none or it cannot be one). */
export function tokenOf(request) {
  const v = request && request.headers ? request.headers.get(INTEGRITY_HEADER) : "";
  return typeof v === "string" && v.length <= 16384 && /^[A-Za-z0-9_.=-]+$/.test(v) ? v : "";
}

/** The ref of a sync's token: the first reward-bearing event's id, or "" when the batch carries no reward. */
export function syncRef(body) {
  const ev = body && Array.isArray(body.events) ? body.events.find((e) => e && REWARD_EVENTS.includes(e.type) && typeof e.eventId === "string" && e.eventId) : null;
  return ev ? ev.eventId : "";
}

/**
 * The statements that keep a verdict (the phone's row, a flag), written as a batch. `ctx`: { d, id, dev, now }.
 * A flagged verdict goes through a guard: not when this account already has an integrity flag for this action in the last hour.
 */
export function observeStatements(ctx, verdict, action) {
  const { d, id, dev, now } = ctx, stmts = [];
  if ((verdict.state === "pass" || verdict.state === "fail") && dev) { // decoded: the phone's row keeps the last verdict (integrity.js keeps the same shape)
    const kept = JSON.stringify({ state: verdict.state, why: verdict.why, app: verdict.app, device: verdict.device, licence: verdict.licence, version: verdict.version, for: action });
    stmts.push(d.prepare("UPDATE devices SET integrity = ?, integrity_at = ? WHERE id = ? AND account_id = ?").bind(kept.slice(0, 600), now, dev, id));
  }
  if (["fail", "invalid", "missing"].includes(verdict.state)) {
    stmts.push(flag(d, id, "integrity", { for: action, state: verdict.state, why: verdict.why || [], app: verdict.app || "", device: verdict.device || [], dev: dev || "" }, now,
      { sql: "NOT EXISTS (SELECT 1 FROM flags WHERE account_id = ? AND kind = 'integrity' AND at > ? AND detail LIKE ?)", binds: [id, now - FLAG_EVERY_MS, `%"for":"${action}"%`] }));
  }
  return stmts;
}

/**
 * Reads the token of `request` for `action`/`ref`, decodes it with Google, keeps the verdict. `ctx`: { d, env, id, dev, now } (an account that
 * exists: for a guest being made, call it after the batch that makes it). `token` overrides the header (the ad claim's body field).
 * → the verdict's state ("pass", "fail", "invalid", "missing", "error", "unconfigured", "skipped"). Never throws, never refuses.
 */
export async function observeIntegrity(ctx, request, action, ref, { token } = {}) {
  try {
    const { d, env, id, dev, now } = ctx;
    if (!OBSERVED.includes(action) || !serviceAccount(env)) return "unconfigured";
    const sent = token === undefined ? tokenOf(request) : typeof token === "string" ? token : "";
    if (!sent && action === "sync") return "skipped";
    if (sent && action === "sync" && dev) {
      const row = await d.prepare("SELECT integrity_at FROM devices WHERE id = ? AND account_id = ?").bind(dev, id).first();
      if (row && row.integrity_at && now - row.integrity_at < SYNC_EVERY_MS) return "skipped";
    }
    const verdict = sent ? await checkIntegrity(env, { token: sent, requestHash: await integrityHash(action, ref) }) : { state: "missing" };
    if (verdict.state === "unconfigured") return "unconfigured";
    const stmts = observeStatements(ctx, verdict, action);
    if (stmts.length) await d.batch(stmts);
    return verdict.state;
  } catch (e) {
    console.warn(JSON.stringify({ at: "integrity", error: String((e && e.message) || e).slice(0, 160) })); // observe mode: nothing may break the call
    return "error";
  }
}
