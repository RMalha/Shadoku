/**
 * Who is signing in to the app (architecture 5): a proof the phone got from a sign-in provider → that provider's id for the
 * person. Like verifiers.js: one small interface, and everything that is not set up FAILS CLOSED ("unconfigured": the endpoint
 * answers 503 and nobody is signed in). The account that id belongs to is decided in accounts.js, never here.
 *
 *   google   an ID token from Android's Credential Manager ("Sign in with Google"), asked for with the SAME web client id the
 *            site uses (GOOGLE_CLIENT_ID): the token's `sub` is the one the website knows, so the player lands in the account
 *            they already have there. Checked here against Google's public keys: signature (RS256), issuer, audience, expiry.
 *   dev      a test player by codename, as /api/auth/dev/login makes them (the account "dev:<name>"): only with DEV_LOGIN=1 and
 *            only on localhost, so never on a deployed site.
 *   pgs      a Play Games Services v2 server auth code (the phone's requestServerSideAccess, asked for with PGS_CLIENT_ID): exchanged
 *            here at Google's token endpoint with PGS_CLIENT_SECRET, then Games API applications.verify for OUR game (PGS_APP_ID)
 *            says whose it is: the player id. The account is "pgs:<playerId>". A code is good for one exchange.
 *   github   a 60-second handoff code from the website's GitHub callback started by the app, with the PKCE verifier the phone
 *            kept (handoff.js redeemHandoff). Needs the site's GitHub settings (GITHUB_CLIENT_ID / _SECRET) and migration 0009.
 *
 * @typedef {{ ok: true, provider: string, sub: string, name: string, avatar: string } | { ok: false, error: "unconfigured" | "invalid" | "upstream" }} Identity
 */
import { USERNAME_RE, providerConfigured } from "../auth.js";
import { codenameIssue } from "../codename/index.js";
import { clock } from "./context.js";
import { redeemHandoff } from "./handoff.js";

const GOOGLE_CERTS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const GOOGLE_ISSUERS = ["accounts.google.com", "https://accounts.google.com"];
const CLOCK_SKEW_SEC = 120;
const KEYS_FRESH_MS = 3600 * 1000, KEYS_RETRY_MS = 60 * 1000;
/** A provider's id for a person, as it may stand in an account id ("<provider>:<sub>"). */
export const SUB_RE = /^[A-Za-z0-9_.-]{1,128}$/;

const no = (error) => ({ ok: false, error });
const bytes = (b64u) => Uint8Array.from(atob(b64u.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const part = (b64u) => JSON.parse(new TextDecoder().decode(bytes(b64u)));
const clean = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");

let cached = { at: 0, keys: [] }; // Google's signing keys, per isolate

/** → Google's current public keys (JWK). `again`: the token names a key we do not have: look once more, at most once a minute. */
async function googleKeys(env, again) {
  if (typeof env.GOOGLE_CERTS === "function") return (await env.GOOGLE_CERTS()).keys || []; // the tests' seam: a binding, never request data
  const age = Date.now() - cached.at;
  if (cached.keys.length && age < (again ? KEYS_RETRY_MS : KEYS_FRESH_MS)) return cached.keys;
  const res = await fetch(GOOGLE_CERTS_URL, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error(`google certs answered ${res.status}`);
  const body = await res.json();
  cached = { at: Date.now(), keys: Array.isArray(body.keys) ? body.keys : [] };
  return cached.keys;
}

/**
 * A JWT that Google signed (RS256, Google's public keys) → its claims. ONLY the signature is checked here: who it was made for
 * (aud), who made it (iss), when it ends (exp) and whom it names are the caller's to check, every time.
 * Used for a sign-in's ID token (below) and for the token Pub/Sub puts on a Play notification (play.js readNotification).
 * @returns {Promise<{ ok: true, claims: Record<string, unknown> } | { ok: false, error: "invalid" | "upstream" }>}
 */
export async function googleSignedClaims(env, jwt) {
  if (typeof jwt !== "string" || jwt.length > 4096) return no("invalid");
  const [h, p, s, extra] = jwt.split(".");
  if (!h || !p || !s || extra !== undefined) return no("invalid");
  let header, claims, signature;
  try { header = part(h); claims = part(p); signature = bytes(s); } catch { return no("invalid"); }
  if (!header || header.alg !== "RS256" || typeof header.kid !== "string" || !claims || typeof claims !== "object") return no("invalid");
  let jwk;
  try {
    const find = (keys) => keys.find((k) => k && k.kid === header.kid && k.kty === "RSA");
    jwk = find(await googleKeys(env, false)) || find(await googleKeys(env, true));
  } catch { return no("upstream"); }
  if (!jwk) return no("invalid");
  try {
    const key = await crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, new TextEncoder().encode(`${h}.${p}`)))) return no("invalid");
  } catch { return no("invalid"); }
  return { ok: true, claims };
}

/** → true when Google is the issuer and the token is inside its time (two minutes of clock difference allowed). */
export function googleClaimsCurrent(env, claims) {
  const now = clock(env) / 1000;
  return GOOGLE_ISSUERS.includes(claims.iss) && Number.isFinite(claims.exp) && claims.exp >= now - CLOCK_SKEW_SEC && !(Number.isFinite(claims.iat) && claims.iat > now + CLOCK_SKEW_SEC);
}

/** A Google ID token → who it names. @returns {Promise<Identity>} */
export async function verifyGoogleIdToken(env, idToken) {
  if (!env.GOOGLE_CLIENT_ID) return no("unconfigured");
  const signed = await googleSignedClaims(env, idToken);
  if (!signed.ok) return signed;
  const { claims } = signed;
  if (!googleClaimsCurrent(env, claims) || claims.aud !== env.GOOGLE_CLIENT_ID) return no("invalid"); // made for another app: not ours to accept
  if (typeof claims.sub !== "string" || !/^[0-9]{1,64}$/.test(claims.sub)) return no("invalid");
  return { ok: true, provider: "google", sub: claims.sub, name: clean(claims.name, 80), avatar: clean(claims.picture, 300) };
}

/* ───────────── Play Games ───────────── */
const PGS_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GAMES_API = "https://games.googleapis.com/games/v1";
const PGS_CODE_RE = /^[\x21-\x7e]{10,512}$/; // printable ASCII, no spaces
const PGS_PLAYER_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * A Play Games Services v2 server auth code → the player it was granted for. Three settings, all needed (else "unconfigured"):
 * PGS_CLIENT_ID (the web OAuth client the phone names as serverClientId), PGS_CLIENT_SECRET (its secret) and PGS_APP_ID (the
 * game's Play Games Services application id). Google answering "no" (a spent, expired or foreign code; a token for another
 * game) is "invalid"; Google not answering is "upstream". The player's name and picture are a courtesy: never required.
 * (`env.PGS_FETCH`, a function, is the tests' seam: a binding, never request data.)
 * @returns {Promise<Identity>}
 */
export async function verifyPgsCode(env, code) {
  if (!env.PGS_CLIENT_ID || !env.PGS_CLIENT_SECRET || !/^[0-9]{5,30}$/.test(env.PGS_APP_ID || "")) return no("unconfigured");
  if (typeof code !== "string" || !PGS_CODE_RE.test(code)) return no("invalid");
  const go = typeof env.PGS_FETCH === "function" ? env.PGS_FETCH : fetch;
  let access;
  try {
    const res = await go(PGS_TOKEN_URL, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      // an Android server auth code has no redirect address: Google expects it empty
      body: new URLSearchParams({ code, client_id: env.PGS_CLIENT_ID, client_secret: env.PGS_CLIENT_SECRET, grant_type: "authorization_code", redirect_uri: "" }).toString(),
    });
    if (res.status >= 500) return no("upstream");
    const token = await res.json().catch(() => ({}));
    if (!res.ok || typeof token.access_token !== "string") return no("invalid");
    access = token.access_token;
  } catch { return no("upstream"); }
  const auth = { headers: { Accept: "application/json", Authorization: `Bearer ${access}` } };
  let player;
  try { // whose token is it, for which game: Google's own answer, not anything the phone said
    const res = await go(`${GAMES_API}/applications/${env.PGS_APP_ID}/verify`, auth);
    if (res.status >= 500) return no("upstream");
    const body = await res.json().catch(() => ({}));
    if (!res.ok || typeof body.player_id !== "string" || !PGS_PLAYER_RE.test(body.player_id)) return no("invalid");
    player = body.player_id;
  } catch { return no("upstream"); }
  let name = "", avatar = "";
  try {
    const res = await go(`${GAMES_API}/players/me`, auth);
    const me = res.ok ? await res.json() : {};
    if (me && me.playerId === player) { name = clean(me.displayName, 80); avatar = /^https:\/\//.test(me.avatarImageUrl || "") ? clean(me.avatarImageUrl, 300) : ""; }
  } catch { /* the name is not needed */ }
  return { ok: true, provider: "pgs", sub: player, name, avatar };
}

/* ───────────── GitHub, handed over by the website's callback ───────────── */
/** { code, verifier } → who signed in on GitHub in the Custom Tab (handoff.js). @returns {Promise<Identity>} */
/** The browser build's Google sign-in: the website's own Google flow, handed over by a one-time code (handoff.js). */
async function verifyGoogleHandoff(env, body) {
  if (!providerConfigured(env, "google")) return no("unconfigured");
  return redeemHandoff(env, "google", body);
}

async function verifyGithubHandoff(env, body) {
  if (!providerConfigured(env, "github")) return no("unconfigured");
  return redeemHandoff(env, "github", body);
}

const localhost = (request) => /^(localhost|127\.0\.0\.1|\[::1\])$/.test(new URL(request.url).hostname);

/** A test player, by codename: the same account /api/auth/dev/login signs a browser in to. @returns {Identity} */
function verifyDev(env, request, name) {
  if (env.DEV_LOGIN !== "1" || !localhost(request)) return no("unconfigured");
  return typeof name === "string" && USERNAME_RE.test(name) && !codenameIssue(name) ? { ok: true, provider: "dev", sub: name.toLowerCase(), name, avatar: "" } : no("invalid");
}

/**
 * → who `body` proves the caller to be, for `provider`: body.idToken (google), body.code (pgs), body.code + body.verifier
 * (github), body.name (dev).
 * (`env.IDENTITY_VERIFIER`, an object, is the tests' seam for providers that are not built: bindings are never request data.)
 * @returns {Promise<Identity>}
 */
export async function verifyIdentity(env, request, provider, body) {
  let who;
  if (env.IDENTITY_VERIFIER && typeof env.IDENTITY_VERIFIER.verify === "function") who = await env.IDENTITY_VERIFIER.verify(provider, body);
  else if (provider === "google") who = body && typeof body.code === "string" ? await verifyGoogleHandoff(env, body) : await verifyGoogleIdToken(env, body.idToken);
  else if (provider === "pgs") who = await verifyPgsCode(env, body.code);
  else if (provider === "github") who = await verifyGithubHandoff(env, body);
  else if (provider === "dev") who = verifyDev(env, request, body.name);
  else who = no("unconfigured");
  if (!who || !who.ok) return no(who && ["unconfigured", "upstream"].includes(who.error) ? who.error : "invalid");
  // whatever verified it, the id must be fit to stand in an account id, and "guest" is never a provider
  if (who.provider !== provider || provider === "guest" || !/^[a-z]{2,12}$/.test(provider) || typeof who.sub !== "string" || !SUB_RE.test(who.sub)) return no("invalid");
  // a handed-over code is spent by one exchange: its 409s carry a resume ticket (accounts.js withResume), like Play Games' and GitHub's
  const oneTime = provider === "google" && !!body && typeof body.code === "string";
  return { ok: true, provider, sub: who.sub, name: clean(who.name, 80), avatar: clean(who.avatar, 300), ...(oneTime ? { oneTime: true } : {}) };
}

/** The HTTP status of a failed check. */
export const IDENTITY_FAIL = Object.freeze({ unconfigured: 503, upstream: 502, invalid: 401 });
