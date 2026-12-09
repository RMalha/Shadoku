// Friends, hideout ratings and the Inbox (functions/_lib/app/friends.js, inbox.js, /api/app/friends/**, /api/app/inbox/**,
// migration 0017, the puzzle_rated hook of functions/api/community/[id]/rate.js, scripts/inbox-broadcast.mjs), in plain node:
//   npm run test:social
// Like scripts/test-duel.mjs: every call goes through functions/api/_middleware.js into the real handler, as the app calls it,
// against a SQLite database with the real migrations/ applied (scripts/lib/d1-sqlite.mjs) and a KV in memory. What is checked above
// all: only signed-in players take part, a player is named by codename and no answer carries an account id, only friends see a
// card, rate a hideout or get a friendly invitation, an author reward is paid once through the ledger and never from the request,
// and deleting an account takes its friends, ratings and Inbox with it. Shared hideouts (migration 0018, gallery.js): only shared ones are
// listed or opened, guests look but do not rate, nobody rates their own, Top needs 3 ratings, reports hide, and the ratings of a shared
// hideout outlive a friendship.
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
import { parseArgs as parseReports, reportsSql } from "./hideout-reports.mjs";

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
  if (/\/api\/app\/(friends|inbox|gallery|hideout\/share)/.test(where)) seenBodies.push(JSON.stringify(out.body));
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
  for (const f of fs.readdirSync(path.join(ROOT, "migrations")).filter((f) => f.endsWith(".sql") && f < "0017")) fs.copyFileSync(path.join(ROOT, "migrations", f), path.join(dir, f));
  const old = openD1(dir);
  await siteTables(old);
  env = envOf(old);
  const p = await full("old-p"), q = await full("old-q");
  eq("before 0017: friends, search, card and the Inbox answer 503 schema; a friendly invitation still works for any signed-in account",
    [answer(await quiet(() => app("GET", "/api/app/friends", p.token))), answer(await quiet(() => app("GET", "/api/app/friends/search?q=abc", p.token))), answer(await quiet(() => app("GET", "/api/app/inbox", p.token))),
      answer(await app("POST", "/api/app/duel/invites", p.token, { to: q.account.id }))],
    ["503 schema", "503 schema", "503 schema", 200]);
}

/* ───────────── before migration 0018: the gallery and the share switch answer 503 schema; friends work as before ───────────── */
{
  const dir = fs.mkdtempSync(path.join(tmp, "mig18-"));
  for (const f of fs.readdirSync(path.join(ROOT, "migrations")).filter((f) => f.endsWith(".sql") && f < "0018")) fs.copyFileSync(path.join(ROOT, "migrations", f), path.join(dir, f));
  const old = openD1(dir);
  await siteTables(old);
  env = envOf(old);
  const p = await full("old18-p"), q = await full("old18-q");
  await setCodename(env, p.account.id, "Old_Gallery");
  await app("POST", "/api/app/friends/request", q.token, { codename: "Old_Gallery" }).catch(() => null);
  eq("before 0018: the gallery, a shared hideout, rating, reporting and the switch answer 503 schema; friends, the card and unfriending work",
    [answer(await quiet(() => app("GET", "/api/app/gallery?sort=new", p.token))), answer(await quiet(() => app("GET", "/api/app/gallery/view?codename=Old_Gallery", q.token))),
      answer(await quiet(() => app("PUT", "/api/app/gallery/rate", q.token, { codename: "Old_Gallery", stars: 3 }))), answer(await quiet(() => app("POST", "/api/app/gallery/report", q.token, { codename: "Old_Gallery" }))),
      answer(await quiet(() => app("GET", "/api/app/hideout/share", p.token))), answer(await quiet(() => app("PUT", "/api/app/hideout/share", p.token, { shared: true }))),
      answer(await app("GET", "/api/app/friends", p.token)), answer(await app("GET", "/api/app/friends/card?codename=Old_Gallery", p.token)), answer(await app("GET", "/api/app/hideout", p.token))],
    ["503 schema", "503 schema", "503 schema", "503 schema", "503 schema", "503 schema", 200, 200, 200]);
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

/* ───────────── shared hideouts: the Social gallery (migration 0018, functions/_lib/app/gallery.js) ───────────── */
{
  const S = [];
  for (let i = 1; i <= 6; i++) S.push(await full(`gallery-${i}`));
  for (let i = 0; i < 5; i++) await setCodename(env, S[i].account.id, `Gallery_${i + 1}`); // S[5] has no codename
  const [P1, P2, P3, P4, P5, P6] = S;
  const list = async (p, sort, cursor) => (await app("GET", `/api/app/gallery?sort=${sort}${cursor ? `&cursor=${cursor}` : ""}`, p.token)).body;
  const names = async (p, sort) => (await list(p, sort)).items.map((x) => x.codename).filter((c) => /^Gallery_/.test(c));
  const view = (p, who) => app("GET", `/api/app/gallery/view?codename=${who}`, p.token);
  const share = (p, on) => app("PUT", "/api/app/hideout/share", p.token, { shared: on });
  const rate = (p, who, stars) => app("PUT", "/api/app/gallery/rate", p.token, { codename: who, stars });
  const report = (p, who) => app("POST", "/api/app/gallery/report", p.token, { codename: who });

  eq("nothing is shared yet: both lists are empty; a hideout that is not shared cannot be opened (one's own can)",
    [await names(P1, "new"), await names(P1, "top"), answer(await view(P2, "Gallery_1")), (await view(P1, "Gallery_1")).body.shared, (await app("GET", "/api/app/hideout/share", P1.token)).body],
    [[], [], "404 not_shared", false, { shared: false, hidden: false, sharedAt: null, rating: { avg: 0, count: 0 } }]);
  eq("only a signed-in player with a codename shares; the switch is true or false", [
    answer(await app("GET", "/api/app/hideout/share", G.token)), answer(await share(G, true)), answer(await share(P6, true)), answer(await app("PUT", "/api/app/hideout/share", P1.token, { shared: "yes" })),
  ], ["403 signin_required", "403 signin_required", "409 no_codename", "400 format"]);
  const t0 = T;
  for (const p of [P1, P2, P3, P5]) { T += 1000; await share(p, true); }
  const s1 = await share(P1, true); // switching on again keeps its place in New
  eq("four share theirs: the switch reads on, from when it was first switched on", [s1.body, (await app("GET", "/api/app/hideout/share", P2.token)).body.shared], [{ ok: true, shared: true, hidden: false, sharedAt: t0 + 1000 }, true]);
  eq("New: the newest shared first, for a guest too; Top: none has 3 ratings yet", [await names(G, "new"), await names(P1, "top")], [["Gallery_5", "Gallery_3", "Gallery_2", "Gallery_1"], []]);
  const gv = await view(G, "Gallery_1");
  eq("a guest opens a shared hideout: the friend card's hideout and rating, no account id, nothing of the owner's own",
    [gv.status, gv.body.codename, gv.body.you, gv.body.shared, "hidden" in gv.body, Object.keys(gv.body.hideout.rooms[0]).sort(), gv.body.rating],
    [200, "Gallery_1", false, true, false, ["edges", "floor", "layout", "name", "room", "size", "tiles", "x", "y"], { avg: 0, count: 0, mine: null }]);
  eq("a guest looks but does not rate or report; nobody rates their own; only a shared hideout; 1 to 5 stars", [
    answer(await rate(G, "Gallery_1", 5)), answer(await report(G, "Gallery_1")), answer(await rate(P1, "Gallery_1", 5)), answer(await report(P1, "Gallery_1")),
    answer(await rate(P2, "Gallery_4", 5)), answer(await rate(P2, "Nobody_Here", 5)), answer(await rate(P2, "Gallery_1", 0)), answer(await rate(P2, "Gallery_1", 2.5)),
  ], ["403 signin_required", "403 signin_required", "403 own", "403 own", "404 not_shared", "404 no_account", "400 format", "400 format"]);
  // P1: 5 5 5 (3 ratings) | P2: 5 5 5 5 (4) | P3: 4 4 4 (3) | P5: 5 5 (2: under the floor)
  for (const r of [P2, P3, P4]) await rate(r, "Gallery_1", 5);
  for (const r of [P1, P3, P4, P5]) await rate(r, "Gallery_2", 5);
  for (const r of [P1, P2, P4]) await rate(r, "Gallery_3", 4);
  for (const r of [P1, P2]) await rate(r, "Gallery_5", 5);
  const top = await list(P4, "top");
  eq("Top: by average stars, ties by the number of ratings, only hideouts with 3 ratings or more",
    [top.items.map((x) => [x.codename, x.rating.avg, x.rating.count]), top.min, top.next], [[["Gallery_2", 5, 4], ["Gallery_1", 5, 3], ["Gallery_3", 4, 3]], 3, null]);
  const changed = await rate(P4, "Gallery_3", 1);
  eq("a rating is changed, not added: one per rater", [changed.body.rating, (await view(P4, "Gallery_3")).body.rating, (await names(P4, "top")).at(-1)], [{ avg: 3, count: 3, mine: 1 }, { avg: 3, count: 3, mine: 1 }, "Gallery_3"]);
  eq("each rating is a notice in the owner's Inbox, from the rater's codename", (await inboxOf(P1)).items.filter((i) => i.kind === "hideout_rated").map((i) => i.from).sort(), ["Gallery_2", "Gallery_3", "Gallery_4"]);
  // switching it off
  T += 1000;
  await share(P1, false);
  eq("switched off: out of both lists at once, not opened, not rated; its ratings stay",
    [await names(P4, "new"), (await names(P4, "top")).includes("Gallery_1"), answer(await view(P2, "Gallery_1")), answer(await rate(P2, "Gallery_1", 1)), one("SELECT COUNT(*) AS n FROM hideout_ratings WHERE owner = ?", P1.account.id).n],
    [["Gallery_5", "Gallery_3", "Gallery_2"], false, "404 not_shared", "404 not_shared", 3]);
  T += 1000;
  await share(P1, true);
  eq("…and on again: first in New, back in Top with the ratings it had", [(await names(P4, "new"))[0], (await list(P4, "top")).items.find((x) => x.codename === "Gallery_1").rating], ["Gallery_1", { avg: 5, count: 3 }]);
  // friends' ratings when a friendship ends
  for (const [a, b] of [[P1, "Gallery_2"], [P4, "Gallery_2"]]) await app("POST", "/api/app/friends/request", a.token, { codename: b });
  for (const r of (await friendsOf(P2)).incoming) await app("POST", "/api/app/friends/respond", P2.token, { id: r.id, action: "accept" });
  await app("PUT", "/api/app/friends/rate", P2.token, { codename: "Gallery_4", stars: 2 }); // P4 does not share
  await app("POST", "/api/app/friends/remove", P2.token, { codename: "Gallery_1" });
  await app("POST", "/api/app/friends/remove", P2.token, { codename: "Gallery_4" });
  const stars = (owner, rater) => (one("SELECT stars FROM hideout_ratings WHERE owner = ? AND rater = ?", owner.account.id, rater.account.id) || {}).stars || null;
  eq("a friendship that ends keeps the ratings of a shared hideout, and drops those of a hideout that is not shared",
    [stars(P1, P2), stars(P2, P1), stars(P2, P4), stars(P4, P2)], [5, 5, 5, null]);
  // paging
  for (let i = 0; i < 22; i++) {
    const id = `google:gallery-fill-${i}`;
    d1.raw.prepare("INSERT INTO accounts (id, kind, created) VALUES (?, 'full', 0)").run(id);
    d1.raw.prepare("INSERT INTO hideouts (account_id, public, shared_at) VALUES (?, 1, ?)").run(id, t0 - 100000 + i);
    await setCodename(env, id, `Filler_${String(i).padStart(2, "0")}`);
  }
  d1.raw.prepare("INSERT INTO accounts (id, kind, created, banned) VALUES ('google:gallery-banned', 'full', 0, 1)").run();
  d1.raw.prepare("INSERT INTO hideouts (account_id, public, shared_at) VALUES ('google:gallery-banned', 1, ?)").run(T);
  await setCodename(env, "google:gallery-banned", "Banned_One");
  const pg1 = await list(G, "new"), pg2 = await list(G, "new", pg1.next);
  eq("New is paged, 20 at a time, with the cursor of the page before; a banned account's hideout is never listed",
    [pg1.items.length, pg1.next, pg2.items.length, pg2.next, [...pg1.items, ...pg2.items].map((x) => x.codename).filter((c) => c === "Banned_One").length, new Set([...pg1.items, ...pg2.items].map((x) => x.codename)).size, answer(await view(G, "Banned_One"))],
    [20, "20", 6, null, 0, 26, "404 no_account"]);
  eq("a bad sort or cursor is refused", [answer(await app("GET", "/api/app/gallery?sort=best", G.token)), answer(await app("GET", "/api/app/gallery?sort=new&cursor=abc", G.token)), answer(await app("GET", "/api/app/gallery?sort=new&cursor=99999", G.token)), (await app("GET", "/api/app/gallery", G.token)).body.sort],
    ["400 format", "400 format", "400 format", "top"]);
  // reports
  const rp = await report(P2, "Gallery_3");
  eq("P2 reports Gallery_3: hidden from P2 at once (lists and the page), still there for the others", [rp.body, (await names(P2, "new")).includes("Gallery_3"), (await names(P2, "top")).includes("Gallery_3"), answer(await view(P2, "Gallery_3")), (await names(P1, "new")).includes("Gallery_3")],
    [{ ok: true, hidden: true }, false, false, "404 hidden", true]);
  eq("reporting again changes nothing", [answer(await report(P2, "Gallery_3")), one("SELECT COUNT(*) AS n FROM hideout_reports WHERE owner = ?", P3.account.id).n], [200, 1]);
  await report(P4, "Gallery_3");
  eq("two reports: still shown to the others", (await names(P1, "new")).includes("Gallery_3"), true);
  await report(P5, "Gallery_3");
  eq("three players: hidden from everyone, a guest too; its owner still opens it and is told", [(await names(P1, "new")).includes("Gallery_3"), (await names(P1, "top")).includes("Gallery_3"), (await names(G, "new")).includes("Gallery_3"), answer(await view(P1, "Gallery_3")), answer(await rate(P1, "Gallery_3", 5)), (await view(P3, "Gallery_3")).body.hidden, (await app("GET", "/api/app/hideout/share", P3.token)).body.hidden],
    [false, false, false, "404 not_shared", "404 not_shared", true, true]);
  const listed = d1.raw.prepare(reportsSql(parseReports([]))).all();
  eq("the author's list (scripts/hideout-reports.mjs) shows it: 3 reports since the last clear, hidden, its rooms", listed.map((r) => [r.owner === P3.account.id, r.shared, r.since_clear, r.reports, r.hidden, r.rooms]), [[true, 1, 3, 3, 1, "(Room 1)"]]);
  d1.raw.exec(reportsSql(parseReports(["--clear", P3.account.id]), T));
  T += 1000;
  eq("…cleared: shown again to everyone who did not report it; the list is empty", [(await names(P1, "new")).includes("Gallery_3"), (await names(P2, "new")).includes("Gallery_3"), d1.raw.prepare(reportsSql(parseReports([]))).all().length], [true, false, 0]);
  d1.raw.exec(reportsSql(parseReports(["--unshare", P5.account.id]), T));
  eq("…or switched off by the author; the script refuses a bad option", [(await names(P1, "new")).includes("Gallery_5"), (() => { try { parseReports(["--clear"]); return "ok"; } catch { return "refused"; } })(), (() => { try { parseReports(["--drop", "x"]); return "ok"; } catch { return "refused"; } })()],
    [false, "refused", "refused"]);
  // deleting accounts
  await report(P5, "Gallery_2");
  await app("DELETE", "/api/account", P3.token);
  await app("DELETE", "/api/account", P4.token);
  eq("deleting an account takes its share, the reports it made and those about it, and the stars it gave and got",
    [one("SELECT COUNT(*) AS n FROM hideout_reports WHERE owner = ?1 OR account_id = ?1", P3.account.id).n, one("SELECT COUNT(*) AS n FROM hideout_reports WHERE owner = ?1 OR account_id = ?1", P4.account.id).n,
      one("SELECT COUNT(*) AS n FROM hideouts WHERE account_id IN (?, ?)", P3.account.id, P4.account.id).n, one("SELECT COUNT(*) AS n FROM hideout_ratings WHERE owner IN (?1, ?2) OR rater IN (?1, ?2)", P3.account.id, P4.account.id).n, rows("SELECT account_id, owner FROM hideout_reports").map((r) => [r.account_id === P5.account.id, r.owner === P2.account.id])],
    [0, 0, 0, 0, [[true, true]]]);
}

/* ───────────── no account id in any answer; rate limits; deleting an account ───────────── */
{
  const ids = [A, B, C, D].map((p) => p.account.id);
  eq("no friends, Inbox or gallery answer carried an account id", [seenBodies.filter((b) => ids.some((id) => b.includes(id)) || /google:|guest:/.test(b)).length, seenBodies.some((b) => b.includes("Gallery_"))], [0, true]);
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
