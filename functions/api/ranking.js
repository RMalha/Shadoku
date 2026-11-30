// GET /api/ranking            →  { players: [{ rank, codename, avatar, solved, hints, speed, seconds, score, me }], me, total }   (signed-in players only)
// PUT /api/ranking { entries } →  { ok, stats }   the player's fulfilled contracts ([{ c, d, t, l, k, p, n }], src/ranking.js); the score is computed here,
//                                                  without the contracts a reset excluded (afterReset below). Only real contracts count (SEC-02,
//                                                  2026-11-29: realEntries below): a story case of the server's case index or a released daily,
//                                                  each once, its difficulty the server's; an entry without an id or with an unknown one is dropped.
// The browser sends its entries after every progress sync (src/community.js). Players without a codename yet show as "Agent".
import { readSession, getRecord, json, sameOrigin } from "../_lib/auth.js";
import { db, noStorage, readBody, shownAvatar } from "../_lib/db.js";
import { rankStats, entryId, MAX_ENTRIES } from "../../src/ranking.js";
import { limit } from "../_lib/ratelimit.js";
import { DAILY_PLAN, DAILY_RELEASE_LEAD_MS, dayKey, dayStart } from "../_lib/app/economy.js";

const TOP = 100;
const row = (r, me) => ({ rank: r.rank, codename: r.codename, avatar: r.avatar, solved: r.solved, hints: r.hints, speed: r.speed, seconds: r.seconds, score: r.score, me: r.id === me });

export async function onRequestGet({ request, env }) {
  const s = await readSession(request, env);
  if (!s) return json({ error: "auth" }, 401);
  const d = await db(env);
  if (!d) return noStorage();
  const order = "ORDER BY score DESC, solved DESC, seconds ASC, updated ASC";
  const top = (await d.prepare(`SELECT *, ROW_NUMBER() OVER (${order}) AS rank FROM players ${order} LIMIT ${TOP}`).all()).results;
  const total = (await d.prepare("SELECT COUNT(*) AS n FROM players").first()).n;
  let mine = top.find((r) => r.id === s.id) || null;
  if (!mine) {
    const r = await d.prepare("SELECT * FROM players WHERE id = ?1").bind(s.id).first();
    if (r) {
      const ahead = await d.prepare("SELECT COUNT(*) AS n FROM players WHERE score > ?1 OR (score = ?1 AND (solved > ?2 OR (solved = ?2 AND (seconds < ?3 OR (seconds = ?3 AND updated < ?4)))))")
        .bind(r.score, r.solved, r.seconds, r.updated).first();
      mine = { ...r, rank: ahead.n + 1 };
    }
  }
  return json({ players: top.map((r) => row(r, s.id)), me: mine ? row(mine, s.id) : null, total });
}

export async function onRequestPut({ request, env }) {
  if (!sameOrigin(request, env)) return json({ error: "origin" }, 403);
  const s = await readSession(request, env);
  if (!s) return json({ error: "auth" }, 401);
  const blocked = await limit(env, request, "ranking", { max: 60, windowSec: 600, id: s.id });
  if (blocked) return blocked;
  const d = await db(env);
  if (!d) return noStorage();
  const body = await readBody(request, 200 * 1024);
  if (!body || !Array.isArray(body.entries)) return json({ error: "format" }, 400);
  const now = typeof env.NOW === "function" ? env.NOW() : Date.now();
  const real = await realEntries(d, body.entries, now);
  const { entries, reset, excluded } = afterReset(real, await d.prepare("SELECT reset, excluded FROM players WHERE id = ?1").bind(s.id).first());
  const st = rankStats(entries);
  const rec = await getRecord(env, s.id), codename = rec.username || "Agent";
  await d.prepare(`INSERT INTO players (id, codename, avatar, solved, hints, seconds, speed, score, updated, reset, excluded) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
    ON CONFLICT (id) DO UPDATE SET codename = ?2, avatar = ?3, solved = ?4, hints = ?5, seconds = ?6, speed = ?7, score = ?8, reset = ?10, excluded = ?11,
    updated = CASE WHEN players.score = ?8 AND players.solved = ?4 AND players.seconds = ?6 THEN players.updated ELSE ?9 END`)
    .bind(s.id, codename, shownAvatar(rec.avatar, s), st.solved, st.hints, st.seconds, st.speed, st.score, now, reset, JSON.stringify(excluded)).run();
  return json({ ok: true, stats: st });
}

/**
 * The entries that count for a player's row ({ reset, excluded }, or null for a new player) → { entries, reset, excluded }.
 * After a reset (tools/reset_ranking.py sets `reset` = 1 and zeroes the numbers), the first sync whose entries carry contract ids
 * adds every contract fulfilled so far to `excluded`: they never count again, so the player starts over from zero.
 * A player who was ever reset scores only entries with an id (a page from before the ids cannot say which contracts they are).
 */
export function afterReset(sent, prev) {
  let excluded = [];
  try { const v = JSON.parse((prev && prev.excluded) || "[]"); if (Array.isArray(v)) excluded = v.filter((x) => typeof x === "string"); } catch { /* keep [] */ }
  let reset = prev && prev.reset ? 1 : 0;
  const ids = sent.map(entryId).filter(Boolean);
  if (reset && ids.length) { excluded = [...new Set([...excluded, ...ids])]; reset = 0; }
  if (!reset && !excluded.length) return { entries: sent, reset, excluded };
  const out = new Set(excluded);
  return { entries: sent.filter((e) => { const id = entryId(e); return id && !out.has(id); }), reset, excluded };
}

/** The first daily contract ever released (engine/puzzles_daily history: 2026-11-03), with a margin: no daily before it exists. */
export const FIRST_DAILY = "2026-11-01";
/** The ranking's difficulty labels (src/ranking.js PAR_SECONDS) of the daily plan's keys (economy.js DAILY_PLAN). */
const LABEL = { very_easy: "Very Easy", easy: "Easy", medium: "Medium", hard: "Hard", expert: "Expert" };
/** The case index modes that are the website's own contracts: its initiation and its story cases (the app's Story is not played here). */
const SITE_MODES = ["tutorial", "classic"];

/**
 * The entries a player sent → only the real contracts (SEC-02, 2026-11-29), each once (the first entry of an id wins), in order:
 *   a daily "daily-YYYY-MM-DD" whose date is a real day from FIRST_DAILY up to the one being released now (its difficulty the weekday plan's), or
 *   a case of the server's case index (migration 0001, scripts/app-case-index.mjs) of the site's modes, even one switched off since (its difficulty the index's).
 * The difficulty the browser sent is never used: it decides the points. Without the case index (a database the app's migrations never
 * reached) only the dailies count. At most MAX_ENTRIES ids are looked at.
 */
export async function realEntries(d, sent, now) {
  const seen = new Set(), list = [];
  for (const e of (Array.isArray(sent) ? sent : []).slice(0, MAX_ENTRIES)) {
    const id = entryId(e);
    if (!id || seen.has(id) || !e || typeof e !== "object") continue;
    seen.add(id);
    list.push([id, e]);
  }
  const lastDaily = dayKey(now + DAILY_RELEASE_LEAD_MS);
  const daily = (id) => {
    const m = /^daily-(\d{4}-\d{2}-\d{2})$/.exec(id);
    if (!m || !Number.isFinite(dayStart(m[1])) || dayKey(dayStart(m[1])) !== m[1] || m[1] < FIRST_DAILY || m[1] > lastDaily) return m ? false : null;
    return LABEL[DAILY_PLAN[(new Date(dayStart(m[1])).getUTCDay() + 6) % 7][0]];
  };
  const cases = list.filter(([id]) => daily(id) === null).map(([id]) => id), known = new Map();
  let index = false;
  try { index = !!(await d.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'case_index'").first()); } catch { /* none */ }
  if (index) {
    for (let i = 0; i < cases.length; i += 90) {
      const part = cases.slice(i, i + 90);
      const rows = (await d.prepare(`SELECT case_id, difficulty FROM case_index WHERE mode IN (${SITE_MODES.map((m) => `'${m}'`).join(", ")}) AND case_id IN (${part.map(() => "?").join(", ")})`).bind(...part).all()).results;
      for (const r of rows) known.set(r.case_id, r.difficulty);
    }
  }
  const out = [];
  for (const [id, e] of list) {
    const label = daily(id) ?? known.get(id);
    if (label) out.push({ ...e, c: id, d: label });
  }
  return out;
}
