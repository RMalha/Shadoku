/**
 * Play Integrity ENFORCED on the calls that pay (architecture 4.26): an ad ticket (POST /ads/ticket: no ticket, no ad, so neither AdMob's
 * callback nor the fallback can pay one), the reward-bearing events of a sync (solve, streak_claim, quest_claim) and the direct claims
 * (POST /streak/claim, /quests/claim, /social/claim). The ad claim (POST /ads/claim) is enforced in admob.js, on the token made for its
 * ticket. The rule, the setting and the answers are integrity_rules.js; with INTEGRITY_ENFORCE off this file refuses nothing and the
 * callers keep observing (integrity_observe.js), as before.
 *
 * Guest creation, a billing verify and the 1v1 queue stay in observe mode: a guest is worth nothing until it earns (and earning is
 * enforced), a purchase is real money Google itself has verified for our package and this account, and a 1v1 match pays nothing.
 *
 * How a call is admitted (Android, the only app today):
 *   1. a pass kept on the phone's device row, decoded less than 15 minutes ago (STANDING_MS), admits it with no token and no Google call;
 *      a token sent with it is decoded only once that pass is 5 minutes old (REFRESH_MS), to keep the phone's standing fresh
 *   2. otherwise the call's own token (header X-Shadoku-Integrity, request hash integrityHash(action, ref)) is decoded, kept on the
 *      device row and flagged like in observe mode, and the rule decides
 *   3. Google unreachable: a standing pass still admits; without one the call is refused 503 integrity_unavailable (try later)
 *
 *   action      ref (the phone computes the same string: app/src/native/integrityRules.js)
 *   sync        the eventId of the batch's first reward-bearing event (as in observe mode)
 *   ad_ticket   the account id + "|" + the placement
 *   claim       the account id (the direct claims; the app sends these as sync events and never calls them)
 *
 * THE HOOK FOR OTHER CLIENTS (a website, desktop or iOS-web version cannot make a Play Integrity token): `laneOf` says which rule a
 * caller is held to, from what the SERVER knows about it, never from anything the caller writes in a request; `LANES` maps a lane to its
 * admission rule. Today a bearer token is the Android app ("android": Play Integrity) and a website session ("site") has no lane, so it is
 * refused (integrity_unsupported). A new client gets its own lane, a function next to `playIntegrityLane`, chosen by a fact recorded on
 * its devices row when the server makes that row (a `platform` column then: a new migration). The Android lane is untouched by it.
 */
import { checkIntegrity, integrityHash } from "./integrity.js";
import { serviceAccount } from "./google.js";
import { observeStatements, tokenOf } from "./integrity_observe.js";
import { devHost } from "./verifiers.js";
import { REFRESH_MS, integrityEnforced, refusalAnswer, refusalOf, standingAdmits } from "./integrity_rules.js";

/** A test host with a test flag (DEV_ADS, DEV_BILLING, DEV_KIT; never the production domain): observe mode, as before. */
export const integrityExempt = (env, request) => devHost(request) && ["DEV_ADS", "DEV_BILLING", "DEV_KIT"].some((k) => env[k] === "1");

/**
 * Which admission rule holds for this caller. A bearer token comes from the app, and the app is the Android app; a website cookie is
 * the site. (Later: the lane recorded on the token's devices row.)
 */
export const laneOf = (ctx, request) => (request && request.headers && request.headers.get("Authorization") ? "android" : "site");

const refused = (why, verdict = null) => {
  const { status, error } = refusalAnswer(why);
  return { ok: false, status, body: { error, ...(error === "integrity_failed" ? { reason: why } : {}) }, why, verdict };
};
const admitted = (via) => ({ ok: true, via });

let warned = false;
function warnUnconfigured() {
  if (warned) return;
  warned = true;
  console.warn(JSON.stringify({ at: "integrity", error: "INTEGRITY_ENFORCE is 1 but PLAY_SERVICE_ACCOUNT is not set: every reward is refused (integrity_unavailable)" }));
}

/** The Android app's rule: Play Integrity. */
async function playIntegrityLane(ctx, request, action, ref, token) {
  const { d, env, id, dev, now } = ctx;
  if (!serviceAccount(env)) { warnUnconfigured(); return refused("unavailable"); } // fail closed: nobody can decode a token
  const sent = token === undefined ? tokenOf(request) : typeof token === "string" ? token : "";
  const row = dev ? await d.prepare("SELECT integrity, integrity_at FROM devices WHERE id = ? AND account_id = ?").bind(dev, id).first() : null;
  let kept = null;
  try { kept = row && row.integrity ? JSON.parse(row.integrity) : null; } catch { kept = null; }
  const standing = !!row && standingAdmits(kept, row.integrity_at, now);
  if (standing && (!sent || now - row.integrity_at < REFRESH_MS)) return admitted("standing");
  if (!sent) return refused("missing");
  const verdict = await checkIntegrity(env, { token: sent, requestHash: await integrityHash(action, ref) });
  if (verdict.state === "unconfigured") return refused("unavailable");
  if (verdict.state === "error") return standing ? admitted("standing") : refused("unavailable"); // says nothing about the phone
  const stmts = observeStatements(ctx, verdict, action); // kept on the device row and flagged, exactly as in observe mode
  if (stmts.length) await d.batch(stmts);
  const why = refusalOf(verdict);
  return why ? refused(why, verdict) : admitted("token");
}

/** Lane → its admission rule. A lane that is not here is refused under enforcement. */
const LANES = Object.freeze({ android: playIntegrityLane });

/**
 * May this call pay? `ctx`: appContext's ({ d, env, id, dev, now }). `token` overrides the header.
 * → { ok: true, observe: true }     enforcement is off (or a test host): nothing was read; the caller observes as before
 *   { ok: true, via }               admitted ("standing" or "token")
 *   { ok: false, status, body }     refused: answer `body` with `status` (or, for a sync, hold the rewards: sync.js)
 * Never throws: a failure of its own refuses (503 integrity_unavailable), it never pays.
 */
export async function admitReward(ctx, request, action, ref, { token } = {}) {
  if (!integrityEnforced(ctx.env) || integrityExempt(ctx.env, request)) return { ok: true, observe: true };
  const lane = LANES[laneOf(ctx, request)];
  if (!lane) return refused("unsupported");
  try {
    return await lane(ctx, request, action, typeof ref === "string" ? ref : "", token);
  } catch (e) {
    console.warn(JSON.stringify({ at: "integrity", error: String((e && e.message) || e).slice(0, 160) }));
    return refused("unavailable");
  }
}
