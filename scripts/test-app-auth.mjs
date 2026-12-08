// The app's sign-in backend (functions/api/app/auth/**, functions/_lib/app/accounts.js, identity.js, handoff.js, cors.js, the
// CORS part of functions/api/_middleware.js, and the app flow of the website's GitHub sign-in), tested in plain node:   npm run test:app-auth
// Like scripts/test-wallet.mjs: the endpoint handlers are called directly, against a SQLite database with the real migrations/
// applied and a clock the test moves. What is checked, above all: a token is only ever what the server issued for a device that
// still stands; a cookie never signs the app's origin in; a guest who signs in keeps what they had, once; and no number of
// guest accounts can pay an account twice for what pays once. Play Games and GitHub are played by stand-ins (a PGS_FETCH binding
// for Google's token endpoint and the Games API; GitHub's token endpoint and API answered in place of `fetch`). The website's
// GitHub sign-in in a real browser: scripts/e2e-github-signin.mjs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openD1 } from "./lib/d1-sqlite.mjs";
import { seal, unseal, readSession, endSessions, randomToken, sha256b64u } from "../functions/_lib/auth.js";
import { sealAppToken, eraseAppAccount, appDoor, APP_TOKEN_SEC } from "../functions/_lib/app/context.js";
import { signIn as signInCore } from "../functions/_lib/app/accounts.js";
import { post, newOp } from "../functions/_lib/app/ledger.js";
import { APP_ORIGIN } from "../functions/_lib/app/cors.js";
import * as eco from "../functions/_lib/app/economy.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOUR = 3600 * 1000, DAY = 24 * HOUR;
const SITE = "https://www.shadoku.net", LOCAL = "http://localhost:8788";

let n = 0; const bad = [];
const ok = (what, cond) => { n++; if (!cond) bad.push(what); };
const eq = (what, got, want) => ok(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`, JSON.stringify(got) === JSON.stringify(want));

/* ───────────── harness ───────────── */
const d1 = openD1(path.join(ROOT, "migrations"));
let NOW = Date.UTC(2026, 10, 16, 12); // Monday 2026-11-16, 12:00 UTC
const kv = new Map(); // a stand-in for the site's KV namespace (deleted accounts, codenames)
const KV = { get: async (k, type) => (kv.has(k) ? (type === "json" ? JSON.parse(kv.get(k)) : kv.get(k)) : null), put: async (k, v) => { kv.set(k, String(v)); }, delete: async (k) => { kv.delete(k); } };

// Google, for the tests: our own signing key, published the way Google publishes its keys
const CLIENT = "1234-shadoku.apps.googleusercontent.com";
const rsa = () => crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
const google = await rsa(), stranger = await rsa();
const certs = { keys: [{ ...(await crypto.subtle.exportKey("jwk", google.publicKey)), kid: "k1", use: "sig", alg: "RS256" }] };
const b64 = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
async function idToken(sub, { key = google.privateKey, kid = "k1", alg = "RS256", ...claims } = {}) {
  const now = Math.floor(NOW / 1000);
  const head = b64({ alg, kid, typ: "JWT" }), body = b64({ iss: "https://accounts.google.com", aud: CLIENT, sub: String(sub), name: `Player ${sub}`, picture: "https://lh3.googleusercontent.com/a/x", iat: now - 5, exp: now + 3600, ...claims });
  return `${head}.${body}.${Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, Buffer.from(`${head}.${body}`))).toString("base64url")}`;
}
// Play Games, for the tests: Google's token endpoint and the Games API, as identity.js reaches them through the PGS_FETCH binding.
// A code is good once, for the game it was granted for; its access token says whose it is.
const PGS_CLIENT = "5678-pgs.apps.googleusercontent.com", PGS_APP = "987654321";
const pgsCodes = new Map(), pgsTokens = new Map();
let pgsDown = "", pgsSeen = [];
const pgsCode = (player, app = PGS_APP) => { const c = `4/0A${crypto.randomUUID().replace(/-/g, "")}`; pgsCodes.set(c, { player, app }); return c; };
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
async function PGS_FETCH(url, init = {}) {
  if (url === "https://oauth2.googleapis.com/token") {
    if (pgsDown === "token") return reply(503, {});
    const f = new URLSearchParams(String(init.body));
    pgsSeen.push(Object.fromEntries(f));
    const c = pgsCodes.get(f.get("code"));
    if (f.get("client_id") !== PGS_CLIENT || f.get("client_secret") !== "pgs-secret" || f.get("grant_type") !== "authorization_code" || !c || c.used) return reply(400, { error: "invalid_grant" });
    c.used = true;
    const at = `ya29.${crypto.randomUUID()}`;
    pgsTokens.set(at, c);
    return reply(200, { access_token: at, expires_in: 3599, token_type: "Bearer" });
  }
  if (pgsDown === "games") return reply(500, {});
  const t = pgsTokens.get(String(new Headers(init.headers).get("Authorization") || "").replace(/^Bearer /, ""));
  const m = /^https:\/\/games\.googleapis\.com\/games\/v1\/applications\/([0-9]+)\/verify$/.exec(url);
  if (m) return !t ? reply(401, {}) : m[1] !== t.app ? reply(403, { error: { message: "not this game" } }) : reply(200, { kind: "games#applicationVerifyResponse", player_id: t.player });
  if (url === "https://games.googleapis.com/games/v1/players/me") return t ? reply(200, { playerId: t.player, displayName: `Gamer ${t.player}`, avatarImageUrl: "https://lh3.googleusercontent.com/g" }) : reply(401, {});
  return reply(404, {});
}
// GitHub, for the tests: its token endpoint (which checks the website's PKCE verifier against the challenge of the consent
// page) and its API, answered in place of the network. Everything else still goes to the real fetch.
const GH = { users: { 5150: { id: 5150, login: "octo", name: "Octo Cat", avatar_url: "https://avatars.githubusercontent.com/u/5150" }, 6060: { id: 6060, login: "hub6060", name: "", avatar_url: "" } }, codes: new Map() };
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u === "https://github.com/login/oauth/access_token") {
    const f = new URLSearchParams(String(init.body)), c = GH.codes.get(f.get("code"));
    GH.codes.delete(f.get("code"));
    const fine = c && f.get("client_id") === "gh-client" && f.get("client_secret") === "gh-secret" && f.get("redirect_uri") === `${SITE}/api/auth/github/callback` && (await sha256b64u(f.get("code_verifier") || "")) === c.challenge;
    return reply(200, fine ? { access_token: `gho_${c.user}`, token_type: "bearer", scope: "read:user,user:email" } : { error: "bad_verification_code" });
  }
  if (u.startsWith("https://api.github.com/user")) {
    const who = GH.users[String(new Headers(init.headers).get("Authorization") || "").replace("Bearer gho_", "")];
    if (!who) return reply(401, { message: "Bad credentials" });
    return reply(200, u.endsWith("/emails") ? [{ email: `${who.login}@example.com`, primary: true, verified: true }] : who);
  }
  return realFetch(url, init);
};
// another provider, for the rules of linking alone: a verifier the tests bring (a binding: identity.js IDENTITY_VERIFIER)
const OTHER = { IDENTITY_VERIFIER: { verify: async (provider, body) => (typeof body.sub === "string" ? { ok: true, provider: body.as || provider, sub: body.sub, name: "Linked" } : { ok: false, error: "invalid" }) } };

const baseEnv = {
  SHADOKU_DB: d1, SHADOKU_KV: KV, SESSION_SECRET: "test-secret-".repeat(4), NOW: () => NOW, GOOGLE_CLIENT_ID: CLIENT, GOOGLE_CERTS: async () => certs,
  PGS_CLIENT_ID: PGS_CLIENT, PGS_CLIENT_SECRET: "pgs-secret", PGS_APP_ID: PGS_APP, PGS_FETCH, GITHUB_CLIENT_ID: "gh-client", GITHUB_CLIENT_SECRET: "gh-secret",
};
const today = () => eco.dayKey(NOW);

const ROUTES = {
  "POST /auth/guest": "auth/guest.js", "POST /auth/google": "auth/google.js", "POST /auth/pgs": "auth/pgs.js", "POST /auth/github": "auth/github.js", "POST /auth/dev": "auth/dev.js", "POST /auth/link": "auth/link.js", "POST /auth/refresh": "auth/refresh.js", "POST /auth/logout": "auth/logout.js",
  "POST /devices": "devices.js", "GET /bootstrap": "bootstrap.js", "POST /sync": "sync.js", "GET /wallet": "wallet.js", "POST /shop/buy": "shop/buy.js", "POST /streak/claim": "streak/claim.js",
  "POST /social/open": "social/open.js", "POST /social/claim": "social/claim.js",
};
let IP = 0; // each section calls from its own address, so one section's sign-ins never use up another's rate limit
const section = () => { IP++; };
const handlerOf = async (route) => { const [method] = route.split(" "); return (await import(pathToFileURL(path.join(ROOT, "functions", "api", "app", ROUTES[route])).href))[`onRequest${method[0]}${method.slice(1).toLowerCase()}`]; };
const requestOf = (route, { token, body, headers = {}, host = SITE } = {}) => {
  const [method, pattern] = route.split(" ");
  const h = new Headers({ "CF-Connecting-IP": `10.0.0.${IP}`, ...headers });
  if (token) h.set("Authorization", `Bearer ${token}`);
  return new Request(host + "/api/app" + pattern, { method, headers: h, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
};
/** Calls an endpoint as the app would, with the bearer `token` (none: no session). → { status, body, headers } */
async function call(route, opt = {}) {
  const res = await (await handlerOf(route))({ request: requestOf(route, opt), env: { ...baseEnv, ...(opt.env || {}) }, params: {} });
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
}
/** The calls as truly simultaneous requests (scripts/test-wallet.mjs atOnce): all of them reach each write before any is let through. */
async function atOnce(calls) {
  d1.hold();
  let settled = 0;
  const running = calls.map((start) => start().finally(() => { settled++; }));
  while (settled < calls.length) {
    for (let i = 0; i < 300 && d1.waiting() + settled < calls.length; i++) await new Promise((r) => setTimeout(r, 1));
    d1.release();
    await new Promise((r) => setImmediate(r));
  }
  d1.release(true);
  return Promise.all(running);
}

const rows = (sql, ...binds) => d1.raw.prepare(sql).all(...binds);
const one = (sql, ...binds) => rows(sql, ...binds)[0];
const wallet = (id) => one("SELECT coins, hints FROM wallets WHERE account_id = ?", id) || { coins: 0, hints: 0 };
const coins = (id) => wallet(id).coins;
const account = (id) => one("SELECT kind, merged_into, merge_how, banned, tz_offset, birth_year FROM accounts WHERE id = ?", id);
const uid = () => crypto.randomUUID();
const solveEv = (caseId, extra = {}) => ({ eventId: uid(), type: "solve", caseId, seconds: 300, hints: 0, ...extra });
const sync = (token, events, extra = {}) => call("POST /sync", { token, body: { events, ...extra } });
const results = (r) => r.body.results.map((x) => x.result).join();
const state = async (token) => (await call("GET /wallet", { token })).body.state;
const guest = async (body = {}, opt = {}) => (await call("POST /auth/guest", { body, ...opt })).body;
const signIn = async (sub, opt = {}) => call("POST /auth/google", { ...opt, body: { idToken: await idToken(sub), ...(opt.body || {}) } });
const pgs = (code, opt = {}) => call("POST /auth/pgs", { ...opt, body: { code, ...(opt.body || {}) } });
/** The website's own sign-in endpoints (functions/api/auth/[provider]/login.js, callback.js), as a browser calls them. */
async function siteAuth(file, query, { cookie = "", env = {}, provider = "github" } = {}) {
  const { onRequestGet } = await import(pathToFileURL(path.join(ROOT, "functions", "api", "auth", "[provider]", file)).href);
  const h = new Headers({ "CF-Connecting-IP": `10.0.0.${IP}` });
  if (cookie) h.set("Cookie", cookie);
  return onRequestGet({ request: new Request(`${SITE}/api/auth/${provider}/${file.replace(".js", "")}${query}`, { headers: h }), env: { ...baseEnv, ...env }, params: { provider } });
}
const cookieValue = (setCookie) => setCookie.split(";")[0].slice(setCookie.indexOf("=") + 1);
/** The GitHub app flow in the Custom Tab: the app's start, GitHub's consent (GITHUB stand-in), the callback. → where it ends. */
async function githubTab(user, { verifier = randomToken(48), challenge = "", deny = false } = {}) {
  const start = await siteAuth("login.js", `?app=1&code_challenge=${challenge || (await sha256b64u(verifier))}`);
  const to = new URL(start.headers.get("Location"));
  const cookie = start.headers.get("Set-Cookie").split(";")[0];
  const ghCode = `gh_${crypto.randomUUID()}`; // the player signs in on GitHub and agrees: GitHub's code, bound to the server's challenge
  GH.codes.set(ghCode, { user, challenge: to.searchParams.get("code_challenge") });
  const back = await siteAuth("callback.js", deny ? `?error=access_denied&state=${to.searchParams.get("state")}` : `?code=${ghCode}&state=${to.searchParams.get("state")}`, { cookie });
  const where = new URL(back.headers.get("Location"), SITE);
  return { start, to, back, where, code: where.searchParams.get("code"), verifier, cookies: back.headers.getSetCookie() };
}
const setConfig = (k, v) => d1.raw.prepare("INSERT INTO app_config (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v").run(k, JSON.stringify(v));
const dropConfig = (k) => d1.raw.prepare("DELETE FROM app_config WHERE k = ?").run(k);
/** What a player sees of their file: the part of the state that must survive a sign-in unchanged. */
const file = (s) => ({ coins: s.coins, hints: s.hints, hintsToday: s.hintsToday, inventory: s.inventory, streak: s.streak, quests: s.quests, social: s.social, entitlements: s.entitlements });

// the server's case index and two test goods
const CASES = { tut1: ["tutorial", "Tutorial", 5], tut2: ["tutorial", "Tutorial", 5], e1: ["story", "Easy", 7], e2: ["story", "Easy", 7], e3: ["story", "Easy", 7], m1: ["classic", "Medium", 8], x1: ["story", "Expert", 10], x2: ["story", "Expert", 10], x3: ["story", "Expert", 10] };
for (const [id, [mode, difficulty, size]] of Object.entries(CASES)) d1.raw.prepare("INSERT INTO case_index (case_id, mode, difficulty, size) VALUES (?, ?, ?, ?)").run(id, mode, difficulty, size);
// a tutorial nobody solves here, so the "every tutorial contract" achievement (25 coins) stays out of these totals (scripts/test-app-achievements.mjs tests it); a tutorial solve itself pays nothing, so x2 and x3 (Expert, 25 each) stand in as coin sources
d1.raw.prepare("INSERT INTO case_index (case_id, mode, difficulty, size) VALUES ('tut_never', 'tutorial', 'Tutorial', 5)").run();
d1.raw.prepare("INSERT INTO items (id, kind, rarity, price_coins, data) VALUES ('hints3', 'hint_bundle', '', 25, '{\"hints\":3}'), ('hints35', 'hint_bundle', '', 30, '{\"hints\":4}')").run();
setConfig("daily_quests", 50); setConfig("weekly_quests", 50); // every quest dealt to everyone: an account's quests do not depend on its id

/** A guest's afternoon: four contracts (75), a hint, the Daily Reward (a Silver Pack), a social visit (20), three hints bought (25). → 70 coins, 3 hints, 1 pack */
async function afternoon(token) {
  const outbox = [solveEv("x2"), solveEv("x3"), solveEv("e1"), solveEv("m1"), { eventId: uid(), type: "hint_use", caseId: "e1" }];
  await sync(token, outbox);
  await call("POST /streak/claim", { token, body: { date: today() } });
  await call("POST /social/open", { token, body: { network: "instagram" } });
  await call("POST /social/claim", { token, body: { network: "instagram" } });
  await call("POST /shop/buy", { token, body: { itemId: "hints3", requestId: uid() } });
  return outbox;
}

/* ───────────── a guest account: made by the server, with a device and a token ───────────── */
{
  section();
  const res = await call("POST /auth/guest", { body: { installId: "install-0001", appVersion: "1.1.0 (2)", tz: 60, birthYear: 1990 } }), g = res.body;
  eq("a guest account is made", [res.status, /^guest:[0-9a-f-]{36}$/.test(g.account.id), g.account.kind, g.account.provider, typeof g.token, g.expires > Date.now() + 29 * DAY], [200, true, "guest", "guest", "string", true]);
  eq("…with its row (the year of birth it sent is not kept: it stays on the phone), an empty wallet and a device", [account(g.account.id), wallet(g.account.id), one("SELECT account_id, install_id, app_version, revoked_at FROM devices WHERE id = ?", g.device)],
    [{ kind: "guest", merged_into: null, merge_how: null, banned: 0, tz_offset: 60, birth_year: null }, { coins: 0, hints: 0 }, { account_id: g.account.id, install_id: "install-0001", app_version: "1.1.0 (2)", revoked_at: null }]);
  const payload = await unseal(baseEnv, g.token);
  eq("the token is the app's, names the account and its device, and lasts 30 days", [payload.id, payload.aud, payload.dev, payload.provider, payload.exp - Math.floor(payload.iat / 1000)], [g.account.id, "app", g.device, "guest", APP_TOKEN_SEC]);
  ok("no cookie is set", !res.headers.get("Set-Cookie"));
  const boot = await call("GET /bootstrap", { token: g.token });
  eq("the token opens the account", [boot.status, boot.body.account.id, boot.body.account.kind, boot.body.account.signIns, boot.body.account.device, boot.body.state.coins], [200, g.account.id, "guest", [], g.device, 0]);
  eq("the site's cookie reader refuses it", await readSession(new Request(SITE, { headers: { Cookie: `__Host-sh_session=${g.token}` } }), baseEnv), null);
  const g2 = await guest({ tz: "noon", birthYear: 3000, installId: "x", appVersion: "<script>" });
  eq("every call makes another account; what does not fit is left out", [g2.account.id !== g.account.id, account(g2.account.id).tz_offset, account(g2.account.id).birth_year, one("SELECT install_id, app_version FROM devices WHERE id = ?", g2.device)], [true, 0, null, { install_id: "", app_version: "" }]);
  eq("a body that is not JSON → 400", (await call("POST /auth/guest", { body: "guest=1" })).status, 400);
  eq("a guest id cannot be chosen", /^guest:[0-9a-f-]{36}$/.test((await guest({ id: "guest:mine", account: "google:1", kind: "full", coins: 999 })).account.id), true);
  eq("…and starts with nothing", one("SELECT COUNT(*) AS n FROM ledger").n, 0);
  eq("without the database → 503", (await call("POST /auth/guest", { body: {}, env: { SHADOKU_DB: undefined } })).status, 503);

  section();
  setConfig("guests_per_address_hour", 3);
  const burst = []; for (let i = 0; i < 5; i++) burst.push((await call("POST /auth/guest", { body: {} })).status);
  eq("guest accounts are limited per address", burst, [200, 200, 200, 429, 429]);
  dropConfig("guests_per_address_hour");
  const same = []; for (let i = 0; i < 7; i++) { section(); same.push((await call("POST /auth/guest", { body: { installId: "install-0002" } })).status); }
  eq("…and per install, whatever the address", same, [200, 200, 200, 200, 200, 429, 429]);
}

/* ───────────── tokens and devices: renewal, sign-out, a device that is not the token's ───────────── */
{
  section();
  const g = await guest(), id = g.account.id;
  await sync(g.token, [solveEv("x1")]);
  const r = await call("POST /auth/refresh", { token: g.token, body: { appVersion: "1.2.0" } });
  eq("a token is renewed for the same account and device", [r.status, r.body.account, r.body.device, (await unseal(baseEnv, r.body.token)).dev, one("SELECT app_version FROM devices WHERE id = ?", g.device).app_version], [200, g.account, g.device, g.device, "1.2.0"]);
  eq("…and opens the same wallet", [(await state(r.body.token)).coins, (await state(g.token)).coins], [25, 25]);
  const old = await sealAppToken(baseEnv, { id, dev: g.device, provider: "guest" }, -40 * DAY / 1000);
  eq("a token that ran out opens nothing", (await call("GET /wallet", { token: old })).status, 401);
  const back = await call("POST /auth/refresh", { token: old });
  eq("…but its guest, back after six weeks, renews it and still has the account", [back.status, back.body.account.id, (await state(back.body.token)).coins], [200, id, 25]);
  eq("a token that ran out more than a year ago is not renewed", (await call("POST /auth/refresh", { token: await sealAppToken(baseEnv, { id, dev: g.device }, -400 * DAY / 1000) })).status, 401);
  eq("nor a tampered one, nor none, nor a site cookie's", [(await call("POST /auth/refresh", { token: `${g.token.slice(0, -3)}AAA` })).status, (await call("POST /auth/refresh")).status, (await call("POST /auth/refresh", { token: await seal(baseEnv, { id }, 3600) })).status], [401, 401, 401]);
  const forged = `${b64({ id: "google:rich", aud: "app", dev: g.device, exp: 9e9 })}.${g.token.split(".")[1]}`;
  eq("another payload under a real signature → 401", [(await call("POST /auth/refresh", { token: forged })).status, (await call("GET /wallet", { token: forged })).status], [401, 401]);

  // the device decides
  const other = await guest();
  eq("a token that names another account's device is refused", [(await call("GET /wallet", { token: await sealAppToken(baseEnv, { id, dev: other.device }) })).body.error, (await call("POST /auth/refresh", { token: await sealAppToken(baseEnv, { id, dev: other.device }) })).body.error], ["revoked", "revoked"]);
  eq("…and one that names no known device", (await call("GET /wallet", { token: await sealAppToken(baseEnv, { id, dev: uid() }) })).body.error, "revoked");
  const seen = () => one("SELECT last_seen FROM devices WHERE id = ?", g.device).last_seen;
  const first = seen();
  NOW += 10 * 60 * 1000; await state(g.token);
  const soon = seen();
  NOW += 2 * HOUR; await state(g.token);
  eq("the device is seen (noted once an hour)", [soon === first, seen()], [true, NOW]);
  eq("the push token is kept on the device", [(await call("POST /devices", { token: g.token, body: { fcmToken: "fcm:Token_1-x", appVersion: "1.3.0" } })).status, one("SELECT fcm_token, app_version FROM devices WHERE id = ?", g.device)], [200, { fcm_token: "fcm:Token_1-x", app_version: "1.3.0" }]);
  eq("…left alone when it is not sent, refused when it is not one", [(await call("POST /devices", { token: g.token, body: { appVersion: "1.3.1" } })).status, one("SELECT fcm_token FROM devices WHERE id = ?", g.device).fcm_token, (await call("POST /devices", { token: g.token, body: { fcmToken: "a b" } })).status, (await call("POST /devices", { token: g.token, body: { fcmToken: 5 } })).status], [200, "fcm:Token_1-x", 400, 400]);
  eq("a session without a device has none to note", (await call("POST /devices", { token: await sealAppToken(baseEnv, { id: other.account.id }), body: { fcmToken: "x" } })).body.error, "no_device");

  const out = await call("POST /auth/logout", { token: g.token });
  eq("signing out revokes the device", [out.status, one("SELECT revoked_at, fcm_token FROM devices WHERE id = ?", g.device)], [200, { revoked_at: NOW, fcm_token: "" }]);
  eq("…and with it every token that names it, renewed ones too", [(await call("GET /wallet", { token: g.token })).body.error, (await call("GET /wallet", { token: r.body.token })).body.error, (await sync(back.body.token, [solveEv("e1")])).body.error, (await call("POST /auth/refresh", { token: g.token })).body.error], ["revoked", "revoked", "revoked", "revoked"]);
  eq("…and nothing moved after it", coins(id), 25);
  eq("another phone's session is not touched", (await call("GET /wallet", { token: other.token })).status, 200);

  d1.raw.prepare("UPDATE accounts SET banned = 1 WHERE id = ?").run(other.account.id);
  eq("a banned account renews nothing", [(await call("POST /auth/refresh", { token: other.token })).status, (await call("GET /wallet", { token: other.token })).status], [403, 403]);

  // an account deleted since the token was made (DELETE /api/account: endSessions, then the erasure)
  const gone = await guest();
  await sync(gone.token, [solveEv("x1")]);
  await endSessions(baseEnv, gone.account.id);
  eq("a deleted account's token opens nothing and renews nothing", [(await call("GET /wallet", { token: gone.token })).status, (await call("POST /auth/refresh", { token: gone.token })).status], [401, 401]);
  await eraseAppAccount(baseEnv, gone.account.id);
  eq("…and its device is erased with it", [one("SELECT COUNT(*) AS n FROM devices WHERE id = ?", gone.device).n, account(gone.account.id)], [0, undefined]);
}

/* ───────────── the outbox, replayed: the same batch twice leaves the balance unchanged ───────────── */
{
  section();
  const g = await guest(), id = g.account.id;
  const batch = [solveEv("tut1", { reward: 9999, coins: 9999 }), solveEv("e1"), solveEv("m1"), solveEv("x1"), { eventId: uid(), type: "hint_use", caseId: "e1" }, { eventId: uid(), type: "streak_claim", date: today() }];
  const first = await sync(g.token, batch, { coins: 5000 });
  eq("the phone's outbox is priced by the server", [first.status, results(first), first.body.results.slice(0, 4).map((x) => x.reward), first.body.state.coins, coins(id)], [200, "ok,ok,ok,ok,ok,ok", [0, 10, 15, 25], 50, 50]);
  const before = JSON.stringify([rows("SELECT * FROM ledger WHERE account_id = ? ORDER BY seq", id), file(await state(g.token))]);
  const second = await sync(g.token, batch), third = await sync(g.token, batch);
  eq("the same batch a second and a third time: every event is a duplicate", [results(second), results(third)], ["duplicate,duplicate,duplicate,duplicate,duplicate,duplicate", "duplicate,duplicate,duplicate,duplicate,duplicate,duplicate"]);
  eq("…the balance is unchanged", [coins(id), third.body.state.coins, wallet(id).hints], [50, 50, 0]);
  ok("…and so is everything else: the ledger, the pack, the streak, the quests, the day's hints", before === JSON.stringify([rows("SELECT * FROM ledger WHERE account_id = ? ORDER BY seq", id), file(await state(g.token))]));
  const racing = await atOnce([() => sync(g.token, batch), () => sync(g.token, batch), () => sync(g.token, [solveEv("e2")]), () => sync(g.token, [solveEv("e2")])]);
  eq("…also when resends arrive at once", [racing.slice(0, 2).map(results).every((x) => x === "duplicate,duplicate,duplicate,duplicate,duplicate,duplicate"), racing.slice(2).map(results).sort().join(), coins(id)], [true, "duplicate,ok", 60]);
  const renewed = (await call("POST /auth/refresh", { token: g.token })).body.token;
  eq("a renewed token replays nothing either", [results(await sync(renewed, batch)), coins(id)], ["duplicate,duplicate,duplicate,duplicate,duplicate,duplicate", 60]);
}

/* ───────────── Google's ID token: checked before anybody is signed in ───────────── */
{
  section();
  const post = async (token, env = {}) => { const r = await call("POST /auth/google", { body: { idToken: token }, env }); return r.status === 200 ? r.body.account.id : `${r.status} ${r.body.error}`; };
  eq("a token Google signed for our client signs in", await post(await idToken(9001)), "google:9001");
  eq("…the accounts.google.com issuer without https too", await post(await idToken(9001, { iss: "accounts.google.com" })), "google:9001");
  eq("signed by someone else → 401", await post(await idToken(9001, { key: stranger.privateKey })), "401 invalid");
  eq("made for another app → 401", await post(await idToken(9001, { aud: "other.apps.googleusercontent.com" })), "401 invalid");
  eq("from another issuer → 401", await post(await idToken(9001, { iss: "https://accounts.example.com" })), "401 invalid");
  eq("expired → 401", await post(await idToken(9001, { exp: Math.floor(NOW / 1000) - 600 })), "401 invalid");
  eq("issued in the future → 401", await post(await idToken(9001, { iat: Math.floor(NOW / 1000) + 3600 })), "401 invalid");
  eq("a key Google does not publish → 401", await post(await idToken(9001, { kid: "k9" })), "401 invalid");
  eq("an unsigned token (alg none) → 401", await post(`${b64({ alg: "none", kid: "k1" })}.${b64({ iss: "https://accounts.google.com", aud: CLIENT, sub: "9001", exp: 9e9 })}.`), "401 invalid");
  eq("HS256 with the public key as the secret → 401", await post(await idToken(9001, { alg: "HS256" })), "401 invalid");
  const real = await idToken(9001), [h, , s] = real.split(".");
  eq("another person's claims under a real signature → 401", await post(`${h}.${b64({ iss: "https://accounts.google.com", aud: CLIENT, sub: "1", exp: 9e9 })}.${s}`), "401 invalid");
  eq("a sub that is not Google's → 401", [await post(await idToken("9001:admin")), await post(await idToken("guest"))], ["401 invalid", "401 invalid"]);
  eq("garbage, nothing, a number → 401", [await post("abc"), await post(undefined), await post(5), await post("a.b.c.d")], ["401 invalid", "401 invalid", "401 invalid", "401 invalid"]);
  eq("Google's keys cannot be fetched → 502, nobody signed in", await post(real, { GOOGLE_CERTS: async () => { throw new Error("down"); } }), "502 upstream");
  eq("without GOOGLE_CLIENT_ID → 503", await post(real, { GOOGLE_CLIENT_ID: "" }), "503 signin_unavailable");
  eq("a body that is not JSON → 400", (await call("POST /auth/google", { body: "idToken=x" })).status, 400);
  eq("only one account came of all that", rows("SELECT id FROM accounts WHERE id LIKE 'google:%'").map((a) => a.id), ["google:9001"]);

  // the test sign-in: DEV_LOGIN=1 and localhost, or it does not exist
  const dev = (opt) => call("POST /auth/dev", { body: { name: "Agent_7" }, ...opt });
  eq("the test sign-in does not exist without DEV_LOGIN, nor away from localhost", [(await dev()).status, (await dev({ env: { DEV_LOGIN: "1" } })).status, (await dev({ env: { DEV_LOGIN: "1" }, host: "https://app-phase-2.shadoku.pages.dev" })).status], [404, 404, 404]);
  const d = await dev({ env: { DEV_LOGIN: "1" }, host: LOCAL });
  eq("…on localhost it signs in the test player /api/auth/dev/login makes", [d.status, d.body.account, (await call("POST /auth/dev", { body: { name: "x" }, env: { DEV_LOGIN: "1" }, host: LOCAL })).status], [200, { id: "dev:agent_7", kind: "full", provider: "dev", name: "" }, 401]);
  eq("a provider that does not exist signs nobody in", [(await call("POST /auth/link", { token: d.body.token, body: { provider: "apple", code: "x" } })).status, (await call("POST /auth/link", { token: d.body.token, body: { provider: "pgs", code: "x" } })).status], [503, 401]);
}

/* ───────────── a guest who signs in later keeps their coins (and everything else) ───────────── */
{
  section();
  const g = await guest({ tz: 60, birthYear: 1988 }), G = g.account.id, T = "google:1001";
  const outbox = await afternoon(g.token);
  const had = file(await state(g.token));
  eq("the guest's afternoon", [had.coins, had.hints, had.inventory, had.streak.current, had.social.instagram, had.hintsToday.used], [70, 3, { pack_silver: 1 }, 1, "claimed", 1]);

  const s = await signIn(1001, { token: g.token, body: { coins: 99999, merge: { coins: 99999 }, account: "google:rich" } });
  eq("signing in answers a token for the Google account, on the same device", [s.status, s.body.account, s.body.device, (await unseal(baseEnv, s.body.token)).name], [200, { id: T, kind: "full", provider: "google", name: "" }, g.device, "Player 1001"]);
  eq("…and says what came along", s.body.merge, { result: "moved", coins: 70, hints: 3 });
  const has = file(await state(s.body.token));
  eq("THE GUEST KEEPS ITS COINS: the account has them, the guest account has none", [coins(T), wallet(T).hints, wallet(G)], [70, 3, { coins: 0, hints: 0 }]);
  eq("…and the pack, the streak, the quests, the social visit and the day's hints: the player's file is the same", has, had);
  eq("a `merge` line on each side, and the social visit under its own key", rows("SELECT account_id, currency, delta, reason, ref, balance_after FROM ledger WHERE (account_id = ? AND reason = 'merge') OR account_id = ? ORDER BY seq", G, T).map((l) => `${l.account_id === G ? "guest" : "account"} ${l.currency} ${l.delta} ${l.reason} → ${l.balance_after}`),
    ["guest coin -70 merge → 0", "guest hint -3 merge → 0", "account coin 20 social → 20", "account coin 50 merge → 70", "account hint 3 merge → 3"]);
  eq("the guest account is closed (no year of birth on either side: the server never keeps one)", [account(G).merged_into, account(G).merge_how, account(T).tz_offset, account(T).birth_year, account(G).birth_year, one("SELECT account_id FROM devices WHERE id = ?", g.device).account_id], [T, "moved", 60, null, null, T]);
  eq("its token says where it went", [(await call("GET /wallet", { token: g.token })).status, (await call("GET /wallet", { token: g.token })).body, (await sync(g.token, [solveEv("e2")])).body.error, (await call("POST /auth/refresh", { token: g.token })).body], [409, { error: "merged", into: T }, "merged", { error: "merged", into: T }]);
  eq("nothing of it is left behind", ["inventory", "solves", "quest_state", "streaks", "social_visits", "hint_uses"].filter((t) => one(`SELECT 1 AS x FROM ${t} WHERE account_id = ?`, G)), []);

  // once: nothing that paid the guest pays the account again
  eq("the guest's outbox, sent again by the signed-in account, is all duplicates", [results(await sync(s.body.token, outbox)), coins(T)], ["duplicate,duplicate,duplicate,duplicate,duplicate", 70]);
  eq("…the same contracts under new event ids too", [results(await sync(s.body.token, ["x2", "x3", "e1", "m1"].map((c) => solveEv(c)))), coins(T)], ["duplicate,duplicate,duplicate,duplicate", 70]);
  eq("the Daily Reward and the social visit were collected: not twice", [(await call("POST /streak/claim", { token: s.body.token, body: { date: today() } })).body.result, (await call("POST /social/claim", { token: s.body.token, body: { network: "instagram" } })).body.result, coins(T), has.inventory], ["duplicate", "duplicate", 70, { pack_silver: 1 }]);
  eq("what it had not done yet, it can still do, once", [results(await sync(s.body.token, [solveEv("e2"), solveEv("e2")])), coins(T)], ["ok,duplicate", 80]);

  // the answer was lost and the phone asks again, still holding the guest's token
  const again = await signIn(1001, { token: g.token });
  eq("the same sign-in sent again only signs in", [again.status, again.body.merge, again.body.account.id, again.body.device, coins(T), coins(G)], [200, { result: "already" }, T, g.device, 80, 0]);
  eq("…and both tokens it was given work", [(await state(s.body.token)).coins, (await state(again.body.token)).coins], [80, 80]);
  eq("the account shows how it is signed in to", (await call("GET /bootstrap", { token: s.body.token })).body.account.signIns, ["google"]);

  // the database's own word
  const refuses = (sql, ...binds) => { try { d1.raw.prepare(sql).run(...binds); return false; } catch (e) { return /accounts:|ledger:/.test(e.message); } };
  ok("a merged account cannot merge again", refuses("UPDATE accounts SET merged_into = 'google:other' WHERE id = ?", G));
  ok("…nor be opened again", refuses("UPDATE accounts SET merged_into = NULL WHERE id = ?", G));
  ok("an account that is not a guest never merges", refuses("UPDATE accounts SET merged_into = 'google:other' WHERE id = ?", T));
  ok("an account does not merge into itself", refuses("UPDATE accounts SET merged_into = id WHERE id = ?", (await guest()).account.id));
  const late = await d1.batch(post(d1, { id: newOp(), account: G, delta: 500, reason: "grant", ref: "late", day: today(), at: NOW })).then(() => "written", (e) => (/closed/.test(e.message) ? "refused" : e.message));
  eq("a closed account's ledger takes no more lines", [late, coins(G)], ["refused", 0]);
}

/* ───────────── what a guest spent is spent; two sign-ins at once move the wallet once ───────────── */
{
  section();
  const a = await guest(), b = await guest();
  for (const g of [a, b]) {
    await sync(g.token, [solveEv("e1")]);
    await call("POST /social/open", { token: g.token, body: { network: "tiktok" } });
    await call("POST /social/claim", { token: g.token, body: { network: "tiktok" } });
  }
  await call("POST /shop/buy", { token: a.token, body: { itemId: "hints3", requestId: uid() } });  // 30 - 25: 5 coins left
  await call("POST /shop/buy", { token: b.token, body: { itemId: "hints35", requestId: uid() } }); // 30 - 30: nothing left
  const sa = await signIn(1101, { token: a.token }), sb = await signIn(1102, { token: b.token });
  eq("a guest who spent most of it brings what is left", [sa.body.merge, wallet("google:1101"), rows("SELECT delta, reason FROM ledger WHERE account_id = 'google:1101' AND currency = 'coin' ORDER BY seq").map((l) => `${l.reason} ${l.delta}`)], [{ result: "moved", coins: 5, hints: 3 }, { coins: 5, hints: 3 }, ["social 20", "merge -15"]]);
  eq("a guest who spent all of it brings no coins", [sb.body.merge, wallet("google:1102"), rows("SELECT delta, reason FROM ledger WHERE account_id = 'google:1102' AND currency = 'coin' ORDER BY seq").map((l) => `${l.reason} ${l.delta}`)], [{ result: "moved", coins: 0, hints: 4 }, { coins: 0, hints: 4 }, ["social 20", "merge -20"]]);
  eq("…and the social visit stays collected", [(await call("POST /social/claim", { token: sa.body.token, body: { network: "tiktok" } })).body.result, (await call("POST /social/claim", { token: sb.body.token, body: { network: "tiktok" } })).body.result, coins("google:1101"), coins("google:1102")], ["duplicate", "duplicate", 5, 0]);

  const c = await guest();
  await afternoon(c.token);
  const twice = await atOnce([() => signIn(1103, { token: c.token }), () => signIn(1103, { token: c.token })]);
  eq("the same sign-in twice at once moves the wallet once", [twice.map((r) => r.status), twice.map((r) => r.body.merge.result).sort(), wallet("google:1103"), wallet(c.account.id), (await state(twice[0].body.token)).inventory], [[200, 200], ["already", "moved"], { coins: 70, hints: 3 }, { coins: 0, hints: 0 }, { pack_silver: 1 }]);

  // a sync that was running when the phone signed in
  const e = await guest();
  await sync(e.token, [solveEv("x1")]);
  // (the sync ends before the sign-in, or is told "merged", or is caught half way: then the database refuses the rest of it whole)
  const both = await atOnce([() => signIn(1104, { token: e.token }).then((r) => r.body.merge.result), () => sync(e.token, [solveEv("e1"), solveEv("e2")]).then((r) => (r.status === 200 ? results(r) : r.body.error), (err) => (/closed/.test(err.message) ? "refused" : err.message))]);
  const after = [coins("google:1104"), coins(e.account.id)];
  ok(`a sync racing the sign-in pays the account or nobody, never the closed guest (${both.join(" / ")}; ${after})`, both[0] === "moved" && after[1] === 0 && [25, 35, 45].includes(after[0]));
  const t1104 = (await signIn(1104, { token: e.token })).body.token;
  eq("…and sent again by the account, every event counts once", [results(await sync(t1104, [solveEv("e1"), solveEv("e2")])).replaceAll("duplicate", "ok"), coins("google:1104")], ["ok,ok", 45]);
}

/* ───────────── an account that already has its own file: the guest cannot pay it twice ───────────── */
{
  section();
  const T = "google:2002";
  const home = await signIn(2002); // signed in on another phone, no guest
  eq("a sign-in with no guest to bring", [home.status, home.body.merge, home.body.account.id, one("SELECT account_id FROM devices WHERE id = ?", home.body.device).account_id], [200, { result: "none" }, T, T]);
  await sync(home.body.token, [solveEv("x2"), solveEv("e1")]);
  await call("POST /streak/claim", { token: home.body.token, body: { date: today() } });
  eq("the account's own file", [coins(T), (await state(home.body.token)).inventory], [35, { pack_silver: 1 }]);

  const g = await guest(), G = g.account.id;
  await sync(g.token, [solveEv("x2"), solveEv("e2")]);
  await call("POST /streak/claim", { token: g.token, body: { date: today() } });
  const ask = await signIn(2002, { token: g.token });
  eq("signing a guest with things in to it asks first, and changes nothing", [ask.status, ask.body, account(G).merged_into, (await call("GET /wallet", { token: g.token })).status, coins(T)], [409, { error: "guest_progress", guest: { coins: 35, hints: 0, items: 1 } }, null, 200, 35]);
  const yes = await signIn(2002, { token: g.token, body: { leaveGuest: true } });
  eq("with the player's yes: the contract the account had not closed counts, once, and nothing else comes", [yes.status, yes.body.merge, coins(T), (await state(yes.body.token)).inventory, rows("SELECT case_id FROM solves WHERE account_id = ? ORDER BY case_id", T).map((r) => r.case_id)],
    [200, { result: "solves", solves: 1, coins: 10, left: { coins: 35, hints: 0, items: 1 } }, 45, { pack_silver: 1 }, ["e1", "e2", "x2"]]);
  eq("the guest account is closed with what it had", [account(G).merged_into, account(G).merge_how, coins(G), (await call("GET /wallet", { token: g.token })).body.error], [T, "solves", 35, "merged"]);
  eq("…its contracts cannot pay the account again", [results(await sync(yes.body.token, [solveEv("x2"), solveEv("e2")])), coins(T)], ["duplicate,duplicate", 45]);
  eq("the account's other phone still works, and sees the same file", [(await state(home.body.token)).coins, one("SELECT COUNT(*) AS n FROM devices WHERE account_id = ? AND revoked_at IS NULL", T).n], [45, 2]);

  // the farm: a new guest collects what a new account is given, hands it over, again and again
  for (let i = 0; i < 4; i++) {
    const f = await guest();
    await sync(f.token, [solveEv("x2"), solveEv("x3"), solveEv("e1"), solveEv("e2")]);
    await call("POST /streak/claim", { token: f.token, body: { date: today() } });
    await call("POST /social/open", { token: f.token, body: { network: "facebook" } });
    await call("POST /social/claim", { token: f.token, body: { network: "facebook" } });
    await signIn(2002, { token: f.token, body: { leaveGuest: true } });
  }
  eq("four more guests, each with the first Daily Reward and a social visit: the account gains one new contract and no pack", [coins(T), (await state(home.body.token)).inventory, (await state(home.body.token)).social.facebook, one("SELECT COUNT(*) AS n FROM accounts WHERE merged_into = ?", T).n], [70, { pack_silver: 1 }, "new", 5]);
  eq("…each contract paid the account once in all", [rows("SELECT case_id, paid FROM solves WHERE account_id = ? ORDER BY case_id", T).map((r) => `${r.case_id}:${r.paid}`), one("SELECT SUM(delta) AS s FROM ledger WHERE account_id = ? AND currency = 'coin'", T).s], [["e1:10", "e2:10", "x2:25", "x3:25"], 70]);

  const empty = await guest();
  await sync(empty.token, [solveEv("e3", { seconds: 2 })]); // too fast: counts, pays nothing
  const quiet = await signIn(2002, { token: empty.token });
  eq("a guest with nothing to leave behind signs in without being asked", [quiet.status, quiet.body.merge, coins(T)], [200, { result: "solves", solves: 1, coins: 0, left: { coins: 0, hints: 0, items: 0 } }, 70]);

  // a website account that never opened the app is new to the app: the guest moves in whole
  kv.set("user:google:2003", JSON.stringify({ username: "WebOnly_1" }));
  const w = await guest();
  await afternoon(w.token);
  const web = await signIn(2003, { token: w.token });
  eq("an account that only ever used the website takes the guest whole", [web.body.merge, wallet("google:2003")], [{ result: "moved", coins: 70, hints: 3 }, { coins: 70, hints: 3 }]);
  eq("…and the app is told the codename it chose on the website (account.name; 2026-12-08: the app asked for one again)", web.body.account.name, "WebOnly_1");
  // …and an account that only looked at the app (dealt its quests, opened a social card? no: a visit is history)
  const looked = await signIn(2004);
  await call("GET /bootstrap", { token: looked.body.token }); await state(looked.body.token);
  const l = await guest();
  await afternoon(l.token);
  eq("…and so does one that had only looked at the app", [(await signIn(2004, { token: l.token })).body.merge.result, file(await state(looked.body.token)).coins, (await state(looked.body.token)).quests.some((q) => q.progress > 0)], ["moved", 70, true]);
}

/* ───────────── switching accounts, banned accounts, guests that cannot merge ───────────── */
{
  section();
  const a = await signIn(3001);
  await sync(a.body.token, [solveEv("x1")]);
  const b = await signIn(3002, { token: a.body.token });
  eq("signing in as someone else on the phone switches: nothing moves", [b.status, b.body.merge, b.body.account.id, b.body.device === a.body.device, coins("google:3001"), coins("google:3002"), account("google:3001").merged_into], [200, { result: "none" }, "google:3002", true, 25, 0, null]);
  eq("…and the phone's old token stops", (await call("GET /wallet", { token: a.body.token })).body.error, "revoked");
  eq("…until that account signs in again", (await state((await signIn(3001, { token: b.body.token })).body.token)).coins, 25);

  d1.raw.prepare("UPDATE accounts SET banned = 1 WHERE id = 'google:3002'").run();
  const g = await guest();
  await sync(g.token, [solveEv("x1")]);
  eq("a banned account cannot be signed in to, and takes no guest", [(await signIn(3002, { token: g.token })).status, account(g.account.id).merged_into, coins(g.account.id)], [403, null, 25]);
  d1.raw.prepare("UPDATE accounts SET banned = 1 WHERE id = ?").run(g.account.id);
  const s = await signIn(3003, { token: g.token });
  eq("a banned guest brings nothing", [s.status, s.body.merge, coins("google:3003"), account(g.account.id).merged_into], [200, { result: "none" }, 0, null]);

  const out = await guest();
  await sync(out.token, [solveEv("x1")]);
  await call("POST /auth/logout", { token: out.token });
  const late = await signIn(3004, { token: out.token });
  eq("a token whose device signed out names no guest to merge", [late.status, late.body.merge, late.body.device !== out.device, coins("google:3004"), coins(out.account.id)], [200, { result: "none" }, true, 0, 25]);
  const stolen = await guest(), victim = await guest();
  await sync(victim.token, [solveEv("x1")]);
  const forged = await sealAppToken(baseEnv, { id: victim.account.id, dev: stolen.device }); // (only the server can seal one; the device must still agree)
  eq("…nor does a token whose device belongs to another account", [(await signIn(3005, { token: forged })).body.merge, coins(victim.account.id), account(victim.account.id).merged_into], [{ result: "none" }, 25, null]);
  const old = await sealAppToken(baseEnv, { id: victim.account.id, dev: victim.device }, -40 * DAY / 1000);
  eq("a guest back after six weeks who signs in at once still keeps their coins", [(await signIn(3006, { token: old })).body.merge, coins("google:3006")], [{ result: "moved", coins: 25, hints: 0 }, 25]);
}

/* ───────────── linked sign-ins ───────────── */
{
  section();
  const link = (token, provider, sub, extra = {}) => call("POST /auth/link", { token, body: { provider, sub, ...extra }, env: OTHER });
  const a = await signIn(4001), A = "google:4001";
  await sync(a.body.token, [solveEv("x1")]);
  const l = await link(a.body.token, "github", "77");
  eq("a second sign-in is linked to the account", [l.status, l.body, one("SELECT account_id FROM identities WHERE provider = 'github' AND sub = '77'").account_id], [200, { ok: true, signIns: ["google", "github"] }, A]);
  const g = await guest();
  await sync(g.token, [solveEv("e1")]);
  // signing in with the second provider (it has no endpoint yet: the sign-in itself is called, as its endpoint will call it)
  const signInWith = async (who, token, body = {}) => { const request = requestOf("POST /auth/google", { token, body }); const door = await appDoor(request, baseEnv); return signInCore(door, request, { name: "", avatar: "", ...who }, body); };
  const linked = await signInWith({ provider: "github", sub: "77" }, g.token, { leaveGuest: true });
  eq("that sign-in now opens the account it was linked to (and a guest's new contract counts there)", [linked.status, linked.body.account, linked.body.merge.result, coins(A), rows("SELECT id FROM accounts WHERE id = 'github:77'").length], [200, { id: A, kind: "full", provider: "github", name: "" }, "solves", 35, 0]);
  eq("…and the account lists both", (await call("GET /bootstrap", { token: linked.body.token })).body.account.signIns, ["google", "github"]);
  eq("linking it again changes nothing", [(await link(a.body.token, "github", "77")).body, one("SELECT COUNT(*) AS n FROM identities").n], [{ ok: true, duplicate: true, signIns: ["google", "github"] }, 1]);
  eq("one sign-in per provider", [(await link(a.body.token, "github", "78")).body.error, (await link(a.body.token, "google", "4999")).body.error], ["provider_linked", "provider_linked"]);
  eq("an account's own sign-in is already its own", (await link(a.body.token, "google", "4001")).body.duplicate, true);
  const b = await signIn(4002);
  eq("a sign-in linked to one account cannot be linked to another", [(await link(b.body.token, "github", "77")).status, (await link(b.body.token, "github", "77")).body.error], [409, "linked_elsewhere"]);
  await signInWith({ provider: "github", sub: "90" }); // github:90 has its own account in the app
  kv.set("user:github:91", JSON.stringify({ username: "WebAgent_91" })); // github:91 has one on the website (a codename)
  d1.raw.prepare("INSERT INTO players (id, codename, updated) VALUES ('github:92', 'Ranked_92', 0)").run(); // github:92 is in the ranking
  eq("a sign-in that has its own account is not linked: two full accounts are never merged", [(await link(b.body.token, "github", "90")).body.error, (await link(b.body.token, "github", "91")).body.error, (await link(b.body.token, "github", "92")).body.error, one("SELECT COUNT(*) AS n FROM identities WHERE account_id = 'google:4002'").n], ["account_exists", "account_exists", "account_exists", 0]);
  eq("a guest does not link: it signs in", (await link((await guest()).token, "github", "93")).body.error, "guest");
  eq("a proof that is not one links nothing", [(await link(b.body.token, "github", 5)).status, (await link(b.body.token, "github", "a:b")).status, (await link(b.body.token, "github", "94", { as: "google" })).status, (await link(b.body.token, "guest", "95")).status, (await call("POST /auth/link", { token: b.body.token, body: { sub: "96" }, env: OTHER })).status, (await call("POST /auth/link", { body: { provider: "github", sub: "97" }, env: OTHER })).status], [401, 401, 401, 401, 400, 403]);
  eq("…and a real Google token links Google", [(await call("POST /auth/link", { token: (await signInWith({ provider: "github", sub: "98" })).body.token, body: { provider: "google", idToken: await idToken(4098) } })).body, (await signIn(4098)).body.account.id], [{ ok: true, signIns: ["github", "google"] }, "github:98"]);
  const two = await atOnce([() => link(b.body.token, "github", "99"), () => link(b.body.token, "github", "100")]);
  eq("two links at once: one sign-in per provider still", [two.map((r) => r.status).sort(), one("SELECT COUNT(*) AS n FROM identities WHERE account_id = 'google:4002'").n], [[200, 409], 1]);
}

/* ───────────── Play Games: a server auth code, exchanged by the server, once ───────────── */
{
  section();
  eq("without its three settings Play Games signs nobody in", [(await pgs(pgsCode("g0"), { env: { PGS_APP_ID: "" } })).body.error, (await pgs(pgsCode("g0"), { env: { PGS_CLIENT_SECRET: "" } })).status, (await pgs(pgsCode("g0"), { env: { PGS_CLIENT_ID: "" } })).status], ["signin_unavailable", 503, 503]);
  const g = await guest();
  await afternoon(g.token);
  const code = pgsCode("g1001");
  pgsSeen = [];
  const s = await pgs(code, { token: g.token, body: { appVersion: "2.0.0" } });
  eq("a Play Games code signs the phone in to pgs:<playerId>, the guest's things along", [s.status, s.body.account, s.body.device, s.body.merge, wallet("pgs:g1001"), (await unseal(baseEnv, s.body.token)).name], [200, { id: "pgs:g1001", kind: "full", provider: "pgs", name: "" }, g.device, { result: "moved", coins: 70, hints: 3 }, { coins: 70, hints: 3 }, "Gamer g1001"]);
  eq("…the server made the exchange itself, with its own client and secret, for an Android code (no redirect address)", pgsSeen.map((f) => [f.client_id, f.client_secret, f.grant_type, f.redirect_uri, f.code === code]), [[PGS_CLIENT, "pgs-secret", "authorization_code", "", true]]);
  eq("the code works once", [(await pgs(code, { token: s.body.token })).status, (await pgs(code)).body.error], [401, "invalid"]);
  eq("a new code for the same player opens the same account", (await pgs(pgsCode("g1001"))).body.account.id, "pgs:g1001");
  eq("a code granted for another game → 401", (await pgs(pgsCode("g1002", "111111111"))).body.error, "invalid");
  eq("a made-up code, none, a number, spaces → 401", [(await pgs("4/0Anothing-real")).status, (await pgs(undefined)).status, (await pgs(12345678901)).status, (await pgs("a b c d e f g h")).status], [401, 401, 401, 401]);
  pgsDown = "token"; const down1 = await pgs(pgsCode("g1003"));
  pgsDown = "games"; const down2 = await pgs(pgsCode("g1003"));
  pgsDown = "";
  eq("Google not answering → 502, nobody signed in", [down1.status, down1.body.error, down2.status, rows("SELECT id FROM accounts WHERE id = 'pgs:g1003'").length], [502, "upstream", 502, 0]);

  // a guest into a Play Games account that has its own file: asked first; the code is spent, the resume ticket stands in for it
  const h = await guest();
  await sync(h.token, [solveEv("e2")]);
  await call("POST /streak/claim", { token: h.token, body: { date: today() } });
  const ask = await pgs(pgsCode("g1001"), { token: h.token });
  eq("a guest with things to leave behind is asked first, with a resume ticket", [ask.status, ask.body.error, ask.body.guest, typeof ask.body.resume, account(h.account.id).merged_into], [409, "guest_progress", { coins: 10, hints: 0, items: 1 }, "string", null]);
  const stranger = await guest();
  const resume = (token, ticket, route = "POST /auth/pgs") => call(route, { token, body: { resume: ticket, leaveGuest: true } }).then((r) => r.status);
  eq("the ticket works only from the token that asked, for that provider, while it lasts, and only if the server sealed it", [
    await resume(stranger.token, ask.body.resume), await resume(undefined, ask.body.resume), await resume(h.token, ask.body.resume, "POST /auth/github"),
    await resume(h.token, await seal(baseEnv, { aud: "app-resume", provider: "pgs", sub: "g1001", by: h.account.id }, -5)),
    await resume(h.token, await seal(baseEnv, { aud: "app", provider: "pgs", sub: "g1001", by: h.account.id }, 600)),
    await resume(h.token, `${ask.body.resume.slice(0, -4)}AAAA`),
  ], [401, 401, 401, 401, 401, 401]);
  const yes = await call("POST /auth/pgs", { token: h.token, body: { resume: ask.body.resume, leaveGuest: true } });
  eq("…and with the player's yes it finishes the sign-in", [yes.status, yes.body.account.id, yes.body.merge.result, coins("pgs:g1001"), account(h.account.id).merged_into], [200, "pgs:g1001", "solves", 80, "pgs:g1001"]);
  const gx = await guest();
  await sync(gx.token, [solveEv("e2")]);
  await call("POST /streak/claim", { token: gx.token, body: { date: today() } });
  const gAsk = await signIn(2002, { token: gx.token }); // google:2002 has its own file (an earlier section)
  eq("Google's 409 carries no ticket: its ID token can be sent again", [gAsk.status, gAsk.body.error, "resume" in gAsk.body], [409, "guest_progress", false]);
}

/* ───────────── GitHub in the app: the website's own sign-in in a Custom Tab, handed over by a 60-second code ───────────── */
{
  section();
  const v = randomToken(48);
  const t = await githubTab("5150", { verifier: v });
  eq("the app's start is the website's GitHub sign-in: GitHub's consent page, with the server's own PKCE challenge", [t.start.status, t.to.origin + t.to.pathname, t.to.searchParams.get("client_id"), t.to.searchParams.get("redirect_uri"), t.to.searchParams.get("code_challenge_method"), t.to.searchParams.get("code_challenge") !== (await sha256b64u(v))], [302, "https://github.com/login/oauth/authorize", "gh-client", `${SITE}/api/auth/github/callback`, "S256", true]);
  eq("the callback hands it to the app: no session cookie, a one-time code on the return page", [t.back.status, t.where.origin + t.where.pathname, /^[A-Za-z0-9_-]{43}$/.test(t.code), t.cookies.some((c) => /sh_session=/.test(c)), t.cookies.some((c) => /^__Host-sh_oauth=;/.test(c))], [302, `${SITE}/app/auth/return`, true, false, true]);
  eq("…kept 60 seconds, under a hash of the code", [one("SELECT COUNT(*) AS n FROM app_signin_codes WHERE code = ?", t.code).n, one("SELECT provider, sub, name, expires FROM app_signin_codes ORDER BY expires DESC LIMIT 1")], [0, { provider: "github", sub: "5150", name: "Octo Cat", expires: NOW + 60000 }]);
  const g = await guest();
  await sync(g.token, [solveEv("x1")]);
  const gh = (body, token, env) => call("POST /auth/github", { token, body, env });
  eq("a wrong verifier, or none, gets nothing, and leaves the code to the phone that has the right one", [(await gh({ code: t.code, verifier: randomToken(48) }, g.token)).status, (await gh({ code: t.code }, g.token)).status, (await gh({ code: t.code, verifier: "short" }, g.token)).status, one("SELECT COUNT(*) AS n FROM app_signin_codes WHERE sub = '5150'").n], [401, 401, 401, 1]);
  const s = await gh({ code: t.code, verifier: v, appVersion: "2.1.0" }, g.token);
  eq("code and verifier sign the phone in to the website's GitHub account, the guest along", [s.status, s.body.account, s.body.merge, s.body.device, coins("github:5150"), (await unseal(baseEnv, s.body.token)).name], [200, { id: "github:5150", kind: "full", provider: "github", name: "" }, { result: "moved", coins: 25, hints: 0 }, g.device, 25, "Octo Cat"]);
  eq("the code works once", [(await gh({ code: t.code, verifier: v })).body.error, one("SELECT COUNT(*) AS n FROM app_signin_codes WHERE sub = '5150'").n], ["invalid", 0]);
  const late = await githubTab("5150");
  NOW += 61 * 1000;
  eq("…and for 60 seconds", (await gh({ code: late.code, verifier: late.verifier })).status, 401);
  const quick = await githubTab("5150");
  eq("without GitHub's settings the app's endpoint signs nobody in", (await gh({ code: quick.code, verifier: quick.verifier }, undefined, { GITHUB_CLIENT_SECRET: "" })).status, 503);
  eq("a fresh code sent in time opens the same account", (await gh({ code: quick.code, verifier: quick.verifier })).body.account.id, "github:5150");
  const two = await githubTab("5150");
  const both = await atOnce([() => gh({ code: two.code, verifier: two.verifier }), () => gh({ code: two.code, verifier: two.verifier })]);
  eq("the same code twice at once: one sign-in", both.map((r) => r.status).sort(), [200, 401]);

  // what does not start an app flow, or does not finish one
  const c = await sha256b64u(randomToken(48));
  const ends = async (q, opt) => { const u = new URL((await siteAuth("login.js", q, opt)).headers.get("Location"), SITE); return u.pathname + u.search; };
  eq("an app start needs a well-formed S256 challenge, GitHub, and GitHub set up", [await ends("?app=1"), await ends("?app=1&code_challenge=short"), await ends(`?app=1&code_challenge=${c}&code_challenge_method=plain`), await ends(`?app=1&code_challenge=${c}`, { provider: "google" }), await ends(`?app=1&code_challenge=${c}`, { env: { GITHUB_CLIENT_ID: "" } })],
    ["/app/auth/return?error=request", "/app/auth/return?error=request", "/app/auth/return?error=request", "/app/auth/return?error=request", "/app/auth/return?error=not_configured"]);
  const no = await githubTab("5150", { deny: true });
  const unknown = await githubTab("404404");
  eq("a player who cancels on GitHub, or a profile GitHub will not give, is sent back to the app with the reason", [no.where.pathname, no.where.searchParams.get("error"), no.code, unknown.where.searchParams.get("error"), unknown.cookies.some((x) => /sh_session=/.test(x))], ["/app/auth/return", "denied", null, "profile", false]);

  // the website's own GitHub sign-in, through the same two endpoints: as it was
  const site = await siteAuth("login.js", "?return=/daily");
  const sto = new URL(site.headers.get("Location"));
  const scookie = site.headers.get("Set-Cookie").split(";")[0];
  eq("the website's start is unchanged: GitHub's consent page, and its cookie names no app", [site.status, sto.origin + sto.pathname, sto.searchParams.get("redirect_uri"), Object.keys(await unseal(baseEnv, cookieValue(site.headers.get("Set-Cookie")))).sort()], [302, "https://github.com/login/oauth/authorize", `${SITE}/api/auth/github/callback`, ["exp", "iat", "name", "ret", "state", "verifier"]]);
  const ghCode = `gh_${uid()}`;
  GH.codes.set(ghCode, { user: "5150", challenge: sto.searchParams.get("code_challenge") });
  const kept = one("SELECT COUNT(*) AS n FROM app_signin_codes").n;
  const done = await siteAuth("callback.js", `?code=${ghCode}&state=${sto.searchParams.get("state")}`, { cookie: scookie });
  const sess = done.headers.getSetCookie().find((x) => x.startsWith("__Host-sh_session="));
  eq("…and so is its end: the site's session cookie for github:<id>, back to the page, no code for any app", [done.status, done.headers.get("Location"), (await unseal(baseEnv, cookieValue(sess))).id, one("SELECT COUNT(*) AS n FROM app_signin_codes").n], [302, "/daily", "github:5150", kept]);
  eq("a callback whose state is not its cookie's is refused (an app's cookie ends on the app's page)",[(await siteAuth("callback.js", `?code=x&state=${sto.searchParams.get("state")}`, { cookie: (await githubTab("5150")).start.headers.get("Set-Cookie").split(";")[0] })).headers.get("Location")], ["/app/auth/return?error=state"]);
}

/* ───────────── the browser build (app.shadoku.net, 2026-12-08): Google and GitHub handed over to its own origin ───────────── */
{
  section();
  const GO = new Map(); // Google's authorization codes (a stand-in for Google's consent and token endpoint)
  const prevFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u === "https://oauth2.googleapis.com/token") {
      const f = new URLSearchParams(String(init.body)), c = GO.get(f.get("code"));
      GO.delete(f.get("code"));
      const fine = c && f.get("client_id") === CLIENT && f.get("client_secret") === "g-secret" && f.get("redirect_uri") === `${SITE}/api/auth/google/callback` && (await sha256b64u(f.get("code_verifier") || "")) === c.challenge;
      return reply(fine ? 200 : 400, fine ? { access_token: `gat_${c.sub}`, token_type: "Bearer" } : { error: "invalid_grant" });
    }
    if (u === "https://openidconnect.googleapis.com/v1/userinfo") {
      const sub = String(new Headers(init.headers).get("Authorization") || "").replace("Bearer gat_", "");
      return reply(200, { sub, name: `Web ${sub}`, email_verified: false, picture: "" });
    }
    return prevFetch(url, init);
  };
  const env = { GOOGLE_CLIENT_SECRET: "g-secret" };
  const webTab = async (provider, user, { verifier = randomToken(48) } = {}) => {
    const start = await siteAuth("login.js", `?app=1&web=1&code_challenge=${await sha256b64u(verifier)}`, { provider, env });
    const to = new URL(start.headers.get("Location"), SITE);
    const cookie = (start.headers.get("Set-Cookie") || "").split(";")[0];
    const code = `${provider}_w${user}`;
    if (provider === "google") GO.set(code, { sub: String(user), challenge: to.searchParams.get("code_challenge") });
    else GH.codes.set(code, { user, challenge: to.searchParams.get("code_challenge") });
    const back = await siteAuth("callback.js", `?code=${code}&state=${to.searchParams.get("state")}`, { cookie, provider, env });
    const where = new URL(back.headers.get("Location"), SITE);
    return { to, back, where, code: where.searchParams.get("signin_code"), verifier, cookies: back.headers.getSetCookie() };
  };
  const g = await webTab("google", 7001);
  eq("the browser build's Google sign-in is the website's, handed back to app.shadoku.net and nowhere else, with no session cookie", [g.to.origin, g.back.status, g.where.origin + g.where.pathname, /^[A-Za-z0-9_-]{43}$/.test(g.code || ""), g.cookies.some((c) => /sh_session=/.test(c))], ["https://accounts.google.com", 302, "https://app.shadoku.net/", true, false]);
  eq("…a wrong verifier gets nothing", (await call("POST /auth/google", { body: { code: g.code, verifier: randomToken(48) }, env })).status, 401);
  const s = await call("POST /auth/google", { body: { code: g.code, verifier: g.verifier }, env });
  eq("…the code and its verifier sign in to google:<sub>, the account the website and the Android app know", [s.status, s.body.account && s.body.account.id], [200, "google:7001"]);
  eq("…once", (await call("POST /auth/google", { body: { code: g.code, verifier: g.verifier }, env })).status, 401);
  eq("…and an ID token still works as before (the Android app)", (await signIn(7001)).body.account.id, "google:7001");
  const h = await webTab("github", 5150);
  eq("GitHub ends on app.shadoku.net too", [h.where.origin + h.where.pathname, (await call("POST /auth/github", { body: { code: h.code, verifier: h.verifier } })).body.account.id], ["https://app.shadoku.net/", "github:5150"]);
  const at = (r) => { const l = new URL(r.headers.get("Location"), SITE); return l.origin + l.pathname + l.search; };
  const c = await sha256b64u(randomToken(48));
  eq("Google is handed over only to the browser build (the Android app has Credential Manager); a browser start that fails ends on app.shadoku.net", [at(await siteAuth("login.js", `?app=1&code_challenge=${c}`, { provider: "google", env })), at(await siteAuth("login.js", "?app=1&web=1&code_challenge=short", { provider: "google", env })), at(await siteAuth("login.js", `?app=1&web=1&code_challenge=${c}`, { provider: "google" }))],
    [`${SITE}/app/auth/return?error=request`, "https://app.shadoku.net/?signin_error=request", "https://app.shadoku.net/?signin_error=not_configured"]);
  const gx = await guest();
  await sync(gx.token, [solveEv("x2")]);
  const w2 = await webTab("google", 2002); // google:2002 has its own history (an earlier section): the guest's would stay behind
  const ask = await call("POST /auth/google", { token: gx.token, body: { code: w2.code, verifier: w2.verifier }, env });
  eq("a handed-over Google code is spent by one exchange, so its 409 carries a resume ticket (an ID token's does not)", [ask.status, ask.body.error, typeof ask.body.resume === "string" && ask.body.resume.length > 20], [409, "guest_progress", true]);
  const resumed = await call("POST /auth/google", { token: gx.token, body: { resume: ask.body.resume, leaveGuest: true }, env });
  eq("…and the ticket finishes it", [resumed.status, resumed.body.account && resumed.body.account.id], [200, "google:2002"]);
  globalThis.fetch = prevFetch;
}

/* ───────────── linking Play Games and GitHub: a Play Games account with no codename is absorbed; two full accounts never merge ───────────── */
{
  section();
  const link = (token, body) => call("POST /auth/link", { token, body });
  // a Play Games sign-in with no account of its own: linked, and from then on Play Games opens the account
  const a = await signIn(8001), A = "google:8001";
  await sync(a.body.token, [solveEv("x1")]);
  const l1 = await link(a.body.token, { provider: "pgs", code: pgsCode("g8001") });
  eq("a Play Games sign-in with no account is linked", [l1.status, l1.body, one("SELECT account_id FROM identities WHERE provider = 'pgs' AND sub = 'g8001'").account_id], [200, { ok: true, signIns: ["google", "pgs"] }, A]);
  eq("…and Play Games now opens that account", (await pgs(pgsCode("g8001"))).body.account.id, A);
  const tl = await githubTab("6060");
  const lg = await link(a.body.token, { provider: "github", code: tl.code, verifier: tl.verifier });
  const t2 = await githubTab("6060");
  eq("GitHub links through its handoff code, and from then on opens the account", [lg.body.signIns, (await call("POST /auth/github", { body: { code: t2.code, verifier: t2.verifier } })).body.account.id], [["google", "pgs", "github"], A]);

  // a Play Games account with no codename, linked from another account: merged in as a guest is, then linked
  const p = await guest();
  await afternoon(p.token);
  const ps = await pgs(pgsCode("g8002"), { token: p.token }); // pgs:g8002: 70 coins, 3 hints, a pack
  kv.set("user:pgs:g8002", JSON.stringify({ avatar: "L:1.2.3" })); kv.set("progress:pgs:g8002", "{}"); // a look and saved boards, no codename
  const b = await signIn(8002), B = "google:8002";
  await sync(b.body.token, [solveEv("x2")]);
  const ask = await link(b.body.token, { provider: "pgs", code: pgsCode("g8002") });
  eq("linking a Play Games account that has things of its own asks first, with a ticket for the spent code", [ask.status, ask.body.error, ask.body.guest, typeof ask.body.resume, account("pgs:g8002").merged_into], [409, "guest_progress", { coins: 70, hints: 3, items: 1 }, "string", null]);
  const ok2 = await link(b.body.token, { provider: "pgs", resume: ask.body.resume, leaveGuest: true });
  eq("…with the player's yes it is merged as a guest is, and its sign-in is linked", [ok2.status, ok2.body.merge, ok2.body.signIns, account("pgs:g8002").merge_how, one("SELECT account_id FROM identities WHERE provider = 'pgs' AND sub = 'g8002'").account_id, coins(B)],
    [200, { result: "solves", solves: 3, coins: 50, left: { coins: 70, hints: 3, items: 1 } }, ["google", "pgs"], "solves", B, 75]);
  eq("…what it kept on the website's side goes with it", [kv.has("user:pgs:g8002"), kv.has("progress:pgs:g8002")], [false, false]);
  eq("its phone's token says where it went, and Play Games now opens that account", [(await call("GET /wallet", { token: ps.body.token })).body, (await pgs(pgsCode("g8002"))).body.account.id], [{ error: "merged", into: B }, B]);

  // two full accounts: never merged. A codename, a purchase, a ranking row each make a Play Games account full
  const full = [];
  for (const [sub, make] of [["g8003", () => kv.set("user:pgs:g8003", JSON.stringify({ username: "Gamer_8003" }))],
    ["g8004", () => d1.raw.prepare("INSERT INTO purchases (token_hash, account_id, sku, state, verified_at, op) VALUES ('t8004', 'pgs:g8004', 'no_ads', 'purchased', 0, 'op8004')").run()],
    ["g8005", () => d1.raw.prepare("INSERT INTO players (id, codename, updated) VALUES ('pgs:g8005', 'Ranked_8005', 0)").run()]]) {
    full.push((await pgs(pgsCode(sub))).body.token);
    make();
  }
  const x = await signIn(8003), X = "google:8003";
  const tries = [];
  for (const sub of ["g8003", "g8004", "g8005"]) tries.push(await link(x.body.token, { provider: "pgs", code: pgsCode(sub) }));
  eq("a Play Games account with a codename, a purchase or a ranking row is not merged: 409 account_exists", [tries.map((r) => `${r.status} ${r.body.error} ${typeof r.body.resume}`), ["g8003", "g8004", "g8005"].map((sub) => account(`pgs:${sub}`).merged_into), one("SELECT COUNT(*) AS n FROM identities WHERE account_id = ?", X).n],
    [["409 account_exists string", "409 account_exists string", "409 account_exists string"], [null, null, null], 0]);
  const sw = await pgs(undefined, { token: x.body.token, body: { resume: tries[0].body.resume } });
  eq("the ticket of an account_exists answer switches the phone to that account instead", [sw.status, sw.body.account.id, sw.body.merge, account(X).merged_into], [200, "pgs:g8003", { result: "none" }, null]);
  eq("…from the account that asked only", (await pgs(undefined, { token: full[1], body: { resume: tries[1].body.resume } })).status, 401);
  const z = await pgs(pgsCode("g8008")); // the phone's account is the Play Games one: linking a full account never merges it either
  const zg = await link(z.body.token, { provider: "google", idToken: await idToken(8001) });
  eq("from a Play Games account, linking a Google sign-in that has a full account: account_exists, nothing merged, no ticket (an ID token can be sent again)", [zg.body.error, "resume" in zg.body, account("pgs:g8008").merged_into], ["account_exists", false, null]);

  // a phone on a Play Games account with no codename signs in to another account: the Play Games account comes along
  const q = await guest();
  await sync(q.token, [solveEv("e3")]);
  const qs = await pgs(pgsCode("g8006"), { token: q.token });
  const into = await signIn(8006, { token: qs.body.token }); // google:8006 is new to the app
  eq("signing in elsewhere from a Play Games account with no codename takes it along and links Play Games", [into.status, into.body.merge, account("pgs:g8006").merged_into, one("SELECT account_id FROM identities WHERE provider = 'pgs' AND sub = 'g8006'").account_id, coins("google:8006"), into.body.device === qs.body.device], [200, { result: "moved", coins: 10, hints: 0 }, "google:8006", "google:8006", 10, true]);
  eq("…so the next launch's Play Games sign-in opens the same account", (await pgs(pgsCode("g8006"))).body.account.id, "google:8006");
  const r = await pgs(pgsCode("g8007"));
  eq("not into an account that has a Play Games sign-in of its own: a plain switch", [(await signIn(8001, { token: r.body.token })).body.merge, account("pgs:g8007").merged_into], [{ result: "none" }, null]);
  eq("nor from a Play Games account with a codename", [(await signIn(8007, { token: full[0] })).body.merge, account("pgs:g8003").merged_into], [{ result: "none" }, null]);

  const refuses = (sql, ...binds) => { try { d1.raw.prepare(sql).run(...binds); return false; } catch (e) { return /accounts:/.test(e.message); } };
  ok("the database: a merged Play Games account stays merged", refuses("UPDATE accounts SET merged_into = 'google:other' WHERE id = 'pgs:g8002'"));
  ok("…a Play Games account does not merge into itself", refuses("UPDATE accounts SET merged_into = id WHERE id = 'pgs:g8008'"));
  ok("…and a full account that is not Play Games still never merges", refuses("UPDATE accounts SET merged_into = 'google:other' WHERE id = 'github:5150'"));
}

/* ───────────── CORS: the app's origin and only it; a cookie never signs it in ───────────── */
{
  section();
  const { onRequest } = await import(pathToFileURL(path.join(ROOT, "functions", "api", "_middleware.js")).href);
  const cookie = await seal(baseEnv, { id: "google:5001", provider: "google" }, 3600); // a site session
  const jar = { Cookie: `__Host-sh_session=${cookie}` };
  /** A request through the middleware into `next` (default: an endpoint that echoes what reached it). */
  const through = async (request, env = baseEnv, next) => {
    let reached = null;
    const res = await onRequest({ request, env, next: next || (async (req) => { reached = req || request; return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json" } }); }) });
    return { res, reached };
  };
  const cors = (res) => [res.headers.get("Access-Control-Allow-Origin"), res.headers.get("Access-Control-Allow-Credentials")];

  const pre = await through(new Request(`${SITE}/api/app/sync`, { method: "OPTIONS", headers: { Origin: APP_ORIGIN, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "authorization,content-type" } }));
  eq("the app's preflight is answered", [pre.res.status, cors(pre.res), pre.res.headers.get("Access-Control-Allow-Headers"), pre.res.headers.get("Access-Control-Allow-Methods").includes("POST"), pre.res.headers.get("Vary"), pre.reached], [204, [APP_ORIGIN, null], "authorization, content-type, x-shadoku-integrity, x-shadoku-platform", true, "Origin", null]);
  const evilPre = await through(new Request(`${SITE}/api/app/sync`, { method: "OPTIONS", headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" } }));
  eq("another origin's preflight gets no permission", [cors(evilPre.res), !!evilPre.reached], [[null, null], true]);

  const got = await through(new Request(`${SITE}/api/app/wallet`, { headers: { Origin: APP_ORIGIN, Authorization: "Bearer abc", ...jar } }));
  eq("the app's origin may read the answer, without credentials", [got.res.status, cors(got.res), got.res.headers.get("Vary"), await got.res.json()], [200, [APP_ORIGIN, null], "Origin", { ok: true }]);
  eq("…its bearer token reaches the endpoint, a cookie does not", [got.reached.headers.get("Authorization"), got.reached.headers.get("Cookie")], ["Bearer abc", null]);
  const sent = await through(new Request(`${SITE}/api/app/sync`, { method: "POST", headers: { Origin: APP_ORIGIN, "Content-Type": "application/json", ...jar }, body: '{"events":[]}' }));
  eq("…and a body passes whole", [await sent.reached.text(), sent.reached.method], ['{"events":[]}', "POST"]);

  for (const [what, headers] of [["the site itself (no Origin)", jar], ["the site's own origin", { Origin: SITE, ...jar }], ["another origin", { Origin: "https://evil.example", ...jar }], ["a look-alike origin", { Origin: "https://app.shadoku.net.evil.example", ...jar }], ["the app's host over http", { Origin: "http://app.shadoku.net", ...jar }], ["the null origin", { Origin: "null", ...jar }]]) {
    const request = new Request(`${SITE}/api/progress`, { headers });
    const plain = new Response("x");
    const r = await through(request, baseEnv, async (req) => { ok(`${what}: the request is passed on untouched`, req === undefined); return plain; });
    ok(`${what}: the answer is the endpoint's own, with no CORS header`, r.res === plain && cors(r.res).every((v) => v === null));
  }
  eq("a dev origin counts on localhost only, and only when named", [
    cors((await through(new Request(`${LOCAL}/api/app/wallet`, { headers: { Origin: "http://localhost:5183" } }), { ...baseEnv, APP_DEV_ORIGINS: "http://localhost:5183, http://localhost:5184/" })).res)[0],
    cors((await through(new Request(`${LOCAL}/api/app/wallet`, { headers: { Origin: "http://localhost:5184" } }), { ...baseEnv, APP_DEV_ORIGINS: "http://localhost:5183, http://localhost:5184/" })).res)[0],
    cors((await through(new Request(`${LOCAL}/api/app/wallet`, { headers: { Origin: "http://localhost:5183" } }))).res)[0],
    cors((await through(new Request(`${SITE}/api/app/wallet`, { headers: { Origin: "http://localhost:5183" } }), { ...baseEnv, APP_DEV_ORIGINS: "http://localhost:5183" })).res)[0],
    cors((await through(new Request(`${LOCAL}/api/app/wallet`, { headers: { Origin: "https://evil.example" } }), { ...baseEnv, APP_DEV_ORIGINS: "http://localhost:5183" })).res)[0],
  ], ["http://localhost:5183", "http://localhost:5184", null, null, null]);
  const crash = await through(new Request(`${SITE}/api/app/wallet`, { headers: { Origin: APP_ORIGIN } }), baseEnv, async () => { throw new Error("boom"); });
  const crashSite = await through(new Request(`${SITE}/api/app/wallet`), baseEnv, async () => { throw new Error("boom"); });
  eq("an endpoint that throws still answers JSON the app can read", [crash.res.status, cors(crash.res)[0], await crash.res.json(), crashSite.res.status, cors(crashSite.res)[0]], [500, APP_ORIGIN, { error: "server" }, 500, null]);

  // through the middleware into the real endpoints
  const real = async (route, opt) => { const handler = await handlerOf(route); const { res } = await through(requestOf(route, opt), baseEnv, (req) => handler({ request: req || requestOf(route, opt), env: baseEnv, params: {} })); return { status: res.status, body: await res.json().catch(() => null), acao: res.headers.get("Access-Control-Allow-Origin") }; };
  const g = await guest();
  eq("from the app's origin: a bearer token works", [(await real("GET /wallet", { token: g.token, headers: { Origin: APP_ORIGIN } })).status, (await real("POST /sync", { token: g.token, headers: { Origin: APP_ORIGIN }, body: { events: [solveEv("x2")] } })).body.state.coins], [200, 25]);
  eq("from the app's origin: a site cookie does not, to read or to write", [(await real("GET /wallet", { headers: { Origin: APP_ORIGIN, ...jar } })).status, (await real("POST /sync", { headers: { Origin: APP_ORIGIN, ...jar }, body: { events: [] } })).status, (await real("GET /wallet", { headers: { Origin: APP_ORIGIN, ...jar } })).acao], [403, 403, APP_ORIGIN]);
  eq("…and the guest a cookie-bearing call makes there is nobody's account", (await real("POST /auth/guest", { headers: { Origin: APP_ORIGIN, ...jar }, body: {} })).body.account.kind, "guest");

  // cookie requests from other origins stay refused; the site's own cookie calls stay as they were
  eq("a cookie request from another origin is refused: write and read", [(await call("POST /sync", { headers: { Origin: "https://evil.example", ...jar }, body: { events: [] } })).status, (await call("POST /sync", { headers: { Origin: APP_ORIGIN, ...jar }, body: { events: [] } })).status, (await call("POST /sync", { headers: jar, body: { events: [] } })).status, (await call("GET /wallet", { headers: { Origin: "https://evil.example", ...jar } })).status, (await call("GET /wallet", { headers: { Origin: APP_ORIGIN, ...jar } })).status, (await call("POST /auth/logout", { headers: { Origin: "https://evil.example", ...jar } })).status], [403, 403, 403, 403, 403, 403]);
  eq("the site's own cookie calls work as before", [(await call("GET /wallet", { headers: jar })).status, (await call("GET /wallet", { headers: { Origin: SITE, ...jar } })).status, (await call("POST /sync", { headers: { Origin: SITE, ...jar }, body: { events: [] } })).status], [200, 200, 200]);
  eq("a cookie signs nobody in to anything: the sign-in endpoints never read it", [(await call("POST /auth/refresh", { headers: { Origin: SITE, ...jar } })).status, (await call("POST /auth/google", { headers: { Origin: SITE, ...jar }, body: {} })).status], [401, 401]);
}

/* ───────────── the website's own sign-in is as it was ───────────── */
{
  section();
  const session = await seal(baseEnv, { id: "google:6001", provider: "google", name: "Web Player", email: "", avatar: "" }, 30 * 86400);
  const site = (file) => import(pathToFileURL(path.join(ROOT, "functions", "api", "auth", file)).href);
  const who = await (await site("session.js")).onRequestGet({ request: new Request(`${SITE}/api/auth/session`, { headers: { Cookie: `__Host-sh_session=${session}` } }), env: baseEnv });
  eq("the session endpoint knows the cookie's player", (await who.json()).user.id, "google:6001");
  const appToken = (await guest()).token;
  const not = await (await site("session.js")).onRequestGet({ request: new Request(`${SITE}/api/auth/session`, { headers: { Cookie: `__Host-sh_session=${appToken}` } }), env: baseEnv });
  eq("…and an app token in the cookie is nobody", (await not.json()).user, null);
  eq("an expired site session is over: the year of grace is the app's renewal only", [await unseal(baseEnv, await seal(baseEnv, { id: "google:6001" }, -60)), (await unseal(baseEnv, await seal(baseEnv, { id: "google:6001" }, -60), 3600)).id], [null, "google:6001"]);
  const logout = (await site("logout.js")).onRequestPost;
  eq("signing out of the site is same-origin only, as before", [(await logout({ request: new Request(`${SITE}/api/auth/logout`, { method: "POST", headers: { Origin: SITE } }), env: baseEnv })).status, (await logout({ request: new Request(`${SITE}/api/auth/logout`, { method: "POST", headers: { Origin: APP_ORIGIN } }), env: baseEnv })).status], [200, 403]);
  // SEC-08 (2026-11-29): the sign-out ends the session on the server, so a copy of the cookie is dead too; a new sign-in works
  const sessionOf = async (cookie) => (await (await (await site("session.js")).onRequestGet({ request: new Request(`${SITE}/api/auth/session`, { headers: { Cookie: `__Host-sh_session=${cookie}` } }), env: baseEnv })).json()).user;
  const copied = await seal(baseEnv, { id: "google:6002", provider: "google", name: "Copied", email: "", avatar: "" }, 30 * 86400);
  const before = (await sessionOf(copied))?.id;
  await new Promise((r) => setTimeout(r, 2));
  const out = await logout({ request: new Request(`${SITE}/api/auth/logout`, { method: "POST", headers: { Origin: SITE, Cookie: `__Host-sh_session=${copied}` } }), env: baseEnv });
  await new Promise((r) => setTimeout(r, 2));
  const again = await seal(baseEnv, { id: "google:6002", provider: "google", name: "Copied", email: "", avatar: "" }, 30 * 86400);
  eq("SEC-08: after a sign-out the old cookie (or any copy of it) is nobody; a session made after it works; another account is untouched", [before, out.status, await sessionOf(copied), (await sessionOf(again))?.id, (await sessionOf(session))?.id], ["google:6002", 200, null, "google:6002", "google:6001"]);
  eq("a site sign-in is still the account <provider>:<sub>: the callback does not read `identities`", /identities|accounts\.js/.test(fs.readFileSync(path.join(ROOT, "functions", "api", "auth", "[provider]", "callback.js"), "utf8")), false);
}

/* ───────────── the books, after all of it ───────────── */
{
  const run = new Map();
  let chain = true;
  for (const l of rows("SELECT account_id, currency, delta, balance_after FROM ledger ORDER BY seq")) {
    const k = `${l.account_id}|${l.currency}`, next = (run.get(k) || 0) + l.delta;
    if (next !== l.balance_after) chain = false;
    run.set(k, next);
  }
  ok("every ledger line continues the one before", chain);
  ok("every wallet is the sum of its ledger", rows("SELECT account_id, coins, hints FROM wallets").every((w) => w.coins === (run.get(`${w.account_id}|coin`) || 0) && w.hints === (run.get(`${w.account_id}|hint`) || 0)));
  ok("no balance below zero", !one("SELECT 1 AS x FROM wallets WHERE coins < 0 OR hints < 0"));
  ok("every closed account is a guest or a Play Games account, closed once, in one of the two ways", rows("SELECT id, kind, merge_how, merge_op, merged_at FROM accounts WHERE merged_into IS NOT NULL").every((a) => (a.kind === "guest" || (a.kind === "full" && a.id.startsWith("pgs:"))) && ["moved", "solves"].includes(a.merge_how) && a.merge_op && a.merged_at) && !one("SELECT 1 AS x FROM accounts WHERE merge_op IS NOT NULL GROUP BY merge_op HAVING COUNT(*) > 1"));
  ok("every Play Games account that was merged has its sign-in linked to the account it became", rows("SELECT id, merged_into FROM accounts WHERE merged_into IS NOT NULL AND id LIKE 'pgs:%'").every((a) => one("SELECT account_id FROM identities WHERE provider = 'pgs' AND sub = ?", a.id.slice(4))?.account_id === a.merged_into));
  ok("a guest that moved has an empty wallet and nothing else", rows("SELECT id FROM accounts WHERE merge_how = 'moved'").every((a) => wallet(a.id).coins === 0 && wallet(a.id).hints === 0 && ["inventory", "solves", "quest_state", "streaks", "hint_uses", "social_visits", "ad_tickets"].every((t) => !one(`SELECT 1 AS x FROM ${t} WHERE account_id = ?`, a.id))));
  ok("what moved out of the guests is what moved in to the accounts", rows("SELECT a.id, a.merged_into FROM accounts a WHERE a.merge_how = 'moved'").every((a) => ["coin", "hint"].every((c) => {
    const left = one("SELECT COALESCE(SUM(delta), 0) AS s FROM ledger WHERE account_id = ? AND currency = ? AND reason = 'merge' AND ref = ?", a.id, c, a.merged_into).s; // its closing lines (a Play Games account may have merge lines coming in too)
    const came = one("SELECT COALESCE(SUM(delta), 0) AS s FROM ledger WHERE account_id = ? AND currency = ? AND json_extract(meta, '$.from') = ?", a.merged_into, c, a.id).s;
    return left + came === 0;
  })));
  // an open account's contracts were paid by its own solve lines, by those of the guests that moved in whole, and by the
  // credit for the new contracts of the guests that did not: together exactly the price of each contract it holds, once
  // (followed down the chain: a guest that moved into a Play Games account that later moved on)
  const sum = (sql, ...binds) => one(`SELECT COALESCE(SUM(${sql}`, ...binds).s;
  const movedIn = (id) => rows("SELECT id FROM accounts WHERE merged_into = ? AND merge_how = 'moved'", id).flatMap((g) => [g.id, ...movedIn(g.id)]);
  ok("a contract never paid one account twice, whoever closed it first", !one("SELECT 1 AS x FROM solves GROUP BY account_id, case_id HAVING COUNT(*) > 1") && rows("SELECT id FROM accounts WHERE merged_into IS NULL").every((a) =>
    [a.id, ...movedIn(a.id)].reduce((t, id) => t + sum("delta), 0) AS s FROM ledger WHERE account_id = ? AND currency = 'coin' AND (reason = 'solve' OR (reason = 'merge' AND json_extract(meta, '$.how') = 'solves'))", id), 0)
    === sum("paid), 0) AS s FROM solves WHERE account_id = ?", a.id)));
  ok("a social visit never paid one account twice", !one("SELECT 1 AS x FROM ledger WHERE reason = 'social' GROUP BY account_id, ref HAVING COUNT(*) > 1"));
  ok("every device belongs to an account that exists", !one("SELECT 1 AS x FROM devices d WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = d.account_id)"));
  ok("no live device belongs to a closed account that moved", !one("SELECT 1 AS x FROM devices d JOIN accounts a ON a.id = d.account_id WHERE a.merge_how = 'moved' AND d.revoked_at IS NULL AND d.last_seen > a.merged_at"));
}

/* ───────────── deleting the account: its phones, its linked sign-ins, the guests it grew from ───────────── */
{
  const A = "google:4001", grew = rows("SELECT id FROM accounts WHERE merged_into = ?", A).map((a) => a.id);
  ok("(the account has a linked sign-in, a phone and a guest behind it)", grew.length > 0 && !!one("SELECT 1 AS x FROM identities WHERE account_id = ?", A) && !!one("SELECT 1 AS x FROM devices WHERE account_id = ?", A));
  await eraseAppAccount(baseEnv, A);
  eq("everything of it is erased", [["wallets", "ledger", "solves", "devices", "identities"].filter((t) => one(`SELECT 1 AS x FROM ${t} WHERE account_id = ?`, A)), account(A), grew.filter((id) => account(id) || one("SELECT 1 AS x FROM ledger WHERE account_id = ?", id) || one("SELECT 1 AS x FROM wallets WHERE account_id = ?", id))], [[], undefined, []]);
  const request = requestOf("POST /auth/google", { body: {} });
  eq("the sign-in that was linked to it is its own account again", (await signInCore(await appDoor(request, baseEnv), request, { provider: "github", sub: "77", name: "", avatar: "" }, {})).body.account.id, "github:77");
}

/* ───────────── a database without this migration: the app's API waits, the site's erasure still works ───────────── */
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shadoku-migrations-"));
  for (const f of ["0001_app_wallet.sql", "0002_app_seed.sql"]) fs.copyFileSync(path.join(ROOT, "migrations", f), path.join(dir, f));
  const before = openD1(dir);
  fs.rmSync(dir, { recursive: true, force: true });
  const fresh = await import(`${pathToFileURL(path.join(ROOT, "functions", "_lib", "app", "context.js")).href}?before-0003`); // a new isolate: nothing remembered
  const env = { ...baseEnv, SHADOKU_DB: before };
  const door = await fresh.appDoor(new Request(`${SITE}/api/app/auth/guest`, { method: "POST" }), env);
  const ctx = await fresh.appContext(new Request(`${SITE}/api/app/wallet`, { headers: { Authorization: `Bearer ${await sealAppToken(baseEnv, { id: "google:7001" })}` } }), env);
  eq("until 0003 is applied the app's API answers 503 schema", [door.error && door.error.status, ctx.error && ctx.error.status, (await ctx.error.json()).error], [503, 503, "schema"]);
  before.raw.exec("INSERT INTO accounts (id, kind, created) VALUES ('google:7001', 'full', 0); INSERT INTO wallets (account_id) VALUES ('google:7001')");
  await fresh.eraseAppAccount(env, "google:7001");
  eq("…and deleting an account on the site still erases its wallet", [before.raw.prepare("SELECT COUNT(*) AS n FROM wallets").get().n, before.raw.prepare("SELECT COUNT(*) AS n FROM accounts").get().n], [0, 0]);
}

console.log(`${n} checks, ${bad.length} failed`);
bad.forEach((b) => console.log("  FAIL " + b));
process.exit(bad.length ? 1 : 0);
