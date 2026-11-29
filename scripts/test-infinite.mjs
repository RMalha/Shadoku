// Infinite, server side (functions/_lib/app/infinite.js, /api/app/infinite/**, the "infinite" ad ticket in ads.js, the solve
// in earn.js, migrations/0010_app_infinite.sql, the pool tool tools/app_pool_push.py), tested in plain node:   npm run test:infinite
// Like scripts/test-duel.mjs: against a SQLite database with the real migrations/ applied, a KV in memory, and the test's own
// clock (env.NOW). The pool is loaded by running the real Python tool on boards made here. What is checked, above all: one
// account's 200 draws meet no board twice until the difficulty is empty, then the boards come back oldest first as replays
// that pay nothing; the fourth Infinite solve of a day pays 0 and still counts for quests; a ticket deals one board, once.
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openD1 } from "./lib/d1-sqlite.mjs";
import { APP_ORIGIN } from "../functions/_lib/app/cors.js";
import { onRequest as middleware } from "../functions/api/_middleware.js";
import { appContext, eraseAppAccount } from "../functions/_lib/app/context.js";
import { createTicket, payTicket } from "../functions/_lib/app/ads.js";
import { drawBoard } from "../functions/_lib/app/infinite.js";
import { REWARDS, questCounts } from "../functions/_lib/app/economy.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITE = "https://www.shadoku.net";

let n = 0; const bad = [];
const ok = (what, cond) => { n++; if (!cond) bad.push(what); };
const eq = (what, got, want) => ok(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`, JSON.stringify(got) === JSON.stringify(want));

/* ───────────── harness ───────────── */
let T = Date.UTC(2026, 10, 28, 9); // the server's clock (09:00 UTC, the account's day starts at UTC midnight): the test moves it
const kv = new Map();
const KV = { get: async (k, type) => (kv.has(k) ? (type === "json" ? JSON.parse(kv.get(k)) : kv.get(k)) : null), put: async (k, v) => { kv.set(k, String(v)); }, delete: async (k) => { kv.delete(k); } };
const VERIFIER = { verify: async (provider, body) => (typeof body.sub === "string" ? { ok: true, provider, sub: body.sub, name: `Player ${body.sub}`, avatar: "" } : { ok: false, error: "invalid" }) };
const siteTables = async (d) => { await (await import(`${pathToFileURL(path.join(ROOT, "functions", "_lib", "db.js")).href}?t=${Math.random()}`)).db({ SHADOKU_DB: d }); };
const d = openD1(path.join(ROOT, "migrations"));
await siteTables(d);
const env = { SHADOKU_DB: d, SHADOKU_KV: KV, SESSION_SECRET: "test-secret-".repeat(4), NOW: () => T, IDENTITY_VERIFIER: VERIFIER };
// every daily and weekly quest is dealt, so "still counts for quests" has quests to count on
d.raw.exec(`INSERT INTO app_config (k, v) VALUES ('daily_quests', '50'), ('weekly_quests', '50') ON CONFLICT (k) DO UPDATE SET v = excluded.v`);

let IP = 0;
async function app(method, where, token, body) {
  const url = new URL(SITE + where);
  const rel = url.pathname.replace(/^\/api\//, "");
  const file = [path.join(ROOT, "functions", "api", `${rel}.js`), path.join(ROOT, "functions", "api", rel, "index.js")].find((f) => fs.existsSync(f));
  const handler = (await import(pathToFileURL(file).href))[`onRequest${method[0]}${method.slice(1).toLowerCase()}`];
  const h = new Headers({ Origin: APP_ORIGIN, "CF-Connecting-IP": `10.9.0.${++IP % 250}` });
  if (token) h.set("Authorization", `Bearer ${token}`);
  const request = new Request(url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const res = await middleware({ request, env, next: (req) => handler({ request: req || request, env, params: {} }) });
  return { status: res.status, body: await res.json().catch(() => null) };
}
/** The same context an endpoint builds, without its rate limit (the limiter keeps real time: 200 draws would trip it). */
const ctxOf = async (token) => {
  const c = await appContext(new Request(`${SITE}/api/app/infinite/draw`, { method: "POST", headers: { Origin: APP_ORIGIN, Authorization: `Bearer ${token}` } }), env, { write: true });
  if (c.error) throw new Error(`context: ${c.error.status}`);
  return c;
};
const guest = async () => { const b = (await app("POST", "/api/app/auth/guest", undefined, {})).body; return { token: b.token, account: b.account.id }; };
let TX = 0;
/** A rewarded ad for `difficulty`, watched and verified (AdMob's callback): → the paid ticket. */
async function paidTicket(who, difficulty) {
  const c = await ctxOf(who.token);
  const t = await createTicket(c, "infinite", { difficulty });
  if (t.status !== 200) return t;
  const paid = await payTicket(d, c.cfg, { ticketId: t.body.ticket, account: who.account, transactionId: `tx-${++TX}`, verified: "ssv", now: T });
  return { ...t, paid };
}
const draw = async (who, body) => drawBoard(await ctxOf(who.token), body);
let EV = 0;
const solve = async (who, caseId, extra = {}) => {
  const ev = { eventId: `ev-infinite-${++EV}`, type: "solve", caseId, seconds: 300, hints: 0, at: T, ...extra };
  const r = await app("POST", "/api/app/sync", who.token, { events: [ev], tz: 0 });
  return { ...r.body.results[0], state: r.body.state, ev };
};
const coins = (who) => d.raw.prepare("SELECT coins FROM wallets WHERE account_id = ?").get(who.account).coins;
const questSum = (who, difficulty) => {
  const kinds = d.raw.prepare("SELECT id, kind FROM quest_defs WHERE active = 1").all().filter((q) => questCounts(q.kind, { hints: 0, difficulty, mode: "infinite" })).map((q) => q.id);
  return d.raw.prepare(`SELECT COALESCE(SUM(progress), 0) AS n FROM quest_state WHERE account_id = ? AND replaced_at IS NULL AND quest_id IN (${kinds.map(() => "?").join(", ")})`).get(who.account, ...kinds).n;
};

/* ───────────── boards made for the test, loaded by the real tool ───────────── */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shadoku-infinite-"));
const LABEL = { very_easy: "Very Easy", easy: "Easy", medium: "Medium", hard: "Hard", expert: "Expert" };
function mkCase(id, difficulty, side, extra = {}) {
  const suspects = Array.from({ length: side - 1 }, (_, i) => ({ id: "ABCDEFGHIJKLMNOP"[i], name: `Name ${i}`, clue: "was somewhere.", solution: [i, (i * 2) % side] }));
  return { id, title: `Board ${id}`, theme: "FARM", difficulty: LABEL[difficulty], size: side, rooms: Array.from({ length: side }, () => Array(side).fill(0)), suspects, shadow: [side - 1, side - 1], gates: { G3_unique_full: true }, ...extra };
}
const python = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");
/** Runs tools/app_pool_push.py, then does what its printed commands do: the KV files into the KV, the SQL into the database. */
function push(files, args = []) {
  const dir = fs.mkdtempSync(path.join(tmp, "set-")), out = fs.mkdtempSync(path.join(tmp, "out-"));
  for (const c of files) fs.writeFileSync(path.join(dir, `shadoku_${c.id}.json`), typeof c.raw === "string" ? c.raw : JSON.stringify(c));
  const r = spawnSync(python, [path.join(ROOT, "tools", "app_pool_push.py"), "--dir", dir, "--out", out, "--now", String(T), ...args], { encoding: "utf8" });
  if (r.status === 0) {
    for (const f of fs.readdirSync(out).filter((f) => /^kv-\d{3}\.json$/.test(f)).sort()) for (const p of JSON.parse(fs.readFileSync(path.join(out, f), "utf8"))) kv.set(p.key, p.value);
    d.raw.exec(fs.readFileSync(path.join(out, "pool.sql"), "utf8"));
  }
  return { status: r.status, out: r.stdout + r.stderr };
}
const VE = Array.from({ length: 150 }, (_, i) => mkCase(`ve-${String(i).padStart(3, "0")}`, "very_easy", 5));
const EASY = Array.from({ length: 12 }, (_, i) => mkCase(`ez-${String(i).padStart(2, "0")}`, "easy", 7));
const MED = [mkCase("md-0", "medium", 8), mkCase("md-1", "medium", 8)];

/* ───────────── the pool tool ───────────── */
{
  const refused = push([mkCase("fine", "easy", 7), mkCase("nogate", "easy", 7, { gates: { G3_unique_full: false } }), mkCase("tut", "easy", 7, { difficulty: "Tutorial" }),
    { id: "broken", raw: "{ not json" }, { ...mkCase("ragged", "easy", 7), rooms: [[0, 0, 0, 0], [0, 0, 0]] }]);
  eq("the tool refuses a push with a bad file, says why for each, and writes nothing", [refused.status, ["nogate", "tut", "broken", "ragged"].every((id) => refused.out.includes(`shadoku_${id}.json`)), /uniqueness/.test(refused.out), /not one Infinite deals/.test(refused.out), d.raw.prepare("SELECT COUNT(*) AS n FROM pool").get().n], [1, true, true, true, 0]);
  const first = push([...VE, ...EASY, ...MED]);
  eq("the pool loads: 150 Very Easy, 12 Easy, 2 Medium, every body in KV under its versioned key", [first.status, d.raw.prepare("SELECT difficulty, COUNT(*) AS n FROM pool GROUP BY difficulty ORDER BY difficulty").all().map((r) => [r.difficulty, r.n]),
    d.raw.prepare("SELECT body_key FROM pool").all().every((r) => kv.has(r.body_key) && /^pool:[^:]+:[0-9a-f]{16}$/.test(r.body_key))], [0, [["easy", 12], ["medium", 2], ["very_easy", 150]], true]);
  eq("its body is the whole case, its row the board's facts", [JSON.parse(kv.get(d.raw.prepare("SELECT body_key FROM pool WHERE id = 'ez-00'").get().body_key)).id, d.raw.prepare("SELECT size, rows, cols, people, version, active FROM pool WHERE id = 'ez-00'").get()],
    ["ez-00", { size: 7, rows: 7, cols: 7, people: 6, version: 1, active: 1 }]);
  const again = push([...VE, ...EASY, ...MED]);
  eq("pushing the same boards again changes nothing", [again.status, { ...d.raw.prepare("SELECT MAX(version) AS v, COUNT(*) AS n FROM pool").get() }], [0, { v: 1, n: 164 }]);
}

/* ───────────── 200 draws for one account: no repeat until the tier is empty, then the oldest first, as replays ───────────── */
const heavy = await guest();
{
  const seen = [], replays = [];
  let refusedTickets = 0;
  for (let i = 0; i < 200; i++) {
    T += 25000;
    const t = await paidTicket(heavy, "very_easy");
    if (t.status !== 200 || t.paid.result !== "ok") { refusedTickets++; continue; }
    const r = await draw(heavy, { ticket: t.body.ticket });
    (r.body.replay ? replays : seen).push(r.body.puzzleId);
  }
  eq("200 tickets, 200 draws", [refusedTickets, seen.length + replays.length], [0, 200]);
  eq("the first 150 draws are 150 different boards, none of them a replay", [seen.length, new Set(seen).size], [150, 150]);
  eq("then the tier is empty: the next 50 are replays of the boards served longest ago, in the order they were first served", replays, seen.slice(0, 50));
  eq("every board was served once, the first 50 twice", [d.raw.prepare("SELECT times, COUNT(*) AS n FROM infinite_served WHERE account_id = ? GROUP BY times ORDER BY times").all(heavy.account).map((r) => [r.times, r.n])], [[[1, 100], [2, 50]]]);
  const fresh = await guest();
  T += 25000;
  const ft = await paidTicket(fresh, "very_easy"), fd = await draw(fresh, { ticket: ft.body.ticket });
  eq("another account's no-repeat list is its own: its first draw is fresh", [fd.status, fd.body.replay], [200, false]);
  // a replay pays nothing
  const last = replays[replays.length - 1];
  const rs = await solve(heavy, last);
  eq("a replay's solve pays nothing and says so", [rs.result, rs.reward, rs.replay, coins(heavy)], ["ok", 0, true, 0]);
  // a board added to the tier later is fresh again for this account
  push([...VE, mkCase("ve-new", "very_easy", 5)]);
  T += 25000;
  const nt = await paidTicket(heavy, "very_easy"), nd = await draw(heavy, { ticket: nt.body.ticket });
  eq("a board pushed later is dealt before any replay", [nd.body.puzzleId, nd.body.replay], ["ve-new", false]);
}

/* ───────────── tickets: a ticket deals one board, once ───────────── */
{
  const p = await guest(), q = await guest();
  T += 60000;
  const viaHttp = await app("POST", "/api/app/ads/ticket", p.token, { placement: "infinite", difficulty: "easy" });
  eq("POST /ads/ticket makes an \"infinite\" ticket for a difficulty", [viaHttp.status, viaHttp.body.placement, viaHttp.body.difficulty, viaHttp.body.reward], [200, "infinite", "easy", { infiniteDraw: 1 }]);
  eq("…an ad is never shown for nothing: no difficulty, an unknown one, or one with no board", [
    (await app("POST", "/api/app/ads/ticket", p.token, { placement: "infinite" })).body.error,
    (await app("POST", "/api/app/ads/ticket", p.token, { placement: "infinite", difficulty: "tutorial" })).body.error,
    (await app("POST", "/api/app/ads/ticket", p.token, { placement: "infinite", difficulty: "hard" })).body.error,
  ], ["difficulty", "difficulty", "empty"]);
  const unpaid = await app("POST", "/api/app/infinite/draw", p.token, { ticket: viaHttp.body.ticket });
  eq("a ticket whose ad was not verified yet deals nothing", [unpaid.status, unpaid.body.error], [409, "unpaid"]);
  await payTicket(d, (await ctxOf(p.token)).cfg, { ticketId: viaHttp.body.ticket, account: p.account, transactionId: `tx-${++TX}`, verified: "ssv", now: T });
  eq("someone else's paid ticket deals nothing", [(await app("POST", "/api/app/infinite/draw", q.token, { ticket: viaHttp.body.ticket })).status], [404]);
  eq("…nor a paid ticket asked for another difficulty", [(await app("POST", "/api/app/infinite/draw", p.token, { ticket: viaHttp.body.ticket, difficulty: "medium" })).body.error], ["difficulty"]);
  const good = await app("POST", "/api/app/infinite/draw", p.token, { ticket: viaHttp.body.ticket });
  eq("the paid ticket deals one Easy board, body included", [good.status, good.body.draw, good.body.difficulty, good.body.replay, good.body.reward, good.body.board && good.body.board.id === good.body.puzzleId], [200, viaHttp.body.ticket, "easy", false, REWARDS.easy, true]);
  const replayed = await app("POST", "/api/app/infinite/draw", p.token, { ticket: viaHttp.body.ticket });
  eq("the same ticket again is refused, and deals no second board", [replayed.status, replayed.body.error, d.raw.prepare("SELECT COUNT(*) AS n FROM infinite_draws WHERE account_id = ?").get(p.account).n], [409, "used", 1]);
  const coinTicket = await createTicket(await ctxOf(p.token), "coins");
  await payTicket(d, (await ctxOf(p.token)).cfg, { ticketId: coinTicket.body.ticket, account: p.account, transactionId: `tx-${++TX}`, verified: "ssv", now: T });
  eq("a ticket for another placement deals nothing", [(await app("POST", "/api/app/infinite/draw", p.token, { ticket: coinTicket.body.ticket })).body.error], ["placement"]);
  const current = await app("GET", "/api/app/infinite/current", p.token);
  eq("GET /infinite/current gives the unsolved draw back, body included", [current.status, current.body.draw, current.body.puzzleId], [200, good.body.draw, good.body.puzzleId]);
  // two draws at once: the same ticket twice deals once; two tickets on a two-board tier deal both boards
  const r = await guest();
  const t1 = await paidTicket(r, "medium"), t2 = await paidTicket(r, "medium");
  const [c1, c2] = [await ctxOf(r.token), await ctxOf(r.token)]; // made first: hold() stops every batch, a context's too
  d.hold();
  const same = [drawBoard(c1, { ticket: t1.body.ticket }), drawBoard(c2, { ticket: t1.body.ticket })];
  while (d.waiting() < 2) await new Promise((x) => setImmediate(x));
  d.release(true);
  eq("the same ticket sent twice at once deals one board", (await Promise.all(same)).map((x) => x.status).sort(), [200, 409]);
  const t3 = await paidTicket(r, "medium");
  const [c3, c4] = [await ctxOf(r.token), await ctxOf(r.token)];
  d.hold();
  const both = [drawBoard(c3, { ticket: t2.body.ticket }), drawBoard(c4, { ticket: t3.body.ticket })];
  while (d.waiting() < 2) await new Promise((x) => setImmediate(x));
  d.release(true);
  const got = await Promise.all(both);
  eq("two tickets at once on a two-board tier with one board left: the fresh one, then a replay (never the fresh one twice)", got.map((x) => x.body.replay).sort(), [false, true]);
}

/* ───────────── No ads and the memberships: no ad, no ticket ───────────── */
{
  const plain = await guest(), vip = await guest();
  d.raw.prepare("INSERT INTO entitlements (account_id, key, since, source) VALUES (?, 'remove_ads', ?, 'test')").run(vip.account, T);
  eq("without a ticket a player with ads is refused", [(await app("POST", "/api/app/infinite/draw", plain.token, { difficulty: "easy" })).body.error], ["ad_required"]);
  const v = await app("POST", "/api/app/infinite/draw", vip.token, { difficulty: "easy" });
  eq("a No ads player draws with the difficulty alone", [v.status, v.body.difficulty, v.body.replay], [200, "easy", false]);
  eq("…but not a difficulty that does not exist", [(await app("POST", "/api/app/infinite/draw", vip.token, { difficulty: "tutorial" })).body.error], ["difficulty"]);
}

/* ───────────── the solve reward: the difficulty's rate for the first 3 of a day, then 0, still counted for quests ───────────── */
{
  const p = await guest();
  T = Date.UTC(2026, 10, 29, 8);
  const boards = [];
  for (let i = 0; i < 5; i++) { const t = await paidTicket(p, "easy"); boards.push((await draw(p, { ticket: t.body.ticket })).body); }
  eq("five different Easy boards", new Set(boards.map((b) => b.puzzleId)).size, 5);
  const out = [];
  for (let i = 0; i < 3; i++) { T += 600000; out.push(await solve(p, boards[i].puzzleId)); }
  eq("the first three solves of the day pay the Easy rate", out.map((o) => [o.result, o.reward]), [["ok", REWARDS.easy], ["ok", REWARDS.easy], ["ok", REWARDS.easy]]);
  eq("…and the state says none is left today", out[2].state.infinite, { paidPerDay: 3, paidLeft: 0 });
  const before = questSum(p, "easy");
  T += 600000;
  const fourth = await solve(p, boards[3].puzzleId);
  eq("the fourth solve of the day pays 0, says why, and the wallet holds three rewards", [fourth.result, fourth.reward, fourth.capped, coins(p)], ["ok", 0, true, 3 * REWARDS.easy]);
  ok("…and it still counts for quests", questSum(p, "easy") > before);
  eq("…and as a contract: four solves rows of mode infinite, three that paid", d.raw.prepare("SELECT COUNT(*) AS n, SUM(paid > 0) AS paid FROM solves WHERE account_id = ? AND mode = 'infinite'").get(p.account), { n: 4, paid: 3 });
  eq("the ledger: three \"infinite\" lines, the board id as their ref", d.raw.prepare("SELECT ref FROM ledger WHERE account_id = ? AND reason = 'infinite' ORDER BY seq").all(p.account).map((l) => l.ref), boards.slice(0, 3).map((b) => b.puzzleId));
  const resend = await app("POST", "/api/app/sync", p.token, { events: [fourth.ev, out[0].ev] });
  eq("a resend of the same events changes nothing", [resend.body.results.map((r) => r.result), coins(p)], [["duplicate", "duplicate"], 3 * REWARDS.easy]);
  T = Date.UTC(2026, 10, 30, 8);
  const nextDay = await solve(p, boards[4].puzzleId);
  eq("the next day pays again", [nextDay.reward, coins(p)], [REWARDS.easy, 4 * REWARDS.easy]);
  const quick = await guest(), qt = await paidTicket(quick, "easy"), qb = (await draw(quick, { ticket: qt.body.ticket })).body;
  const fast = await solve(quick, qb.puzzleId, { seconds: 2 });
  eq("a solve faster than the board's minimum pays nothing and is flagged", [fast.reward, fast.flagged], [0, "fast_solve"]);
  const stranger = await guest();
  eq("a board the account was never dealt is an unknown case", (await solve(stranger, boards[0].puzzleId)).reason, "unknown_case");
}

/* ───────────── versions and retiring ───────────── */
{
  const p = await guest();
  T += 60000;
  const t = await paidTicket(p, "medium"), dealt = (await draw(p, { ticket: t.body.ticket })).body;
  const oldKey = d.raw.prepare("SELECT body_key FROM pool WHERE id = ?").get(dealt.puzzleId).body_key;
  const changed = MED.map((c) => (c.id === dealt.puzzleId ? { ...c, title: "Board, version two" } : c));
  push(changed);
  const row = d.raw.prepare("SELECT version, body_key FROM pool WHERE id = ?").get(dealt.puzzleId);
  eq("a changed body under the same id is version 2, under a new key; the old body stays", [row.version, row.body_key !== oldKey, kv.has(oldKey), JSON.parse(kv.get(row.body_key)).title], [2, true, true, "Board, version two"]);
  const cur = await app("GET", "/api/app/infinite/current", p.token);
  eq("a draw made before the push still plays the version it was dealt", [cur.body.version, cur.body.board.title], [1, MED.find((c) => c.id === dealt.puzzleId).title]);
  push(changed, ["--retire", "md-0,md-1"]);
  eq("--retire switches boards off and keeps their rows", d.raw.prepare("SELECT id, active FROM pool WHERE id LIKE 'md-%' ORDER BY id").all().map((r) => [r.id, r.active]), [["md-0", 0], ["md-1", 0]]);
  eq("a difficulty whose boards are all retired shows no ad", (await createTicket(await ctxOf(p.token), "infinite", { difficulty: "medium" })).body.error, "empty");
  const s = await solve(p, dealt.puzzleId);
  eq("a draw of a board retired since still solves and pays", [s.result, s.reward], ["ok", REWARDS.medium]);
  push(changed);
  eq("pushing the folder again does not switch a retired board back on", d.raw.prepare("SELECT SUM(active) AS n FROM pool WHERE id LIKE 'md-%'").get().n, 0);
  const restored = push([], ["--sql-only", "--restore", "md-1"]);
  eq("--restore switches it back on", [restored.status, d.raw.prepare("SELECT active FROM pool WHERE id = 'md-1'").get().active], [0, 1]);
}

/* ───────────── the 1v1's pool and the dailies are untouched; deleting an account takes its Infinite rows ───────────── */
{
  eq("the duel pool is not Infinite's", d.raw.prepare("SELECT COUNT(*) AS n FROM duel_pool").get().n, 0);
  const p = await guest();
  T = Date.UTC(2026, 10, 30, 22); // the daily of 2026-12-01 is out (22:00 the evening before)
  const daily = await solve(p, "daily-2026-11-30");
  eq("a daily solve still pays by the weekday plan", [daily.result, daily.reward], ["ok", REWARDS.very_easy]);
  await eraseAppAccount(env, heavy.account);
  eq("deleting an account takes its Infinite rows", [d.raw.prepare("SELECT COUNT(*) AS n FROM infinite_draws WHERE account_id = ?").get(heavy.account).n, d.raw.prepare("SELECT COUNT(*) AS n FROM infinite_served WHERE account_id = ?").get(heavy.account).n], [0, 0]);
}

fs.rmSync(tmp, { recursive: true, force: true });
if (bad.length) {
  console.error(`test-infinite: ${bad.length} of ${n} checks FAILED`);
  for (const b of bad) console.error(`  - ${b}`);
  process.exit(1);
}
console.log(`test-infinite: all ${n} checks passed`);
