/**
 * Handing a sign-in over to the app (architecture section 5 and 4.10).
 *
 * THE GITHUB APP FLOW. GitHub has no native SDK, so the app opens a Chrome Custom Tab on the website's own
 * /api/auth/github/login with `app=1` and the S256 PKCE challenge of a verifier only the phone holds. The whole OAuth flow,
 * cookies included, runs in Chrome exactly as the website's (functions/api/auth/[provider]/*). At the end the callback does
 * not set the site's session cookie: it keeps who signed in under a one-time code (issueHandoff, 60 seconds, table
 * app_signin_codes: migrations/0009) and sends the tab to /app/auth/return?code=<code>, an App Link the app catches (or a
 * "Return to Shadoku" button on that page: public/app/auth/return.js). The app sends code and verifier to
 * POST /api/app/auth/github (or /auth/link), where redeemHandoff takes the row: once, and only with the right verifier.
 *
 * THE BROWSER BUILD (app.shadoku.net, 2026-12-08: the website's game moves into the app) has no Credential Manager and no App
 * Link, so it uses the same handoff for Google AND GitHub: a full-page visit to /api/auth/<provider>/login?app=1&web=1 with
 * the challenge, and the callback sends the browser to APP_ORIGIN/?signin_code=<code> (or ?signin_error=<why>), never to any
 * other address. The tab that started it holds the verifier; POST /api/app/auth/<provider> { code, verifier } as above.
 *
 * THE RESUME TICKET. A Play Games server auth code and a handoff code are good for ONE exchange. When the sign-in they prove
 * cannot go ahead yet (409 guest_progress: the player must agree first; 409 account_exists / linked_elsewhere: the app offers
 * to switch to that account), the answer carries `resume`: a sealed ticket naming that sign-in, good for 10 minutes and only
 * with the bearer token of the account that asked. The phone sends it in place of the proof ({ resume, leaveGuest: true }).
 */
import { seal, unseal, sha256b64u, randomToken } from "../auth.js";
import { APP_ORIGIN } from "./cors.js";

/** How long a handoff code lives. */
export const HANDOFF_SEC = 60;
/** How long a resume ticket lives. */
export const RESUME_SEC = 600;
/** The providers whose proof is spent by one exchange: their 409s carry a resume ticket. */
export const ONE_TIME = Object.freeze(new Set(["pgs", "github"]));
/** An S256 PKCE challenge (base64url of a SHA-256: 43 characters). */
export const CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
/** A PKCE verifier (RFC 7636: 43 to 128 unreserved characters). */
export const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const CODE_RE = /^[A-Za-z0-9_-]{43}$/;
const RESUME_AUD = "app-resume";

/** The page that hands a sign-in to the app (public/app/auth/return.html, an App Link): ?code=<code> or ?error=<why>. Relative:
 *  the callback's own origin, https://www.shadoku.net on the live site. */
export const appReturnUrl = (params) => `/app/auth/return?${new URLSearchParams(params)}`;
/** The browser build's return (web=1): its own origin with ?signin_code= or ?signin_error=, absolute and fixed (no caller picks it). */
export const webReturnUrl = (params) => `${APP_ORIGIN}/?${new URLSearchParams(Object.entries(params).map(([k, v]) => [`signin_${k}`, v]))}`;
export const handoffReturn = (web, params) => (web ? webReturnUrl(params) : appReturnUrl(params));
/** Which sign-ins can be handed over: GitHub (the Android app's Custom Tab, the browser build), Google in the browser build only
 *  (the Android app asks Credential Manager for an ID token). */
export const handoffAllowed = (provider, web) => provider === "github" || (web === true && provider === "google");

const now = (env) => (typeof env.NOW === "function" ? env.NOW() : Date.now());
const codeKey = (code) => sha256b64u(`shadoku-handoff|${code}`);
const short = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");

/**
 * The callback of an app flow: `who` signed in → a one-time code for the app, or null when it cannot be kept (no database,
 * migration 0009 not applied: the return page then tells the app it failed).
 */
export async function issueHandoff(env, { provider, sub, name = "", avatar = "", challenge }) {
  const d = env.SHADOKU_DB;
  if (!d || !CHALLENGE_RE.test(challenge || "")) return null;
  const code = randomToken(32);
  try {
    await d.prepare("INSERT INTO app_signin_codes (code, provider, sub, name, avatar, challenge, expires) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(await codeKey(code), provider, String(sub), short(name, 80), short(avatar, 300), challenge, now(env) + HANDOFF_SEC * 1000).run();
  } catch { return null; }
  return code;
}

/**
 * POST /api/app/auth/github's proof: { code, verifier } → who signed in, taking the code (it cannot be used again). A wrong
 * verifier leaves the code alone (the phone that holds the right one can still use it); a code past its 60 seconds is gone.
 * @returns {Promise<{ ok: true, provider: string, sub: string, name: string, avatar: string } | { ok: false, error: "unconfigured" | "invalid" }>}
 */
export async function redeemHandoff(env, provider, body) {
  const { code, verifier } = body || {};
  if (typeof code !== "string" || !CODE_RE.test(code) || typeof verifier !== "string" || !VERIFIER_RE.test(verifier)) return { ok: false, error: "invalid" };
  const d = env.SHADOKU_DB;
  if (!d) return { ok: false, error: "unconfigured" };
  let row;
  try {
    row = await d.prepare("DELETE FROM app_signin_codes WHERE code = ? AND provider = ? AND challenge = ? AND expires > ? RETURNING sub, name, avatar")
      .bind(await codeKey(code), provider, await sha256b64u(verifier), now(env)).first();
  } catch { return { ok: false, error: "unconfigured" }; } // migration 0009 not applied
  return row ? { ok: true, provider, sub: row.sub, name: row.name, avatar: row.avatar } : { ok: false, error: "invalid" };
}

/** A resume ticket for `who`, usable only with the bearer token of account `by`. */
export const sealResume = (env, who, by) =>
  seal(env, { aud: RESUME_AUD, provider: who.provider, sub: who.sub, name: short(who.name, 80), avatar: short(who.avatar, 300), by }, RESUME_SEC);

/** A resume ticket → who it names, when it is ours, current, for `provider` and sent by account `by`; else null. */
export async function openResume(env, ticket, provider, by) {
  if (typeof ticket !== "string" || ticket.length > 2048 || !by) return null;
  const t = await unseal(env, ticket);
  if (!t || t.aud !== RESUME_AUD || t.provider !== provider || t.by !== by || typeof t.sub !== "string") return null;
  return { ok: true, provider, sub: t.sub, name: short(t.name, 80), avatar: short(t.avatar, 300) };
}
