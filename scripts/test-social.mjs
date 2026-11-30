// Friends, hideout ratings and the Inbox (functions/_lib/app/friends.js, inbox.js, /api/app/friends/**, /api/app/inbox/**,
// migration 0017, the puzzle_rated hook of functions/api/community/[id]/rate.js, scripts/inbox-broadcast.mjs), in plain node:
//   npm run test:social
// Like scripts/test-duel.mjs: every call goes through functions/api/_middleware.js into the real handler, as the app calls it,
// against a SQLite database with the real migrations/ applied (scripts/lib/d1-sqlite.mjs) and a KV in memory. What is checked above
// all: only signed-in players take part, a player is named by codename and no answer carries an account id, only friends see a
// card, rate a hideout or get a friendly invitation, an author reward is paid once through the ledger and never from the request,
// and deleting an account takes its friends, ratings and Inbox with it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openD1 } from "./lib/d1-sqlite.mjs";
import { APP_ORIGIN } from "../functions/_lib/app/cors.js";
import { setCodename } from "../functions/_lib/auth.js";
import { onRequest as middleware } from "../functions/api/_middleware.js";
import { MAX_PENDING, pairKey } from "../functions/_lib/app/friends.js";
import { parseArgs, broadcastSql } from "./inbox-broadcast.mjs";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITE = "https://www.shadoku.net";
let n = 0; const bad = [];
const ok = (what, cond) => { n++; if (!cond) bad.push(what); };
const eq = (what, got, want) => ok(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`, JSON.stringify(got) === JSON.stringify(want));

/* ───────────── harness ───────────── */
let T = Date.UTC(2026, 10, 29, 12);
const kv = new Map();
const KV = {
  get: async (k, type) => (kv.has(k) ? (type === "json" ? JSON.parse(kv.get(k)) : kv.get(k)) : null),
  put: async (k, v) => { kv.set(k, String(v)); }, delete: async (k) => { kv.delete(k); },
  list: async ({ prefix = "", limit = 1000 } = {}) => ({ keys: [...kv.keys()].filter((k) => k.startsWith(prefix)).sort().slice(0, limit).map((name) => ({ name })), list_complete: true }),
};
const VERIFIER = { verify: async (provider, body) => (typeof body.sub === "string" ? { ok: true, provider, sub: body.sub, name: `Player ${body.sub}`, avatar: "" } : { ok: false, error: "invalid" }) };
const siteTables = async (d) => { await (await import(`${pathToFileURL(path.join(ROOT, "functions", "_lib", "db.js")).href}?t=${Math.random()}`)).db({ SHADOKU_DB: d }); };
const envOf = (d) => ({ SHADOKU_DB: d, SHADOKU_KV: KV, SESSION_SECRET: "test-secret-".repeat(4), NOW: () => T, IDENTITY_VERIFIER: VERIFIER });
let IP = 0, env;
const seenBodies = [];
async function app(method, where, token, body, { params = {}, file: forced = null } = {}) {
  const url = new URL(SITE + where);
  const rel = url.pathname === "/api/account" ? "account" : url.pathname.replace(/^\/api\//, "");
  const file = forced || [path.join(ROOT, "functions", "api", `${rel}.js`), path.join(ROOT, "functions", "api", rel, "index.js")].find((f) => fs.existsSync(f));
  const handler = (await import(pathToFileURL(file).href))[`onRequest${method[0]}${method.slice(1).toLowerCase()}`];
  const h = new Headers({ Origin: APP_ORIGIN, "CF-Connecting-IP": `10.9.0.${++IP % 250}` });
  if (token) h.set("Authorization", `Bearer ${token}`);
  const request = new Request(url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const res = await middleware({ request, env, next: (req) => handler({ request: req || request, env, params }) });
  const out = { status: res.status, body: await res.json().catch(() => null) };
  if (/\/api\/app\/(friends|inbox)/.test(where)) seenBodies.push(JSON.stringify(out.body));
  return out;
}
const quiet = async (fn) => { const { warn, error, log } = console; console.warn = console.error = console.log = () => {}; try { return await fn(); } finally { Object.assign(console, { warn, error, log }); } };
const answer = (r) => (r.status === 200 ? 200 : `${r.status} ${r.body && r.body.error}`);
const guest = async () => (await app("POST", "/api/app/auth/guest", undefined, {})).body;
const full = async (sub) => (await app("POST", "/api/app/auth/google", undefined, { sub })).body;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "shadoku-social-"));

/* ───────────── before migration 0017: every new call answers 503 schema; an invitation is open to anyone, as before ───────────── */
{
  const dir = fs.mkdtempSync(path.join(tmp, "mig17-"));
  for (const f of fs.readdirSync(path.join(ROOT, "migrations")).filter((f) => f.endsWith(".sql") && !f.startsWith("0017"))) fs.copyFileSync(path.join(ROOT, "migrations", f), path.join(dir, f));
  const old = openD1(dir);
  await siteTables(old);
  env = envOf(old);
  const p = await full("old-p"), q = await full("old-q");
  eq("before 0017: friends, search, card and the Inbox answer 503 schema; a friendly invitation still works for any signed-in account",
    [answer(await quiet(() => app("GET", "/api/app/friends", p.token))), answer(await quiet(() => app("GET", "/api/app/friends/search?q=abc", p.token))), answer(await quiet(() => app("GET", "/api/app/inbox", p.token))),
      answer(await app("POST", "/api/app/duel/invites", p.token, { to: q.account.id }))],
    ["503 schema", "503 schema", "503 schema", 200]);
}

/* ───────────── the database of the rest of the file ───────────── */
const d1 = openD1(path.join(ROOT, "migrations"));
await siteTables(d1);
env = envOf(d1);
const rows = (sql, ...b) => d1.raw.prepare(sql).all(...b);
const one = (sql, ...b) => rows(sql, ...b)[0];
const A = await full("social-a"), B = await full("social-b"), C = await full("social-c"), D = await full("social-d"), G = await guest();
for (const [p, name] of [[A, "Lantern_A"], [B, "Lantern_B"], [C, "Lamplight_C"]]) await setCodename(env, p.account.id, name);
const friendsOf = async (p) => (await app("GET", "/api/app/friends", p.token)).body;
const inboxOf = async (p) => (await app("GET", "/api/app/inbox", p.token)).body;
const kinds = (box) => box.items.map((i) => i.kind);

/* ───────────── search ───────────── */
{
  eq("a guest cannot search, list, ask, answer, see a card or rate", [
    answer(await app("GET", "/api/app/friends/search?q=Lantern_A", G.token)), answer(await app("GET", "/api/app/friends", G.token)),
    answer(await app("POST", "/api/app/friends/request", G.token, { codename: "Lantern_A" })), answer(await app("POST", "/api/app/friends/respond", G.token, { id: crypto.randomUUID(), action: "accept" })),
    answer(await app("GET", "/api/app/friends/card?codename=Lantern_A", G.token)), answer(await app("PUT", "/api/app/friends/rate", G.token, { codename: "Lantern_A", stars: 3 })),
  ], Array(6).fill("403 signin_required"));
  const s1 = (await app("GET", "/api/app/friends/search?q=lant", A.token)).body;
  eq("a search by the start of a codename (any case): codename, avatar and relation, nothing else", s1, { results: [{ codename: "Lantern_A", avatar: "", relation: "you" }, { codename: "Lantern_B", avatar: "", relation: "none" }] });
  eq("…the exact codename; under 3 letters only an exact match; a bad query is refused",
    [(await app("GET", "/api/app/friends/search?q=Lamplight_C", A.token)).body.results.map((r) => r.codename), (await app("GET", "/api/app/friends/search?q=La", A.token)).body.results, answer(await app("GET", "/api/app/friends/search?q=a%20b", A.token)), answer(await app("GET", "/api/app/friends/search", A.token))],
    [["Lamplight_C"], [], "400 format", "400 format"]);
  d1.raw.prepare("UPDATE accounts SET banned = 1 WHERE id = ?").run(C.account.id);
  eq("a banned player is never found", (await app("GET", "/api/app/friends/search?q=Lamplight_C", A.token)).body.results, []);
  d1.raw.prepare("UPDATE accounts SET banned = 0 WHERE id = ?").run(C.account.id);
}

/* ───────────── requests ───────────── */
let reqAB;
{
  eq("a request needs a known codename, not one's own, and a codename of one's own", [
    answer(await app("POST", "/api/app/friends/request", A.token, { codename: "Nobody_Here" })), answer(await app("POST", "/api/app/friends/request", A.token, { codename: "Lantern_A" })),
    answer(await app("POST", "/api/app/friends/request", A.token, { codename: "x" })), answer(await app("POST", "/api/app/friends/request", D.token, { codename: "Lantern_A" })),
  ], ["404 no_account", "400 self", "400 format", "409 no_codename"]);
  const r = await app("POST", "/api/app/friends/request", A.token, { codename: "Lantern_B" });
  reqAB = r.body.request.id;
  eq("A asks B: pending, the request named by codename", [r.status, r.body.state, r.body.request.codename, typeof reqAB], [200, "pending", "Lantern_B", "string"]);
  eq("…asked again it is the same request", [(await app("POST", "/api/app/friends/request", A.token, { codename: "lantern_b" })).body.duplicate, rows("SELECT * FROM friendships").length], [true, 1]);
  const fa = await friendsOf(A), fb = await friendsOf(B);
  eq("A sees it going out, B coming in", [fa.outgoing.map((x) => x.codename), fa.incoming, fb.incoming.map((x) => [x.codename, x.id === reqAB]), fb.friends], [["Lantern_B"], [], [["Lantern_A", true]], []]);
  const box = await inboxOf(B);
  eq("…and B's Inbox shows the request, unread", [kinds(box), box.items[0].from, box.items[0].request === reqAB, box.unread], [["friend_request"], "Lantern_A", true, 1]);
  eq("only B may accept or decline it, only A cancel it", [
    answer(await app("POST", "/api/app/friends/respond", A.token, { id: reqAB, action: "accept" })), answer(await app("POST", "/api/app/friends/respond", B.token, { id: reqAB, action: "cancel" })),
    answer(await app("POST", "/api/app/friends/respond", C.token, { id: reqAB, action: "decline" })), answer(await app("POST", "/api/app/friends/respond", B.token, { id: "nope", action: "accept" })),
  ], ["404 no_request", "404 no_request", "404 no_request", "400 format"]);
  const acc = await app("POST", "/api/app/friends/respond", B.token, { id: reqAB, action: "accept" });
  eq("B accepts: friends both ways; the request is gone from the Inbox", [acc.body.state, (await friendsOf(A)).friends.map((x) => x.codename), (await friendsOf(B)).friends.map((x) => x.codename), kinds(await inboxOf(B))], ["accepted", ["Lantern_B"], ["Lantern_A"], []]);
  eq("…A, who asked, earns the \"invite a friend\" achievement (its cosmetic), B does not", [rows("SELECT account_id FROM achievements WHERE achievement = 'invite_friend'").map((x) => x.account_id === A.account.id), !!one("SELECT 1 AS x FROM inventory WHERE account_id = ? AND item_id = 'acc-friendship'", A.account.id)], [[true], true]);
  eq("…and asking again is refused", answer(await app("POST", "/api/app/friends/request", B.token, { codename: "Lantern_A" })), "409 already_friends");
  // a request both ways is a yes
  await app("POST", "/api/app/friends/request", C.token, { codename: "Lantern_A" });
  const back = await app("POST", "/api/app/friends/request", A.token, { codename: "Lamplight_C" });
  eq("C asks A, then A asks C: that is A accepting C's", [back.body.state, (await friendsOf(A)).friends.map((x) => x.codename)], ["accepted", ["Lamplight_C", "Lantern_B"]]);
  // decline and cancel leave nothing
  await app("POST", "/api/app/friends/request", C.token, { codename: "Lantern_B" });
  const cb = (await friendsOf(B)).incoming[0].id;
  eq("B declines C: no row is left, either may ask again", [(await app("POST", "/api/app/friends/respond", B.token, { id: cb, action: "decline" })).body.state, one("SELECT COUNT(*) AS n FROM friendships WHERE pair = ?", pairKey(B.account.id, C.account.id)).n], ["gone", 0]);
  // the limit on open requests
  for (let i = 0; i < MAX_PENDING; i++) d1.raw.prepare("INSERT INTO friendships (id, requester, addressee, pair, state, created) VALUES (?, ?, ?, ?, 'pending', ?)").run(crypto.randomUUID(), C.account.id, `google:filler${i}`, pairKey(C.account.id, `google:filler${i}`), T);
  eq("at most 50 open requests sent", [answer(await app("POST", "/api/app/friends/request", C.token, { codename: "Lantern_B" }))], ["409 limit"]);
  d1.raw.prepare("DELETE FROM friendships WHERE addressee LIKE 'google:filler%'").run();
}

/* ───────────── a friend's card, hideout stars ───────────── */
{
  d1.raw.prepare("INSERT INTO case_index (case_id, mode, difficulty, size, people) VALUES ('s1', 'story', 'Easy', 7, 6)").run();
  d1.raw.prepare("INSERT INTO solves (account_id, case_id, mode, difficulty, seconds, hints, at, day, op) VALUES (?, 's1', 'story', 'easy', 300, 0, ?, '2026-11-29', 'x')").run(B.account.id, T);
  const card = (await app("GET", "/api/app/friends/card?codename=Lantern_B", A.token)).body;
  eq("A sees B's card: codename, avatar, the Story place, no Community or 1v1 place yet, the hideout read only, no stars yet",
    [card.codename, card.avatar, card.you, card.rankings.story && [card.rankings.story.rank, card.rankings.story.solved, card.rankings.story.of], card.rankings.community, card.rankings.duel, card.hideout.rooms.map((r) => [r.room, r.size, r.x, r.y]), Object.keys(card.hideout.rooms[0]).sort(), card.rating],
    ["Lantern_B", "", false, [1, 1, 1], null, null, [[1, 4, 0, 0]], ["edges", "floor", "layout", "name", "room", "size", "tiles", "x", "y"], { avg: 0, count: 0, mine: null }]);
  eq("only a friend's card (or one's own)", [answer(await app("GET", "/api/app/friends/card?codename=Lantern_B", C.token)), (await app("GET", "/api/app/friends/card?codename=Lamplight_C", C.token)).body.you, answer(await app("GET", "/api/app/friends/card?codename=Nobody_Here", A.token))],
    ["403 not_friend", true, "404 no_account"]);
  const r1 = await app("PUT", "/api/app/friends/rate", A.token, { codename: "Lantern_B", stars: 4 }), r2 = await app("PUT", "/api/app/friends/rate", A.token, { codename: "Lantern_B", stars: 5 });
  await app("PUT", "/api/app/friends/rate", C.token, { codename: "Lantern_A", stars: 2 });
  eq("A rates B's hideout, then changes it: one rating per rater", [r1.body.rating, r2.body.rating, (await app("GET", "/api/app/friends/card?codename=Lantern_A", C.token)).body.rating], [{ avg: 4, count: 1, mine: 4 }, { avg: 5, count: 1, mine: 5 }, { avg: 2, count: 1, mine: 2 }]);
  eq("never one's own, only a friend's, 1 to 5 stars", [answer(await app("PUT", "/api/app/friends/rate", A.token, { codename: "Lantern_A", stars: 5 })), answer(await app("PUT", "/api/app/friends/rate", C.token, { codename: "Lantern_B", stars: 5 })), answer(await app("PUT", "/api/app/friends/rate", A.token, { codename: "Lantern_B", stars: 6 }))],
    ["403 own", "403 not_friend", "400 format"]);
  const box = await inboxOf(B);
  eq("B's Inbox: one notice for A's stars (the newest), unread", [kinds(box), box.items[0].from, box.items[0].stars, box.items[0].read], [["hideout_rated"], "Lantern_A", 5, false]);
}

/* ───────────── the Inbox: invitations, the author, community stars, read and delete ───────────── */
{
  const inv = await app("POST", "/api/app/duel/invites", A.token, { codename: "Lantern_B" });
  eq("a friend's friendly-match invitation is in the Inbox", [inv.status, kinds(await inboxOf(B)).sort(), (await inboxOf(B)).items.find((i) => i.kind === "duel_invite").invite === inv.body.invite.id], [200, ["duel_invite", "hideout_rated"], true]);
  // author messages, as the script prints them
  const msg = parseArgs(["--id", "welcome", "--title", "Welcome back", "--title.pt", "Bem-vindo", "--body", "Ten new contracts.", "--coins", "50", "--hints", "2", "--pack", "pack_bronze"], T - 1000);
  const late = parseArgs(["--id", "old-friends", "--title", "Thanks", "--body", "For the early agents.", "--before", "2026-01-01"], T - 1000);
  const news = parseArgs(["--id", "news", "--title", "News", "--body", "Just news."], T - 500);
  d1.raw.exec(broadcastSql(msg) + broadcastSql(late) + broadcastSql(news));
  eq("the script refuses what the table would refuse", [(() => { try { parseArgs(["--title", "x", "--body", "y", "--coins", "-1"]); return "ok"; } catch (e) { return e.message.slice(0, 7); } })(), (() => { try { parseArgs(["--body", "y"]); return "ok"; } catch { return "refused"; } })(), broadcastSql({ withdraw: "news" }).trim()],
    ["--coins", "refused", "UPDATE inbox_broadcasts SET active = 0 WHERE id = 'news';"]);
  const box = await inboxOf(B), w = box.items.find((i) => i.id === "a:welcome");
  eq("every account sees the author's messages (not one only for accounts made before it existed): text per language, the reward",
    [box.items.filter((i) => i.kind === "author").map((i) => i.id), w.title, w.reward, w.claimed], [["a:news", "a:welcome"], { en: "Welcome back", pt: "Bem-vindo" }, { coins: 50, hints: 2, pack: "pack_bronze" }, false]);
  const gbox = await inboxOf(G);
  eq("a guest sees the author's messages only, and cannot claim", [kinds(gbox), answer(await app("POST", "/api/app/inbox/claim", G.token, { id: "a:welcome" }))], [["author", "author"], "403 signin_required"]);
  const before = one("SELECT coins, hints FROM wallets WHERE account_id = ?", B.account.id);
  const c1 = await app("POST", "/api/app/inbox/claim", B.token, { id: "a:welcome", coins: 99999, reward: { coins: 99999 } });
  const after = one("SELECT coins, hints FROM wallets WHERE account_id = ?", B.account.id);
  eq("B claims: the message's coins, hints and pack, through the ledger; what the request says counts for nothing",
    [c1.status, c1.body.reward, after.coins - before.coins, after.hints - before.hints, one("SELECT qty FROM inventory WHERE account_id = ? AND item_id = 'pack_bronze'", B.account.id).qty, c1.body.state.coins, rows("SELECT currency, delta FROM ledger WHERE account_id = ? AND reason = 'inbox'", B.account.id).map((l) => `${l.currency}${l.delta}`).sort()],
    [200, { coins: 50, hints: 2, pack: "pack_bronze" }, 50, 2, 1, after.coins, ["coin50", "hint2"]]);
  eq("…once: again, at once, or a message without a reward", [answer(await app("POST", "/api/app/inbox/claim", B.token, { id: "a:welcome" })), answer(await app("POST", "/api/app/inbox/claim", B.token, { id: "a:news" })), answer(await app("POST", "/api/app/inbox/claim", B.token, { id: "a:old-friends" })), answer(await app("POST", "/api/app/inbox/claim", B.token, { id: "welcome" }))],
    ["409 claimed", "409 no_reward", "404 no_item", "400 format"]);
  const twice = await Promise.all([app("POST", "/api/app/inbox/claim", A.token, { id: "a:welcome" }), app("POST", "/api/app/inbox/claim", A.token, { id: "a:welcome" })]);
  eq("two claims at the same moment pay once", [twice.map((r) => r.status).sort(), rows("SELECT COUNT(*) AS n FROM ledger WHERE account_id = ? AND reason = 'inbox' AND currency = 'coin'", A.account.id)[0].n], [[200, 409], 1]);
  // community stars: an author with an app account, the same id or a linked sign-in
  for (const [pid, author] of [["cpuzzle0001", B.account.id], ["cpuzzle0002", "github:777"]]) {
    d1.raw.prepare("INSERT INTO puzzles (id, author_id, author, title, theme, size, difficulty, diff_rank, suspects, data, created) VALUES (?, ?, 'Lantern_B', ?, 'FARM', 6, 'Easy', 1, 5, '{}', 0)").run(pid, author, `Puzzle ${pid}`);
  }
  d1.raw.prepare("INSERT INTO identities (provider, sub, account_id, linked_at) VALUES ('github', '777', ?, 0)").run(B.account.id);
  const rate = (p, pid, stars) => app("PUT", `/api/community/${pid}/rate`, p.token, { stars }, { params: { id: pid }, file: path.join(ROOT, "functions", "api", "community", "[id]", "rate.js") });
  const rr = [await rate(C, "cpuzzle0001", 3), await rate(C, "cpuzzle0002", 4), await rate(C, "cpuzzle0001", 5)];
  const notes = (await inboxOf(B)).items.filter((i) => i.kind === "puzzle_rated").map((i) => [i.from, i.stars, i.puzzle.id, i.puzzle.title]).sort();
  eq("someone rates B's community puzzles (one under a linked GitHub sign-in): a notice each, a new rating updates its notice",
    [rr.map((r) => r.status), notes], [[200, 200, 200], [["Lamplight_C", 4, "cpuzzle0002", "Puzzle cpuzzle0002"], ["Lamplight_C", 5, "cpuzzle0001", "Puzzle cpuzzle0001"]]]);
  // read and delete
  const all = await inboxOf(B), first = all.items.find((i) => i.kind === "hideout_rated"), req = all.items.find((i) => i.kind === "duel_invite");
  const r1 = await app("POST", "/api/app/inbox/read", B.token, { ids: [first.id, req.id, "a:news", "n:not-mine"] });
  const after1 = await inboxOf(B);
  eq("marking read: the ids named (one not in the list is ignored)", [r1.body.unread, after1.unread, after1.items.filter((i) => i.read).map((i) => i.id).sort()], [all.unread - 3, all.unread - 3, [first.id, req.id, "a:news", "a:welcome"].sort()]);
  eq("…or all; a bad list is refused", [(await app("POST", "/api/app/inbox/read", B.token, { all: true })).body.unread, (await inboxOf(B)).unread, answer(await app("POST", "/api/app/inbox/read", B.token, { ids: [] })), answer(await app("POST", "/api/app/inbox/read", B.token, { ids: ["x:1"] }))],
    [0, 0, "400 format", "400 format"]);
  const del = [await app("POST", "/api/app/inbox/delete", B.token, { id: first.id }), await app("POST", "/api/app/inbox/delete", B.token, { id: req.id }), await app("POST", "/api/app/inbox/delete", B.token, { id: "a:news" }), await app("POST", "/api/app/inbox/delete", B.token, { id: first.id })];
  eq("deleting: gone from the list; an invitation stays open in its own list; A's notice cannot be deleted by B twice",
    [del.map(answer), (await inboxOf(B)).items.map((i) => i.id).includes(req.id), (await app("GET", "/api/app/duel/invites", B.token)).body.incoming.length, (await inboxOf(B)).items.some((i) => i.id === "a:news")],
    [[200, 200, 200, "404 no_item"], false, 1, false]);
  const rated = (await inboxOf(A)).items.find((i) => i.kind === "hideout_rated");
  eq("…another account's item is not B's", answer(await app("POST", "/api/app/inbox/delete", B.token, { id: rated.id })), "404 no_item");
}

/* ───────────── removing a friend ───────────── */
{
  const rm = await app("POST", "/api/app/friends/remove", A.token, { codename: "Lantern_B" });
  eq("A removes B: no longer friends, the stars they gave each other gone, the open invitation cancelled, no card, no new invitation",
    [rm.status, (await friendsOf(B)).friends, one("SELECT COUNT(*) AS n FROM hideout_ratings WHERE owner = ? OR rater = ?", B.account.id, B.account.id).n, (await app("GET", "/api/app/duel/invites", B.token)).body.incoming.length,
      answer(await app("GET", "/api/app/friends/card?codename=Lantern_B", A.token)), answer(await app("POST", "/api/app/duel/invites", A.token, { codename: "Lantern_B" })), answer(await app("POST", "/api/app/friends/remove", A.token, { codename: "Lantern_B" }))],
    [200, [], 0, 0, "403 not_friend", "403 not_friend", "404 not_friend"]);
}

/* ───────────── no account id in any answer; rate limits; deleting an account ───────────── */
{
  const ids = [A, B, C, D].map((p) => p.account.id);
  eq("no friends or Inbox answer carried an account id", seenBodies.filter((b) => ids.some((id) => b.includes(id))).length, 0);
  let last;
  for (let i = 0; i < 31; i++) last = await quiet(() => app("GET", "/api/app/friends/search?q=Lantern", D.token));
  eq("a search is rate-limited (30 in 10 minutes)", last.status, 429);
  await app("POST", "/api/app/friends/request", B.token, { codename: "Lamplight_C" });
  await app("PUT", "/api/app/friends/rate", C.token, { codename: "Lantern_A", stars: 3 });
  const del = await app("DELETE", "/api/account", C.token);
  const left = [
    one("SELECT COUNT(*) AS n FROM friendships WHERE requester = ?1 OR addressee = ?1", C.account.id).n, one("SELECT COUNT(*) AS n FROM hideout_ratings WHERE owner = ?1 OR rater = ?1", C.account.id).n,
    one("SELECT COUNT(*) AS n FROM inbox WHERE account_id = ?1 OR source = ?1", C.account.id).n, one("SELECT COUNT(*) AS n FROM inbox_marks WHERE account_id = ?", C.account.id).n,
  ];
  eq("deleting C's account takes its friends, requests, stars given and got, its Inbox and the notices it caused", [del.status, left, (await friendsOf(A)).friends, kinds(await inboxOf(B)).includes("puzzle_rated")], [200, [0, 0, 0, 0], [], false]);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`${n} checks, ${bad.length} failed`);
bad.forEach((b) => console.log("  FAIL " + b));
process.exit(bad.length ? 1 : 0);
