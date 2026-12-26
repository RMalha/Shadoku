// Phase 15 on the server (rankings, push notifications, Play Integrity in observe mode), tested in plain node:   npm run test:push
// Real endpoint handlers on the production host, a SQLite database with the real migrations/, Google played by a fake (no network):
//   - GET /api/app/ranking/story and /community: the score, who is left out, the caller's own row, a guest's view
//   - push.js: nothing sent without a key or a phone; the FCM v1 message; once per event; a dead token is forgotten; the hourly limit;
//     a friendly-match invitation pushes the invited player; erasure and retention know push_log; POST /devices before and after 0013
//   - integrity_observe.js: a token on guest creation, a reward-bearing sync, an ad claim, a billing verify and the 1v1 queue is decoded and
//     kept, a failing or missing one is flagged, and NOTHING IS EVER REFUSED (the status is the same with or without a token)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openD1 } from "./lib/d1-sqlite.mjs";
import { sealAppToken, eraseAppAccount } from "../functions/_lib/app/context.js";
import { integrityHash } from "../functions/_lib/app/integrity.js";
import { PLAY_PACKAGE } from "../functions/_lib/app/google.js";
import { pushMessage, PUSH_KINDS, PUSH_PER_HOUR } from "../functions/_lib/app/push.js";
import { syncRef, tokenOf, INTEGRITY_HEADER } from "../functions/_lib/app/integrity_observe.js";
import { sweepExpired } from "../functions/_lib/retention.js";
import { AD_CLAIM_WAIT_MS } from "../functions/_lib/app/economy.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITE = "https://www.shadoku.net", HOUR = 3600 * 1000, enc = new TextEncoder();
let n = 0; const bad = [];
const ok = (what, cond) => { n++; if (!cond) bad.push(what); };
const eq = (what, got, want) => ok(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`, JSON.stringify(got) === JSON.stringify(want));
{ const { warn } = console; console.warn = (...a) => { if (!/"at":"(google|push|integrity)"/.test(String(a[0]))) warn(...a); }; }

/* ───────────── a service account made for this run, and Google played by a fake ───────────── */
const b64 = (buf) => Buffer.from(buf).toString("base64");
const RSA = { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" };
const sa = await crypto.subtle.generateKey(RSA, true, ["sign", "verify"]);
const keyFile = async (project, email) => JSON.stringify({
  type: "service_account", project_id: project, private_key_id: "k1", client_email: email,
  private_key: `-----BEGIN PRIVATE KEY-----\n${b64(await crypto.subtle.exportKey("pkcs8", sa.privateKey)).match(/.{1,64}/g).join("\n")}\n-----END PRIVATE KEY-----\n`,
});
const FCM_KEY = await keyFile("shadoku-fcm", "fcm@shadoku-fcm.iam.gserviceaccount.com");
const PLAY_KEY = await keyFile("shadoku-cloud", "play@shadoku-cloud.iam.gserviceaccount.com");

const G = { calls: [], tokens: [], fcm: [], verdicts: new Map(), fcmAnswer: () => ({ status: 200, body: { name: "projects/x/messages/1" } }) };
const reply = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
async function googleFetch(url, init = {}) {
  url = String(url);
  const call = { url, method: init.method || "GET", body: init.body ? String(init.body) : "", auth: (init.headers && init.headers.Authorization) || "" };
  G.calls.push(call);
  if (url === "https://oauth2.googleapis.com/token") {
    const [h, p, s] = String(new URLSearchParams(call.body).get("assertion")).split("."), claims = JSON.parse(Buffer.from(p, "base64url").toString());
    if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", sa.publicKey, Buffer.from(s, "base64url"), enc.encode(`${h}.${p}`)))) return reply(400, { error: "invalid_grant" });
    G.tokens.push({ scope: claims.scope, iss: claims.iss, token: `ya29.fake-${G.tokens.length + 1}` });
    return reply(200, { access_token: G.tokens.at(-1).token, expires_in: 3600 });
  }
  const held = G.tokens.find((t) => call.auth === `Bearer ${t.token}`);
  if (!held) return reply(401, { error: { message: "no token" } });
  if (url.startsWith("https://fcm.googleapis.com/v1/projects/")) {
    if (held.scope !== "https://www.googleapis.com/auth/firebase.messaging") return reply(403, { error: { message: "scope" } });
    const body = JSON.parse(call.body); G.fcm.push({ url, body, iss: held.iss });
    const a = G.fcmAnswer(body.message.token);
    return reply(a.status, a.body);
  }
  if (url === `https://playintegrity.googleapis.com/v1/${PLAY_PACKAGE}:decodeIntegrityToken`) {
    const payload = G.verdicts.get(JSON.parse(call.body).integrity_token);
    return payload ? reply(200, { tokenPayloadExternal: payload }) : reply(400, { error: { message: "cannot be decrypted" } });
  }
  return reply(404, {});
}

/* ───────────── harness ───────────── */
const d1 = openD1(path.join(ROOT, "migrations"));
let NOW = Date.UTC(2026, 10, 28, 12);
const kv = new Map();
const KV = { get: async (k, type) => (kv.has(k) ? (type === "json" ? JSON.parse(kv.get(k)) : kv.get(k)) : null), put: async (k, v) => { kv.set(k, String(v)); }, delete: async (k) => { kv.delete(k); } };
const BARE = { SHADOKU_DB: d1, SHADOKU_KV: KV, SESSION_SECRET: "test-secret-".repeat(4), NOW: () => NOW, GOOGLE_FETCH: googleFetch, GOOGLE_PAUSE: async () => {} };
const WITH_FCM = { ...BARE, FCM_SERVICE_ACCOUNT: FCM_KEY };
const WITH_PLAY = { ...BARE, PLAY_SERVICE_ACCOUNT: PLAY_KEY }; // Play Integrity (and, as a fallback, FCM: same Cloud project)
const ALL = { ...BARE, FCM_SERVICE_ACCOUNT: FCM_KEY, PLAY_SERVICE_ACCOUNT: PLAY_KEY, ADMOB_AD_UNITS: "ca-app-pub-0000000000000000/2747237135" };

const sealed = new Map();
const tokenFor = async (id, dev = "") => { const k = `${id}|${dev}`; if (!sealed.has(k)) sealed.set(k, await sealAppToken(BARE, { id, dev })); return sealed.get(k); };
async function hit(method, where, { as, dev = "", token, body, env = ALL, headers = {} } = {}) {
  const url = new URL(SITE + where);
  let file = `${url.pathname.slice("/api/".length)}.js`;
  if (!fs.existsSync(path.join(ROOT, "functions", "api", file))) file = file.replace(/\.js$/, "/index.js");
  const handler = (await import(pathToFileURL(path.join(ROOT, "functions", "api", file)).href))[`onRequest${method[0]}${method.slice(1).toLowerCase()}`];
  const h = new Headers({ "CF-Connecting-IP": `10.9.${Math.floor(n / 200)}.${n % 200}`, ...headers });
  if (as) h.set("Authorization", `Bearer ${await tokenFor(as, dev)}`);
  if (token) h.set("Authorization", `Bearer ${token}`);
  const request = new Request(url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const res = await handler({ request, env, params: {} });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const rows = (sql, ...b) => d1.raw.prepare(sql).all(...b);
const one = (sql, ...b) => rows(sql, ...b)[0];
const full = (id) => { d1.raw.prepare("INSERT INTO accounts (id, kind, created) VALUES (?, 'full', ?)").run(id, NOW); d1.raw.prepare("INSERT INTO wallets (account_id) VALUES (?)").run(id); };
const phone = (dev, account, fcm = "") => d1.raw.prepare("INSERT INTO devices (id, account_id, fcm_token, created, last_seen) VALUES (?, ?, ?, ?, ?)").run(dev, account, fcm, NOW, NOW);
const flagsOf = (id) => rows("SELECT detail FROM flags WHERE account_id = ? AND kind = 'integrity' ORDER BY id", id).map((f) => JSON.parse(f.detail));

/* ═════════════ rankings ═════════════ */
const caseRow = (id, mode, diff, people) => d1.raw.prepare("INSERT INTO case_index (case_id, mode, difficulty, size, people) VALUES (?, ?, ?, 6, ?)").run(id, mode, diff, people);
caseRow("S1", "story", "Easy", 6); caseRow("S2", "story", "Easy", 6); caseRow("T1", "tutorial", "Easy", 6); caseRow("D1", "classic", "Easy", 6);
const solve = (acc, caseId, seconds, hints = 0, mode = "story", flagged = 0, diff = "easy") => d1.raw.prepare(
  "INSERT INTO solves (account_id, case_id, mode, difficulty, seconds, hints, device_at, at, day, paid, flagged, op) VALUES (?, ?, ?, ?, ?, ?, 0, ?, '2026-11-28', 0, ?, 'op')").run(acc, caseId, mode, diff, seconds, hints, NOW, flagged);
for (const id of ["google:a", "google:b", "google:c", "google:banned", "google:cheat"]) full(id);
d1.raw.prepare("UPDATE accounts SET banned = 1 WHERE id = 'google:banned'").run();
d1.raw.prepare("INSERT INTO accounts (id, kind, created) VALUES ('guest:g1', 'guest', ?)").run(NOW);
// par of Easy is 480 s: 4 x (6 + 1) = 28 points a contract, + round(5 x 480 / (480 + t))
solve("google:a", "S1", 480); // 28 + round(2.5) = 31
solve("google:a", "S2", 480, 2); // 28 - 8 + 3 = 23   (hints cost 4 each)
solve("google:b", "S1", 60); // 28 + round(5 x 480 / 540 = 4.44) = 32
solve("google:b", "T1", 60, 0, "tutorial"); // a tutorial: not counted
solve("google:b", "D1", 60, 0, "daily"); // a daily: not counted
solve("google:c", "S1", 100, 30); // 28 - min(120, 28) = 0, + round(4.14) = 4
solve("google:banned", "S1", 10); solve("google:cheat", "S1", 2, 0, "story", 1); solve("guest:g1", "S1", 50);
for (const [id, name] of [["google:a", "Alice"], ["google:b", "Bob"], ["google:c", "Cleo"]]) kv.set(`user:${id}`, JSON.stringify({ username: name }));
{
  const r = await hit("GET", "/api/app/ranking/story", { as: "google:c" });
  eq("the story ranking: banned, flagged, guest and non-story solves are left out, then by score", r.body.players.map((p) => [p.rank, p.score, p.solved, p.me]), [[1, 54, 2, false], [2, 32, 1, false], [3, 4, 1, true]]);
  eq("the caller's own row is in the list and also in `me`", [r.status, r.body.me && r.body.me.rank, r.body.total], [200, 3, 3]);
  eq("no account id anywhere", JSON.stringify(r.body).includes("google:"), false);
  // a codename comes from the account's record, "Agent" without one
  const names = r.body.players.map((p) => p.name);
  ok(`names come from the accounts' records (got ${names})`, names.join() === "Agent,Agent,Agent" || names.join() === "Alice,Bob,Cleo");
  const g = await hit("GET", "/api/app/ranking/story", { as: "guest:g1" });
  eq("a guest sees the list and has no row of its own", [g.status, g.body.players.length, g.body.me, g.body.players.some((p) => p.me)], [200, 3, null, false]);
  const nobody = await hit("GET", "/api/app/ranking/story", { as: "google:cheat" });
  eq("an account with no counted solve has no row but sees the list", [nobody.body.me, nobody.body.players.length], [null, 3]);
  // 25 more players: the caller below the top 20 still gets its true place
  for (let i = 0; i < 25; i++) { const id = `google:p${i}`; full(id); solve(id, "S1", 200 + i); }
  full("google:low"); solve("google:low", "S2", 5000, 30);
  const low = await hit("GET", "/api/app/ranking/story", { as: "google:low" });
  eq("the top 20 and, past it, the caller's own row with its true place", [low.body.players.length, low.body.me.rank, low.body.me.me, low.body.total, low.body.players.some((p) => p.me)], [20, 29, true, 29, false]);
  // the same points: the player who needed fewer contracts comes first
  full("google:tie2"); solve("google:tie2", "S1", 480, 4); solve("google:tie2", "S2", 100, 6); // (28 - 16 + 3) + (28 - 24 + 4) = 23
  full("google:tie1"); solve("google:tie1", "S1", 300, 2); // 28 - 8 + round(3.08) = 23
  const two = (await hit("GET", "/api/app/ranking/story", { as: "google:tie2" })).body.me, single = (await hit("GET", "/api/app/ranking/story", { as: "google:tie1" })).body.me;
  eq("a tie on points: fewer contracts first", [single.score, two.score, single.solved, two.solved, two.rank - single.rank], [23, 23, 1, 2, 1]);
}
// community: authors by stars
{
  const pz = (id, author, name, stars, plays, avatar = "") => d1.raw.prepare(
    "INSERT INTO puzzles (id, author_id, author, author_avatar, title, theme, size, difficulty, diff_rank, suspects, data, created, plays, solves, rating_sum, rating_count) VALUES (?, ?, ?, ?, 't', 'x', 6, 'Easy', 1, 5, '{}', ?, ?, 0, ?, ?)").run(id, author, name, avatar, NOW, plays, stars, stars ? 1 : 0);
  pz("p1", "google:a", "Alice", 5, 10); pz("p2", "google:a", "Alice", 4, 5); pz("p3", "google:b", "Bob", 9, 3, "L:abc"); pz("p4", "google:c", "Cleo", 9, 30);
  const r = await hit("GET", "/api/app/ranking/community", { as: "google:b" });
  eq("community: authors by total stars, then plays", r.body.players.map((p) => [p.rank, p.name, p.score, p.puzzles, p.plays, p.me]), [[1, "Cleo", 9, 1, 30, false], [2, "Alice", 9, 2, 15, false], [3, "Bob", 9, 1, 3, true]]);
  eq("community order: equal stars go to the one with more plays", r.body.players.map((p) => p.name), ["Cleo", "Alice", "Bob"]);
  eq("community: the caller's row, the total, and no account id", [r.body.me.rank, r.body.total, JSON.stringify(r.body).includes("google:")], [3, 3, false]);
  eq("only a portrait avatar is shown", r.body.players.map((p) => p.avatar), ["", "", "L:abc"]);
  const g = await hit("GET", "/api/app/ranking/community", { as: "guest:g1" });
  eq("community: a guest sees the list and no row of its own", [g.status, g.body.players.length, g.body.me], [200, 3, null]);
}

/* ═════════════ push ═════════════ */
eq("every kind has its strings and an English fallback", Object.values(PUSH_KINDS).every((k) => k.title && k.body && k.en.length === 2), true);
{
  const m = pushMessage("tok", "duel_invite", { ref: "inv1", args: ["Zed\nthe\u0007Bold"] }).message;
  eq("the FCM message: token, English fallback, Android's own localisation keys, the kind in data", [m.token, m.notification, m.android.notification, m.android.priority, m.data],
    ["tok", { title: "Friendly match", body: "Zed the Bold invites you to a friendly match." }, { channel_id: "shadoku_social", title_loc_key: "push_duel_invite_title", body_loc_key: "push_duel_invite_body", body_loc_args: ["Zed the Bold"] }, "HIGH", { kind: "duel_invite", ref: "inv1" }]);
}
{
  // POST /api/app/devices: before 0013's columns exist it falls back, after it stamps fcm_at and starts the failure count again
  full("google:r"); phone("dev-r", "google:r");
  const r = await hit("POST", "/api/app/devices", { as: "google:r", dev: "dev-r", body: { fcmToken: "tok-r-1", appVersion: "1.3.0" } });
  eq("the device token is kept with when it came", [r.status, one("SELECT fcm_token, fcm_at, push_fail, app_version FROM devices WHERE id = 'dev-r'")], [200, { fcm_token: "tok-r-1", fcm_at: NOW, push_fail: 0, app_version: "1.3.0" }]);
  const bad1 = await hit("POST", "/api/app/devices", { as: "google:r", dev: "dev-r", body: { fcmToken: "has spaces" } });
  eq("a token with odd characters is refused", bad1.status, 400);
  d1.raw.prepare("UPDATE devices SET fcm_token = '' WHERE id = 'dev-r'").run();
}
{
  // sender, receiver with two phones (one revoked), a guest, a banned account
  full("google:from"); full("google:to"); full("google:nophone"); d1.raw.prepare("INSERT INTO accounts (id, kind, created) VALUES ('guest:gp', 'guest', ?)").run(NOW);
  phone("dev-from", "google:from"); phone("dev-to1", "google:to", "tok-to-1"); phone("dev-to2", "google:to", "tok-to-2"); phone("dev-to-old", "google:to", "tok-old");
  d1.raw.prepare("UPDATE devices SET revoked_at = ? WHERE id = 'dev-to-old'").run(NOW); phone("dev-nophone", "google:nophone");
  // a friendly invitation is for a friend only since migration 0017 (friends.js; scripts/test-social.mjs)
  d1.raw.prepare("INSERT INTO friendships (id, requester, addressee, pair, state, created) VALUES ('00000000-0000-4000-8000-000000000001', 'google:from', 'google:to', ?, 'accepted', ?)").run("google:from\ngoogle:to", NOW);
  const invite =(as, to, env = ALL) => hit("POST", "/api/app/duel/invites", { as, dev: as === "google:from" ? "dev-from" : "", body: { to }, env });

  let r = await invite("google:from", "google:to", BARE);
  eq("with no FCM key the invitation is made and nothing is pushed", [r.status, r.body.ok, G.fcm.length, rows("SELECT * FROM push_log").length], [200, true, 0, 0]);
  d1.raw.prepare("DELETE FROM duel_invites").run();
  r = await invite("google:from", "google:to");
  eq("with a key the invitation pushes the invited player's two live phones, once, not the signed-out one", [r.status, G.fcm.map((f) => f.body.message.token).sort(), G.fcm[0].url, G.fcm[0].iss],
    [200, ["tok-to-1", "tok-to-2"], "https://fcm.googleapis.com/v1/projects/shadoku-fcm/messages:send", "fcm@shadoku-fcm.iam.gserviceaccount.com"]);
  eq("…with the sender's codename and the invitation as what it is about", [G.fcm[0].body.message.data.kind, G.fcm[0].body.message.data.ref === r.body.invite.id, rows("SELECT kind, sent, failed FROM push_log")], ["duel_invite", true, [{ kind: "duel_invite", sent: 2, failed: 0 }]]);
  const before = G.fcm.length;
  r = await invite("google:from", "google:to");
  eq("the same invitation again (a retry) pushes nothing more", [r.body.duplicate, G.fcm.length], [true, before]);
  eq("the access token for FCM is its own scope", G.tokens.filter((t) => t.scope.endsWith("firebase.messaging")).length >= 1, true);
  ok("no FCM token or message text appears in any log row", !JSON.stringify(rows("SELECT * FROM push_log")).includes("tok-to"));
}
{
  const { pushTo } = await import("../functions/_lib/app/push.js");
  const ctx = (id = "google:from") => ({ d: d1, env: WITH_FCM, id, now: NOW });
  eq("a push to oneself, to a guest, to nobody and to a banned account is skipped", [
    (await pushTo(ctx(), "google:from", { kind: "duel_invite", ref: "x1" })).skipped, (await pushTo(ctx(), "guest:gp", { kind: "duel_invite", ref: "x2" })).skipped,
    (await pushTo(ctx(), "google:nobody", { kind: "duel_invite", ref: "x3" })).skipped, (await pushTo(ctx(), "google:banned", { kind: "duel_invite", ref: "x4" })).skipped,
    (await pushTo(ctx(), "google:to", { kind: "nonsense" })).skipped,
  ], ["self", "no_account", "no_account", "no_account", "kind"]);
  eq("an account with no phone with a token is skipped, and leaves no log row", [(await pushTo(ctx(), "google:nophone", { kind: "friend_request", ref: "f1" })).skipped, rows("SELECT * FROM push_log WHERE account_id = 'google:nophone'").length], ["no_phone", 0]);
  eq("the same friend request pushes once", [(await pushTo(ctx(), "google:to", { kind: "friend_request", ref: "f2", args: ["Ann"] })).sent, (await pushTo(ctx(), "google:to", { kind: "friend_request", ref: "f2" })).skipped], [2, "duplicate"]);
  eq("without the FCM key but with the Play one (same Cloud project) the push goes out as that account", (await pushTo({ ...ctx(), env: WITH_PLAY }, "google:to", { kind: "inbox_message", ref: "m1", args: ["Ann"] })).sent, 2);
  eq("…as the project of that key", G.fcm.at(-1).url, "https://fcm.googleapis.com/v1/projects/shadoku-cloud/messages:send");
  eq("with neither key nothing is sent", (await pushTo({ ...ctx(), env: BARE }, "google:to", { kind: "inbox_message", ref: "m2" })).skipped, "unconfigured");
  // a token FCM says is gone is forgotten at once; one that fails for other reasons after five tries
  NOW += 2 * HOUR; // the hourly count starts over
  G.fcmAnswer = (t) => (t === "tok-to-1" ? { status: 404, body: { error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } } } : { status: 503, body: { error: { status: "UNAVAILABLE" } } });
  const r = await pushTo(ctx(), "google:to", { kind: "inbox_message", ref: "m3", args: ["Ann"] });
  eq("an unregistered token is cleared; a failing one is counted", [r.sent, one("SELECT fcm_token FROM devices WHERE id = 'dev-to1'").fcm_token, one("SELECT fcm_token, push_fail FROM devices WHERE id = 'dev-to2'")], [0, "", { fcm_token: "tok-to-2", push_fail: 1 }]);
  for (let i = 4; i < 8; i++) { NOW += 2 * HOUR; await pushTo(ctx(), "google:to", { kind: "inbox_message", ref: `m${i}` }); }
  eq("a token that failed five times in a row is forgotten", one("SELECT fcm_token, push_fail FROM devices WHERE id = 'dev-to2'").fcm_token, "");
  G.fcmAnswer = () => ({ status: 200, body: {} });
  // the hourly limit
  full("google:busy"); phone("dev-busy", "google:busy", "tok-busy"); NOW += 3 * HOUR;
  const sent = []; for (let i = 0; i < PUSH_PER_HOUR + 3; i++) sent.push((await pushTo(ctx(), "google:busy", { kind: "inbox_message", ref: `b${i}` })).skipped || "ok");
  eq("a person gets at most an hour's limit of pushes", [sent.filter((s) => s === "ok").length, sent.at(-1)], [PUSH_PER_HOUR, "limit"]);
  eq("the test push works on oneself", (await pushTo({ ...ctx("google:busy"), now: NOW + 2 * HOUR }, "google:busy", { kind: "test", self: true })).sent, 1);
  // a database without 0013's table
  const r2 = await pushTo({ d: { prepare: () => ({ bind: () => ({ first: async () => { throw new Error("no such table: push_log"); } }) }), batch: async () => { throw new Error("no such table: push_log"); } }, env: WITH_FCM, id: "x", now: NOW }, "google:to", { kind: "inbox_message", ref: "z" });
  eq("without migration 0013 it sends nothing and fails nothing", r2.skipped, "schema");
}
{
  // the test endpoint exists on test hosts only
  const prod = await hit("POST", "/api/app/push/test", { as: "google:busy", dev: "", body: {}, env: { ...ALL, DEV_PUSH: "1" } });
  eq("the test push is 404 on the site's own domain even with the switch on", prod.status, 404);
}
{
  // erasure and retention
  full("google:gone"); phone("dev-gone", "google:gone", "tok-gone");
  d1.raw.prepare("INSERT INTO push_log (account_id, kind, ref, at) VALUES ('google:gone', 'test', '', ?)").run(NOW);
  d1.raw.prepare("INSERT INTO push_log (account_id, kind, ref, at) VALUES ('google:keep', 'test', '', ?)").run(NOW - 40 * 24 * HOUR);
  d1.raw.prepare("INSERT INTO push_log (account_id, kind, ref, at) VALUES ('google:keep', 'test', '', ?)").run(NOW - 10 * 24 * HOUR);
  const swept = await sweepExpired(BARE, { now: NOW });
  eq("retention: a push record goes after 30 days", [swept.push_log, rows("SELECT COUNT(*) AS n FROM push_log WHERE account_id = 'google:keep'")[0].n], [1, 1]);
  await eraseAppAccount(BARE, "google:gone");
  eq("erasing an account erases its push records and phones", [rows("SELECT * FROM push_log WHERE account_id = 'google:gone'").length, rows("SELECT * FROM devices WHERE account_id = 'google:gone'").length], [0, 0]);
}

/* ═════════════ Play Integrity, observe mode ═════════════ */
const VERDICT = JSON.parse(fs.readFileSync(path.join(ROOT, "scripts", "fixtures", "verifiers", "integrity-verdict.json"), "utf8")).tokenPayloadExternal;
let made = 0;
const itoken = async (action, ref, change = {}) => {
  const token = `eyJhbGciOiJBMjU2S1ciLCJlbmMiOiJBMjU2R0NNIn0.tok-${++made}`, v = structuredClone(VERDICT);
  v.requestDetails.requestHash = await integrityHash(action, ref); v.requestDetails.timestampMillis = String(NOW);
  for (const [where, value] of Object.entries(change)) { const [a, b] = where.split("."); v[a][b] = value; }
  G.verdicts.set(token, v);
  return token;
};
const verdictOf = (dev) => { const r = one("SELECT integrity, integrity_at FROM devices WHERE id = ?", dev); return r.integrity ? { ...JSON.parse(r.integrity), at: r.integrity_at } : null; };
eq("the header name and its reader", [INTEGRITY_HEADER, tokenOf(new Request(SITE, { headers: { "X-Shadoku-Integrity": "abc.def" } })), tokenOf(new Request(SITE, { headers: { "X-Shadoku-Integrity": "not a token!" } })), tokenOf(new Request(SITE))], ["x-shadoku-integrity", "abc.def", "", ""]);
eq("a sync's ref is its first reward-bearing event", [syncRef({ events: [{ eventId: "a", type: "hint_use" }, { eventId: "b", type: "solve" }, { eventId: "c", type: "streak_claim" }] }), syncRef({ events: [{ eventId: "a", type: "hint_use" }] }), syncRef({})], ["b", "", ""]);
{
  // guest creation
  const install = "11111111-2222-3333-4444-555555555555";
  const t = await itoken("guest", install);
  let r = await hit("POST", "/api/app/auth/guest", { body: { installId: install }, headers: { [INTEGRITY_HEADER]: t } });
  eq("a guest made with a token: its phone's row keeps the verdict", [r.status, verdictOf(r.body.device)], [200, { state: "pass", why: [], app: "PLAY_RECOGNIZED", device: ["MEETS_DEVICE_INTEGRITY"], licence: "LICENSED", version: "42", for: "guest", at: NOW }]);
  r = await hit("POST", "/api/app/auth/guest", { body: { installId: "22222222-2222-3333-4444-555555555555" } });
  eq("a guest made with no token is made all the same, and flagged as missing", [r.status, !!r.body.token, flagsOf(r.body.account.id).map((f) => [f.for, f.state])], [200, true, [["guest", "missing"]]]);
  const wrongHash = await itoken("guest", "someone-else");
  r = await hit("POST", "/api/app/auth/guest", { body: { installId: "33333333-2222-3333-4444-555555555555" }, headers: { [INTEGRITY_HEADER]: wrongHash } });
  eq("a token made for another request is flagged (request), and the guest is still made", [r.status, flagsOf(r.body.account.id)[0].why, verdictOf(r.body.device).state], [200, ["request"], "fail"]);
  r = await hit("POST", "/api/app/auth/guest", { body: { installId: "44444444-2222-3333-4444-555555555555" }, headers: { [INTEGRITY_HEADER]: "garbage.token" } });
  eq("a token Google cannot decode is flagged invalid, nothing refused", [r.status, flagsOf(r.body.account.id).map((f) => f.state)], [200, ["invalid"]]);
  const before = G.calls.length;
  r = await hit("POST", "/api/app/auth/guest", { body: { installId: "55555555-2222-3333-4444-555555555555" }, env: BARE });
  eq("without the service account it asks Google nothing and flags nothing", [r.status, G.calls.length, rows("SELECT COUNT(*) AS n FROM flags WHERE account_id = ?", r.body.account.id)[0].n], [200, before, 0]);
}
{
  // a signed-in phone: a sync, a billing verify, the queue, an ad claim
  full("google:i"); phone("dev-i", "google:i");
  const sync = (events, headers = {}, env = ALL) => hit("POST", "/api/app/sync", { as: "google:i", dev: "dev-i", body: { events, tz: 0 }, headers, env });
  const ev = { eventId: "ev-1", type: "streak_claim", date: "2026-11-28" };
  let r = await sync([{ eventId: "h1", type: "hint_use", caseId: "S1" }]);
  eq("a sync with no reward asks for nothing and flags nothing", [r.status, flagsOf("google:i").length, verdictOf("dev-i")], [200, 0, null]);
  r = await sync([ev], { [INTEGRITY_HEADER]: await itoken("sync", "ev-1") });
  eq("a reward-bearing sync with its token: the verdict is kept for the phone", [r.status, verdictOf("dev-i").state, verdictOf("dev-i").for], [200, "pass", "sync"]);
  const at = verdictOf("dev-i").at, calls = G.calls.length;
  NOW += 60 * 1000;
  r = await sync([{ ...ev, eventId: "ev-2" }], { [INTEGRITY_HEADER]: await itoken("sync", "ev-2") });
  eq("a second token within five minutes is not decoded (a phone's quota)", [r.status, verdictOf("dev-i").at, G.calls.slice(calls).filter((c) => c.url.includes("decodeIntegrityToken")).length], [200, at, 0]);
  r = await sync([{ ...ev, eventId: "ev-3" }]);
  eq("a reward-bearing sync with no token is not flagged (the phone sends one every few minutes)", [r.status, flagsOf("google:i").length], [200, 0]);
  NOW += 6 * 60 * 1000;
  r = await sync([{ ...ev, eventId: "ev-4" }], { [INTEGRITY_HEADER]: await itoken("sync", "ev-4", { "deviceIntegrity.deviceRecognitionVerdict": [] }) });
  eq("a failing device verdict is kept and flagged, and the sync's own answer is the same", [r.status, verdictOf("dev-i").state, verdictOf("dev-i").why, flagsOf("google:i").map((f) => [f.for, f.why])], [200, "fail", ["device"], [["sync", ["device"]]]]);
  r = await hit("POST", "/api/app/billing/verify", { as: "google:i", dev: "dev-i", body: { sku: "coins_500", purchaseToken: "tok.purchase.1" }, headers: { [INTEGRITY_HEADER]: await itoken("billing", "tok.purchase.1") } });
  eq("billing: the token is bound to the purchase token; the verifier's own answer is unchanged", [r.status === 503 || r.status === 400 || r.status === 403 || r.status === 502, verdictOf("dev-i").for], [true, "billing"]);
  NOW += 6 * HOUR;
  // 1v1 queue: signed-in accounts only (409/503 on no boards is fine: the point is that nothing is refused for the token)
  const q1 = await hit("POST", "/api/app/duel/queue", { as: "google:i", dev: "dev-i", body: {}, headers: { [INTEGRITY_HEADER]: await itoken("duel_queue", "google:i|") } });
  const q2 = await hit("POST", "/api/app/duel/queue", { as: "google:i", dev: "dev-i", body: {} });
  eq("the 1v1 queue: the same status with a token and without one", q1.status, q2.status);
  eq("…and its verdict was kept", verdictOf("dev-i").for, q1.status === 200 ? "duel_queue" : "billing");
  // the ad claim reads the header as well as the body
  const ticket = (await hit("POST", "/api/app/ads/ticket", { as: "google:i", dev: "dev-i", body: { placement: "hint" } })).body.ticket;
  NOW += AD_CLAIM_WAIT_MS + 1000;
  const c = await hit("POST", "/api/app/ads/claim", { as: "google:i", dev: "dev-i", body: { ticket }, headers: { [INTEGRITY_HEADER]: await itoken("ad_claim", ticket) } });
  eq("an ad claim with its token in the header is read", [c.status, verdictOf("dev-i").for, c.body.result], [200, "ad_claim", "ok"]);
}

console.log(`${n} checks`);
if (bad.length) { console.error(`FAILED ${bad.length}:\n  ${bad.join("\n  ")}`); process.exit(1); }
console.log("OK");
