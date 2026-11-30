/**
 * Play Integrity ENFORCED on rewards (architecture 4.8 item 5, 4.26): the setting that switches it on, the one rule that says whether a
 * decoded verdict admits a reward, how long a kept verdict vouches for a phone, and the answer a refused call gets. Pure: no storage, no
 * Google, no request. The calls that use it: integrity_enforce.js (sync, the direct claims, the ad ticket) and admob.js (the ad claim).
 * Tests: `npm run test:verifiers`.
 *
 * THE SETTING, INTEGRITY_ENFORCE (wrangler.toml [vars]; functions/CLAUDE.md):
 *   unset, "" or "0"   observe mode, as built on 2026-11-28: verdicts are kept and flagged, nothing is refused
 *   "1"                enforce: an ad ticket, an ad claim and every reward-bearing call need a verdict this rule admits. And when
 *                      PLAY_SERVICE_ACCOUNT is missing (nobody to decode a token), EVERY such call is refused: fail closed, like the
 *                      other verifiers. The way to let rewards through on a deploy without the key is to set this back to "0".
 * A test host (localhost, a *.pages.dev preview) with DEV_ADS, DEV_BILLING or DEV_KIT stays in observe mode whatever this says.
 */

/** The actions whose token is enforced (their refs: integrity_enforce.js; the phone's twin list: app/src/native/integrityRules.js ACTIONS). */
export const ENFORCED_ACTIONS = Object.freeze(["sync", "ad_ticket", "ad_claim", "claim"]);

/** Is enforcement switched on? Only the exact value "1" switches it on: anything else is observe mode. */
export const integrityEnforced = (env) => String((env && env.INTEGRITY_ENFORCE) || "").trim() === "1";

/**
 * THE RULE (one place). A reward is admitted only on a verdict Google decoded for a token that is ours (our package, made for this
 * very call, under 10 minutes old: integrity.js checks those three and lists a failure in `why`), where:
 *   app      appIntegrity.appRecognitionVerdict is PLAY_RECOGNIZED: the binary is one Play distributes (a modified or re-signed APK,
 *            or a version Play never had, is UNRECOGNIZED_VERSION; UNEVALUATED when Play could not tell)
 *   device   deviceIntegrity.deviceRecognitionVerdict holds MEETS_DEVICE_INTEGRITY: a genuine, certified Android device with
 *            Play services (labels are cumulative: MEETS_STRONG_INTEGRITY comes with it). MEETS_BASIC_INTEGRITY alone (an unlocked
 *            bootloader, a rooted phone, an uncertified ROM) and MEETS_VIRTUAL_INTEGRITY (Google Play Games for PC, which this app is
 *            not published on) are refused.
 *   licence  accountDetails.appLicensingVerdict is NOT required (`licensed: false`). The app is free, so a licence proves nothing a
 *            PLAY_RECOGNIZED binary does not already: UNLICENSED is a genuine copy that was sideloaded (shared from another phone),
 *            UNEVALUATED mostly a phone with no Play account signed in. Neither is a fraud signal for ads. Kept on the device row, so
 *            it can be read before ever switching it on.
 */
export const RULE = Object.freeze({ app: "PLAY_RECOGNIZED", device: "MEETS_DEVICE_INTEGRITY", licensed: false });

/** What integrity.js lists in `why` about the token itself (not the phone): another app's, made for another call, too old. */
const TOKEN_WHY = Object.freeze(["package", "request", "stale"]);

/**
 * → "" when `verdict` (integrity.js checkIntegrity, or one kept on a devices row) admits a reward, else why not:
 *   missing      no token was sent
 *   invalid      Google could not decode it (not a token, or not one of our app's)
 *   token        decoded, but another app's, made for another call, or too old
 *   app | device | licence   the rule above
 *   unavailable  nothing can be said about the phone: Google could not be asked, or there is no service account
 */
export function refusalOf(verdict) {
  if (!verdict || typeof verdict !== "object") return "missing";
  switch (verdict.state) {
    case "missing": return "missing";
    case "error": case "unconfigured": return "unavailable";
    case "pass": case "fail": break;
    default: return "invalid";
  }
  const why = Array.isArray(verdict.why) ? verdict.why : [];
  if (why.some((w) => TOKEN_WHY.includes(w))) return "token";
  if (verdict.app !== RULE.app) return "app";
  if (!Array.isArray(verdict.device) || !verdict.device.includes(RULE.device)) return "device";
  if (RULE.licensed && verdict.licence !== "LICENSED") return "licence";
  return "";
}

/**
 * The answer to a refused call, the same everywhere. → { status, error }
 *   503 integrity_unavailable   Google could not be asked, or the server has no service account: try again later
 *   403 integrity_required      no token, and no recent verdict on this phone: send one
 *   403 integrity_unsupported   a caller no lane admits (a website session; architecture 4.26: the hook for other clients)
 *   403 integrity_failed        the verdict was not admitted (the body's `reason` says which part: invalid, token, app, device, licence)
 */
export function refusalAnswer(why) {
  if (why === "unavailable") return { status: 503, error: "integrity_unavailable" };
  if (why === "missing") return { status: 403, error: "integrity_required" };
  if (why === "unsupported") return { status: 403, error: "integrity_unsupported" };
  return { status: 403, error: "integrity_failed" };
}

/**
 * A verdict kept on the phone's devices row vouches for that phone this long after it was decoded, so a call that carries no token
 * (a sync between two tokens: the phone asks Play at most every 5 minutes) is still admitted. The bearer token names the device row,
 * so a kept pass vouches for that row only.
 */
export const STANDING_MS = 15 * 60 * 1000;
/** A token sent while the kept pass is younger than this is not decoded (Google's quota, and Play's per-phone limits): the pass stands. */
export const REFRESH_MS = 5 * 60 * 1000;

/** Does the verdict kept on a device row (`kept`: its parsed `integrity`, `at`: its `integrity_at`) still admit a reward at `now`? */
export function standingAdmits(kept, at, now) {
  const age = now - Number(at);
  return refusalOf(kept) === "" && Number.isFinite(age) && age >= 0 && age < STANDING_MS;
}
