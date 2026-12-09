// The end window's speed standing (functions/_lib/app/standing.js, GET /api/app/standing, migrations/0011_app_standing.sql), tested in plain
// node:   npm run test:standing
// Against a SQLite database with the real migrations/ applied. What is checked: the first player to close a case is told so; the bands hold the
// fastest 1 / 5 / 10 / 25 / 50 % of EVERYONE (the other players and the caller with the time it sends; a band too small to hold one player is
// left out) and their average time; the caller's stored row and flagged rows never count; the caller's band is cut from that same list, so it is
// always one of the bands shown and the caller is never faster than the average of a band it is outside; a bad query is refused; the endpoint
// answers a guest's token.
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { openD1 } from "./lib/d1-sqlite.mjs";
import { APP_ORIGIN } from "../functions/_lib/app/cors.js";
import { onRequest as middleware } from "../functions/api/_middleware.js";
import { BANDS, bandOf, bandSize, standing } from "../functions/_lib/app/standing.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITE = "https://www.shadoku.net";

let n = 0; const bad = [];
const ok = (what, cond) => { n++; if (!cond) bad.push(what); };
const eq = (what, got, want) => ok(`${what}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`, JSON.stringify(got) === JSON.stringify(want));

/* ───────────── pure rules ───────────── */
eq("the bands", BANDS, [1, 5, 10, 25, 50]);
eq("a band holds floor(n x share) players, nobody while the list is too short", [bandSize(3, 1), bandSize(3, 50), bandSize(100, 1), bandSize(101, 1), bandSize(200, 25), bandSize(0, 50)], [0, 1, 1, 1, 50, 0]);
eq("fastest of 200 is the top 1 %", bandOf(1, 200), 1);
eq("3rd of 200 is the top 5 % (1.5 %)", bandOf(3, 200), 5);
eq("fastest of 2 is only the top 50 %", bandOf(1, 2), 50);
eq("last of 2 is below the top 50 %", bandOf(2, 2), 0);
eq("10th of 40 is the top 25 %", bandOf(10, 40), 25);
eq("nonsense is below", [bandOf(0, 10), bandOf(1, 0)], [0, 0]);

/* ───────────── against the database ───────────── */
const kv = new Map();
const KV = { get: async (k, type) => (kv.has(k) ? (type === "json" ? JSON.parse(kv.get(k)) : kv.get(k)) : null), put: async (k, v) => { kv.set(k, String(v)); }, delete: async (k) => { kv.delete(k); } };
const d = openD1(path.join(ROOT, "migrations"));
await (await import(`${pathToFileURL(path.join(ROOT, "functions", "_lib", "db.js")).href}?t=${Math.random()}`)).db({ SHADOKU_DB: d });
const T = Date.UTC(2026, 10, 28, 9);
const env = { SHADOKU_DB: d, SHADOKU_KV: KV, SESSION_SECRET: "test-secret-".repeat(4), NOW: () => T };

const solve = (account, caseId, seconds, flagged = 0) => d.raw.prepare(
  `INSERT INTO solves (account_id, case_id, mode, difficulty, seconds, hints, device_at, at, day, paid, flagged, op) VALUES (?, ?, 'daily', 'easy', ?, 0, 0, ?, '2026-11-28', 0, ?, 'op')`,
).run(account, caseId, seconds, T, flagged);

const ctx = (id) => ({ d, id });
eq("the index is there", Boolean(d.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'solves_case_speed'").get()), true);

let r = await standing(ctx("me"), "CASE-A", 120);
eq("nobody has closed it: the caller is the first", [r.status, r.body], [200, { first: true, total: 1 }]);
solve("me", "CASE-A", 90);
r = await standing(ctx("me"), "CASE-A", 120);
eq("the caller's own row is not another player", r.body, { first: true, total: 1 });
solve("cheat", "CASE-A", 2, 1);
r = await standing(ctx("me"), "CASE-A", 120);
eq("a flagged solve is not another player", r.body, { first: true, total: 1 });

// 100 other players: 10 s, 20 s, ... 1000 s
for (let i = 1; i <= 100; i++) solve(`p${i}`, "CASE-B", i * 10);
solve("cheat", "CASE-B", 1, 1);
solve("other-case", "CASE-C", 5);
r = await standing(ctx("me"), "CASE-B", 5);
eq("faster than all 100: rank 1 of 101, the top 1 %", [r.body.first, r.body.total, r.body.rank, r.body.band], [false, 101, 1, 1]);
eq("each band's size and average (the fastest k of everyone: the caller's 5 s is in each)", r.body.bands, [
  { top: 1, seconds: 5, players: 1 },
  { top: 5, seconds: 21, players: 5 },
  { top: 10, seconds: 46, players: 10 },
  { top: 25, seconds: 120, players: 25 },
  { top: 50, seconds: 245, players: 50 },
]);
r = await standing(ctx("me"), "CASE-B", 95);
eq("95 s: 9 players faster, rank 10 of 101 (9.9 %), the top 10 %", [r.body.rank, r.body.band], [10, 10]);
r = await standing(ctx("me"), "CASE-B", 100);
eq("a tie is not faster: 100 s is rank 10 too", r.body.rank, 10);
r = await standing(ctx("me"), "CASE-B", 600);
eq("600 s: rank 60 of 101, below the top 50 %", [r.body.rank, r.body.band], [60, 0]);
eq("a caller outside every band is in none of the averages", r.body.bands, [
  { top: 1, seconds: 10, players: 1 },
  { top: 5, seconds: 30, players: 5 },
  { top: 10, seconds: 55, players: 10 },
  { top: 25, seconds: 130, players: 25 },
  { top: 50, seconds: 255, players: 50 },
]);
r = await standing(ctx("p1"), "CASE-B", 10);
eq("a player who is in the table is left out of the others", [r.body.total, r.body.rank, r.body.bands[0]], [100, 1, { top: 1, seconds: 10, players: 1 }]);

// few players (the author's screenshot, 2026-12-09: 04:29 was told "top 50 %" under a "top 25 %" row of 07:50): five others, the caller second
for (const [i, s] of [257, 683, 953, 1200, 1500].entries()) solve(`f${i}`, "CASE-D", s);
r = await standing(ctx("me"), "CASE-D", 269);
eq("2nd of 6 is the top 50 %, and the rows say the same", [r.body.total, r.body.rank, r.body.band, r.body.bands], [6, 2, 50, [
  { top: 25, seconds: 257, players: 1 },
  { top: 50, seconds: 403, players: 3 },
]]);
r = await standing(ctx("me"), "CASE-D", 200);
eq("fastest of 6 is the top 25 %: the band is its own time", [r.body.rank, r.body.band, r.body.bands[0]], [1, 25, { top: 25, seconds: 200, players: 1 }]);
solve("g0", "CASE-E", 300);
r = await standing(ctx("me"), "CASE-E", 400);
eq("slower of 2: below, and the one band is the other player", [r.body.band, r.body.bands], [0, [{ top: 50, seconds: 300, players: 1 }]]);

// any number of players, any time: the caller's band is one of the rows, no row it is outside is slower than it, rows never get faster
{
  let seed = 7; const rnd = (k) => { seed = (seed * 1103515245 + 12345) % 2147483648; return 1 + (seed % k); };
  const wrong = [];
  for (let k = 1; k <= 60; k++) {
    solve(`r${k}`, "CASE-R", rnd(900));
    for (let tries = 0; tries < 6; tries++) {
      const mine = rnd(950), b = (await standing(ctx("me"), "CASE-R", mine)).body, tops = b.bands.map((x) => x.top);
      if (b.total !== k + 1 || (b.band && !tops.includes(b.band)) || !b.bands.length) wrong.push(`${k} others, ${mine} s: band ${b.band} of ${tops}`);
      for (const [i, x] of b.bands.entries()) {
        if ((!b.band || x.top < b.band) && x.seconds > mine) wrong.push(`${k} others, ${mine} s: outside the top ${x.top} % yet faster than its ${x.seconds} s`);
        if (i && x.seconds < b.bands[i - 1].seconds) wrong.push(`${k} others, ${mine} s: the top ${x.top} % is faster than the band above`);
      }
    }
  }
  eq("band and rows agree for 1..60 other players", wrong.slice(0, 5), []);
}

eq("a bad case id is refused", (await standing(ctx("me"), "no spaces", 10)).status, 400);
eq("no seconds is refused", (await standing(ctx("me"), "CASE-B", null)).status, 400);

/* ───────────── over the endpoint ───────────── */
async function app(method, where, token, body) {
  const url = new URL(SITE + where);
  const rel = url.pathname.replace(/^\/api\//, "");
  const file = [path.join(ROOT, "functions", "api", `${rel}.js`), path.join(ROOT, "functions", "api", rel, "index.js")].find((f) => fs.existsSync(f));
  const handler = (await import(pathToFileURL(file).href))[`onRequest${method[0]}${method.slice(1).toLowerCase()}`];
  const h = new Headers({ Origin: APP_ORIGIN, "CF-Connecting-IP": "10.9.0.7" });
  if (token) h.set("Authorization", `Bearer ${token}`);
  const request = new Request(url, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
  const res = await middleware({ request, env, next: (req) => handler({ request: req || request, env, params: {} }) });
  return { status: res.status, body: await res.json().catch(() => null) };
}
const g = (await app("POST", "/api/app/auth/guest", undefined, {})).body;
let h = await app("GET", "/api/app/standing?case=CASE-B&seconds=95", g.token);
eq("a guest asks over HTTP", [h.status, h.body.rank, h.body.band, h.body.total], [200, 10, 10, 101]);
h = await app("GET", "/api/app/standing?case=CASE-B&seconds=abc", g.token);
eq("seconds that are not a number: 400", h.status, 400);
h = await app("GET", "/api/app/standing?case=CASE-B&seconds=95");
eq("no token: refused", h.status >= 400 && h.status < 500, true);

console.log(`${n} checks, ${bad.length} failed`);
for (const b of bad) console.log(`  FAIL ${b}`);
process.exit(bad.length ? 1 : 0);
