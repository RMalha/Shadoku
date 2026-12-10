/**
 * Solve proof (SEC-03, the author 2026-11-29: "solve events must carry proof"). A `solve` event names the board's final placements;
 * the server compares them with the case's answer, which it keeps itself (`case_answers`, migration 0016, filled by
 * `node scripts/app-case-index.mjs` from the case files: bundled cases, Story, the dailies at hand) or, for an Infinite board, reads
 * from the board's own body in KV. The phone already holds every answer (it checks a board itself), so the proof does not stop a
 * cheater who reads the case file: it stops a script that pays itself for boards it never opened, and it makes a forged solve a
 * deliberate act the logs can show.
 *
 * The event's field (the app sends it with every solve, architecture "solve proof", game/audit/full-check-2026-11-29/fix/api-contract.md):
 *   placements: { "<piece id>": [a, b], … }   every scapegoat (the case's suspects[].id), S. H. Adow ("S", the case's
 *                                              shadowSuspect.id) and each extra assassin (assassins[].id), on the pair the case
 *                                              file writes for it (suspects[].solution, shadow, assassins[].solution): the same
 *                                              two numbers, in the same order.
 * The verdict, kept on the `solves` row (column proof) and said in the event's answer:
 *   "ok"         the placements are the answer
 *   "missing"    no placements (every Play build 1.2.x: they predate the field)
 *   "wrong"      placements that are not the answer (also flagged: kind solve_proof)
 *   "unchecked"  the server has no answer for this case (a daily whose answer was not loaded yet)
 *
 * The switch is the setting SOLVE_PROOF (wrangler.toml [vars]; shipped "auto" since 2026-11-30, the author: "I want to make the app
 * public, so use what's best"):
 *   "observe" (absent, and anything unknown): every verdict is paid as before; "missing" and "wrong" are counted (solves.proof)
 *   "enforce": "missing" and "wrong" are refused for everyone (rejected, reason proof_missing / proof_wrong): nothing is written or
 *              paid, so the phone may send the event again with its placements.
 *   "auto":    enforce for the callers whose build sends placements, observe for the rest: the browser build (ctx.platform "web",
 *              the X-Shadoku-Platform header: claiming it only makes the rule stricter) and a device whose app version (devices.
 *              app_version, from /auth/guest and /auth/refresh) is at least SOLVE_PROOF_FROM (a setting, default PROOF_FROM:
 *              the first build that sends them), compared as numbers part by part. An older, unknown or unreadable version, and
 *              a caller with no device (a site cookie, a test token), is observed. The app reports its own version, so a script
 *              that claims an old one is still observed: "auto" is the bridge while Play 1.2.x is in use; switch to "enforce"
 *              once the old builds are gone (read solves.proof: "missing" rows from new versions should be none).
 * In every mode "unchecked" is paid: the server cannot hold a solve it cannot check against the player.
 */

import DAILY_CASES from "./daily_cases.js";
import PREVIOUS_ANSWERS from "./answers_previous.js";

/** The first app version that sends placements (Play 1.2.2 does not). SOLVE_PROOF_FROM overrides it. */
export const PROOF_FROM = "1.2.3";

/** → "enforce" | "auto" | "observe": the setting. */
export function proofMode(env) {
  const v = env ? String(env.SOLVE_PROOF || "").trim().toLowerCase() : "";
  return v === "enforce" || v === "auto" ? v : "observe";
}

/** "1.2.3 (7)", "1.10", "v2" → [1, 2, 3] / [1, 10] / [2]; anything else → null. */
export function versionParts(v) {
  const m = /^\s*v?(\d+(?:\.\d+)*)/i.exec(typeof v === "string" ? v.slice(0, 64) : "");
  const parts = m ? m[1].split(".") : [];
  return parts.length && parts.length <= 6 && parts.every((p) => p.length <= 6) ? parts.map(Number) : null;
}

/** → true when version `v` is `from` or later (missing parts count as 0), false when earlier, null when `v` cannot be read. */
export function versionAtLeast(v, from) {
  const a = versionParts(v), b = versionParts(from) || versionParts(PROOF_FROM);
  if (!a) return null;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i] || 0, y = b[i] || 0;
    if (x !== y) return x > y;
  }
  return true;
}

/** → "enforce" | "observe": the rule for this caller. `ctx`: appContext's ({ env, platform, appVersion }). */
export function proofRule(ctx) {
  const mode = proofMode(ctx && ctx.env);
  if (mode !== "auto") return mode;
  if (ctx.platform === "web") return "enforce";
  return versionAtLeast(ctx.appVersion, ctx.env.SOLVE_PROOF_FROM) === true ? "enforce" : "observe";
}

const pair = (v) => Array.isArray(v) && v.length === 2 && v.every((x) => Number.isInteger(x) && x >= 0 && x < 64);
const ID_RE = /^[A-Za-z]{1,2}$/;

/**
 * A case file (the engine's JSON) → its answer { "<piece id>": [a, b] } (scapegoats, S. H. Adow, extra assassins), or null when the
 * case does not say where everyone is. The one reader of the case format: scripts/app-case-index.mjs uses it too.
 */
export function answerOf(c) {
  if (!c || typeof c !== "object") return null;
  const out = {};
  const put = (id, at) => {
    if (typeof id !== "string" || !ID_RE.test(id) || !pair(at) || Object.hasOwn(out, id)) return false;
    out[id] = [at[0], at[1]];
    return true;
  };
  if (!Array.isArray(c.suspects) || !c.suspects.length) return null;
  for (const s of c.suspects) if (!s || !put(s.id, s.solution)) return null;
  const shadowId = c.shadowSuspect && typeof c.shadowSuspect.id === "string" ? c.shadowSuspect.id : "S";
  if (!put(shadowId, c.shadow)) return null;
  for (const a of Array.isArray(c.assassins) ? c.assassins : []) if (!a || !put(a.id, a.solution)) return null;
  return out;
}

/** The event's placements against the answer → "ok" | "missing" | "wrong" | "unchecked" (no answer). */
export function proofOf(answer, placements) {
  if (!answer) return "unchecked";
  if (placements === undefined || placements === null) return "missing";
  if (typeof placements !== "object" || Array.isArray(placements)) return "wrong";
  const ids = Object.keys(placements);
  if (ids.length !== Object.keys(answer).length || ids.length > 64) return "wrong";
  for (const id of ids) {
    const want = Object.hasOwn(answer, id) ? answer[id] : null, got = placements[id];
    if (!want || !pair(got) || got[0] !== want[0] || got[1] !== want[1]) return "wrong";
  }
  return "ok";
}

/**
 * The placements against every answer a case has had → the best verdict: "ok" when they match any of them (the current answer or an
 * earlier one, answers_previous.js: a remade board still on an older phone or browser), else what the current answer says.
 */
export function proofOfAny(answers, placements) {
  const list = (answers || []).filter(Boolean);
  if (!list.length) return "unchecked";
  return list.some((a) => proofOf(a, placements) === "ok") ? "ok" : proofOf(list[0], placements);
}

/** → true when this verdict may be paid for this caller (`ctx`: appContext's). */
export const proofPays = (ctx, proof) => proof === "ok" || proof === "unchecked" || proofRule(ctx) === "observe";

/** True once migration 0016 is applied (the table and the solves column come together). Remembered per isolate once it is. */
let seen = false;
export async function proofReady(d) {
  if (seen) return true;
  const row = await d.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'case_answers'").first();
  seen = !!row && row.n === 1;
  return seen;
}

/**
 * The answer the server keeps for a case (bundled, Story, daily) → object or null. A daily missing from case_answers is read from
 * the dailies the deployment carries (daily_cases.js, written by tools/release_daily.py at deploy time; `dailies` for the tests).
 */
export async function storedAnswer(d, caseId, dailies = DAILY_CASES) {
  const row = await d.prepare("SELECT answer FROM case_answers WHERE case_id = ?").bind(caseId).first();
  if (row) {
    try { return JSON.parse(row.answer); } catch { /* a broken row: try the deployment's copy */ }
  }
  return dailies && Object.hasOwn(dailies, caseId) ? answerOf(dailies[caseId]) : null;
}

/**
 * Every answer the server accepts for a case: the stored one (storedAnswer) first, then the earlier answers of a remade board
 * (answers_previous.js, generated by scripts/app-previous-answers.mjs). → [] when the server knows none (the solve is "unchecked").
 * When the stored answer is missing the earlier ones are not used alone: with nothing current to check, the solve stays unchecked.
 */
export async function storedAnswers(d, caseId, previous = PREVIOUS_ANSWERS, dailies = DAILY_CASES) {
  const now = await storedAnswer(d, caseId, dailies);
  if (!now) return [];
  return [now, ...(previous && Object.hasOwn(previous, caseId) ? previous[caseId] : [])];
}
