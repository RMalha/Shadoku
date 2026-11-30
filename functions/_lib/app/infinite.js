/**
 * Infinite (architecture 3.6, "as built"): one board per play, dealt by the server from its own pool (table `pool`, bodies in
 * KV; loaded only by tools/app_pool_push.py from engine/puzzles_infinite). Not the 1v1's pool, not the dailies.
 *
 * The flow: the player picks a difficulty; POST /api/app/ads/ticket { placement: "infinite", difficulty } makes a ticket
 * (ads.js); the rewarded ad is shown with it; a verifier pays it (ads.js payTicket: the paid ticket is the reward);
 * POST /api/app/infinite/draw { ticket } spends it on one board. An account with No ads or a membership draws with
 * { difficulty } and no ticket (decided 2026-11-13, architecture 4.9), and so does the browser build (X-Shadoku-Platform: web, the
 * author 2026-11-29: Infinite is free in browsers; WEB_SQL below for the one check). GET /api/app/infinite/current gives back the newest
 * unsolved draw, body included, so an answer lost on the way costs nothing.
 *
 * Who may open Infinite (the author, 2026-11-29): a Member or a Golden Member (entitlements "member", "member_gold"), or an account
 * that has finished every Story contract (every active case_index row of mode 'story' has a row in its own `solves`: the server's
 * tables, never the phone's word). No ads alone does not open it (it only removes the ad once open). Anyone else is refused a draw
 * and an "infinite" ad ticket with 403 infinite_locked { story: { solved, total } }. A draw made before (GET /current, its solve)
 * is not touched.
 *
 * The no-repeat rule: a board is dealt at random among the active boards of that difficulty the account was never served
 * (`infinite_served`). When none is left, the board served longest ago comes back marked `replay`, and a replay pays nothing.
 * The choice is made by the database inside the batch that records the draw and spends the ticket, so two draws at once can
 * neither deal the same fresh board twice nor spend one ticket twice. A ticket deals once: it is the draw's primary key.
 *
 * The solve (an outbox "solve" event whose case id is a drawn board: earn.js calls solveInfinite): the difficulty's rate
 * (economy.js REWARDS) for the first cfg.infinite_paid_per_day (3) paying Infinite solves of the account's day, then 0. Every
 * solve counts for quests and achievements. Coins only through ledger.js post(), reason "infinite", ref the board id.
 */
import { post, when, wrote, newOp } from "./ledger.js";
import { flag } from "./context.js";
import { questBumps, questDefs } from "./quests.js";
import { ON, achievementStatements, unlocksOf } from "./achievements.js";
import { CASE_ID_RE, REWARDS, intIn, questCounts, solveReward } from "./economy.js";
import { accessOf, accessStatement } from "./infinite_access.js";
import { answerOf, proofOf, proofPays, proofReady } from "./proof.js";

export { INFINITE_MEMBER_KEYS, accessOf, accessStatement } from "./infinite_access.js";

/** The difficulties Infinite deals (REWARDS keys; the tutorial is not one). */
export const INFINITE_DIFFICULTIES = Object.freeze(["very_easy", "easy", "medium", "hard", "expert"]);
/** The entitlements that remove the ad before an Infinite contract (architecture 4.9). */
export const NO_AD_KEYS = Object.freeze(["remove_ads", "member", "member_gold"]);
const NO_AD_SQL = `EXISTS (SELECT 1 FROM entitlements e WHERE e.account_id = ? AND e.key IN (${NO_AD_KEYS.map((k) => `'${k}'`).join(", ")}))`;
/**
 * The browser build's free draw (the author, 2026-11-29: the app plays at app.shadoku.net with no ads and no purchases, and Infinite is
 * free there). The caller says "web" (context.js platformOf: the X-Shadoku-Platform header, which any client can write), so the server
 * checks the one thing it knows that a browser cannot fake for itself: a phone whose devices row holds a Play Integrity verdict Google
 * decoded (integrity_observe.js writes it only then) is the Android app, and keeps its ad whatever header it sends. Binds: the token's
 * device ("" for a cookie caller: no row, so free), the account.
 */
const WEB_SQL = "NOT EXISTS (SELECT 1 FROM devices v WHERE v.id = ? AND v.account_id = ? AND COALESCE(v.integrity, '') <> '')"; // '' until a verdict (migration 0003)
const DRAW_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
/** → { open, member, story } for the account. */
export async function infiniteAccess(d, id) { return accessOf(await accessStatement(d, id).first()); }
/** → null when the account may open Infinite, else the 403 answer. */
export async function lockedAnswer(d, id) {
  const a = await infiniteAccess(d, id);
  return a.open ? null : answer(403, { error: "infinite_locked", story: a.story });
}

/** True once migration 0010 is applied (remembered per isolate once it is). */
let seen = false;
export async function infiniteReady(d) {
  if (seen) return true;
  const row = await d.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'infinite_draws'").first(); // the migration's last table
  seen = !!row && row.n === 1;
  return seen;
}

const answer = (status, body) => ({ status, body });

/** → true when the difficulty has at least one active board (an ad for an empty difficulty must not be shown). */
export async function hasBoards(d, difficulty) {
  return !!(await d.prepare("SELECT 1 AS x FROM pool WHERE difficulty = ? AND active = 1 LIMIT 1").bind(difficulty).first());
}

/** The board's body from KV, parsed, or null. */
async function body(env, key) {
  const kv = env && env.SHADOKU_KV;
  if (!kv) return null;
  const text = await kv.get(key);
  if (typeof text !== "string") return null;
  try { return JSON.parse(text); } catch { return null; }
}

/** A draw row → what the phone is given. */
async function shown(ctx, row) {
  const board = await body(ctx.env, row.body_key);
  if (!board) {
    console.error(`[infinite] no body in KV for ${row.body_key}`);
    return answer(503, { error: "board_unavailable", draw: row.id }); // the draw stands: GET /infinite/current serves it once the body is there
  }
  return answer(200, {
    draw: row.id, puzzleId: row.puzzle_id, difficulty: row.difficulty, version: row.version, replay: !!row.replay,
    reward: row.replay ? 0 : solveReward(row.difficulty), board,
  });
}

/**
 * POST /api/app/infinite/draw { ticket } | { difficulty } (No ads / members, or the browser build: ctx.platform "web").
 * → 200 { draw, puzzleId, difficulty, version, replay, reward, board }
 *   400 format | difficulty;  403 infinite_locked (neither a member nor every Story contract finished) | ad_required (no ticket, no entitlement, and not a browser);  404 ticket (not the caller's, or no such ticket);
 *   409 unpaid (the ad was not verified yet: poll GET /ads/ticket/:id) | used (the ticket already dealt its board) |
 *       placement (a ticket made for something else) | empty (no active board of that difficulty);
 *   503 schema | board_unavailable (the draw is made: GET /infinite/current serves it).
 */
export async function drawBoard(ctx, input) {
  const { d, id, now } = ctx;
  if (!(await infiniteReady(d))) return answer(503, { error: "schema" });
  const locked = await lockedAnswer(d, id);
  if (locked) return locked;
  const ticket = input && input.ticket !== undefined && input.ticket !== null ? input.ticket : null;
  let difficulty = input && typeof input.difficulty === "string" ? input.difficulty : null;
  let allowed, binds, drawId, how;
  if (ticket !== null) {
    if (typeof ticket !== "string" || !DRAW_ID_RE.test(ticket)) return answer(400, { error: "format" });
    const t = await d.prepare("SELECT account_id, placement, payload, paid_at, used_at FROM ad_tickets WHERE id = ?").bind(ticket).first();
    if (!t || t.account_id !== id) return answer(404, { error: "ticket" });
    if (t.placement !== "infinite") return answer(409, { error: "placement" });
    if (t.used_at) return answer(409, { error: "used" });
    if (!t.paid_at) return answer(409, { error: "unpaid" });
    let paidFor = null;
    try { paidFor = JSON.parse(t.payload).difficulty; } catch { /* a ticket without its difficulty deals nothing */ }
    if (!INFINITE_DIFFICULTIES.includes(paidFor)) return answer(409, { error: "placement" });
    if (difficulty !== null && difficulty !== paidFor) return answer(400, { error: "difficulty" });
    difficulty = paidFor;
    drawId = ticket; how = "ad";
    allowed = "EXISTS (SELECT 1 FROM ad_tickets t WHERE t.id = ? AND t.account_id = ? AND t.placement = 'infinite' AND t.paid_at IS NOT NULL AND t.used_at IS NULL)";
    binds = [ticket, id];
  } else {
    if (!INFINITE_DIFFICULTIES.includes(difficulty)) return answer(400, { error: "difficulty" });
    drawId = newOp(); how = "no_ads"; // a browser's free draw is recorded as no_ads too: migration 0010's CHECK knows only 'ad' and 'no_ads'
    allowed = ctx.platform === "web" ? `(${NO_AD_SQL} OR ${WEB_SQL})` : NO_AD_SQL;
    binds = ctx.platform === "web" ? [id, ctx.dev || "", id] : [id];
  }
  const op = newOp();
  const res = await d.batch([
    // a board this account was never served, at random…
    d.prepare(
      `INSERT INTO infinite_draws (id, account_id, puzzle_id, difficulty, version, body_key, replay, how, at, op)
       SELECT ?, ?, p.id, p.difficulty, p.version, p.body_key, 0, ?, ?, ? FROM pool p
       WHERE p.difficulty = ? AND p.active = 1 AND ${allowed}
         AND NOT EXISTS (SELECT 1 FROM infinite_served s WHERE s.account_id = ? AND s.puzzle_id = p.id)
       ORDER BY random() LIMIT 1
       ON CONFLICT (id) DO NOTHING RETURNING puzzle_id`,
    ).bind(drawId, id, how, now, op, difficulty, ...binds, id),
    // …or, when the difficulty has none left, the one served longest ago, as a replay
    d.prepare(
      `INSERT INTO infinite_draws (id, account_id, puzzle_id, difficulty, version, body_key, replay, how, at, op)
       SELECT ?, ?, p.id, p.difficulty, p.version, p.body_key, 1, ?, ?, ? FROM infinite_served s JOIN pool p ON p.id = s.puzzle_id
       WHERE s.account_id = ? AND p.difficulty = ? AND p.active = 1 AND ${allowed}
         AND NOT EXISTS (SELECT 1 FROM infinite_draws x WHERE x.id = ?)
       ORDER BY s.at, s.puzzle_id LIMIT 1
       ON CONFLICT (id) DO NOTHING RETURNING puzzle_id`,
    ).bind(drawId, id, how, now, op, id, difficulty, ...binds, drawId),
    d.prepare(
      `INSERT INTO infinite_served (account_id, puzzle_id, first_at, at) SELECT account_id, puzzle_id, at, at FROM infinite_draws WHERE op = ?
       ON CONFLICT (account_id, puzzle_id) DO UPDATE SET at = excluded.at, times = times + 1`,
    ).bind(op),
    d.prepare("UPDATE ad_tickets SET used_at = ? WHERE id = ? AND account_id = ? AND used_at IS NULL AND EXISTS (SELECT 1 FROM infinite_draws WHERE op = ?)").bind(now, drawId, id, op),
  ]);
  if (!wrote(res[0]) && !wrote(res[1])) {
    if (how === "no_ads" && !(await d.prepare(`SELECT ${allowed} AS x`).bind(...binds).first()).x) return answer(403, { error: "ad_required" });
    if (how === "ad") {
      const t = await d.prepare("SELECT used_at FROM ad_tickets WHERE id = ?").bind(drawId).first();
      if (t && t.used_at) return answer(409, { error: "used" }); // another call spent it meanwhile
    }
    return answer(409, { error: "empty", difficulty });
  }
  const row = await d.prepare("SELECT * FROM infinite_draws WHERE id = ?").bind(drawId).first();
  return shown(ctx, row);
}

/**
 * GET /api/app/infinite/current → 200 { …as a draw } for the newest unsolved draw, 200 { draw: null } when there is none.
 * Only the newest draw of a board counts (APPA-07): a replay dealt over an older draw of the same board that was never solved
 * stands in for it, so once the replay is solved that older draw is not offered again.
 */
export async function currentDraw(ctx) {
  if (!(await infiniteReady(ctx.d))) return answer(503, { error: "schema" });
  const row = await ctx.d.prepare(
    `SELECT * FROM infinite_draws x WHERE x.account_id = ? AND x.solved_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM infinite_draws y WHERE y.account_id = x.account_id AND y.puzzle_id = x.puzzle_id AND (y.at > x.at OR (y.at = x.at AND y.id > x.id)))
     ORDER BY x.at DESC, x.id LIMIT 1`,
  ).bind(ctx.id).first();
  return row ? shown(ctx, row) : answer(200, { draw: null });
}

/**
 * A solve event for a board Infinite dealt this account (earn.js, after the daily plan and case_index did not know the case).
 * `ev.draw` names the draw; without it, the newest unsolved draw of that board. → null when the case is no Infinite board of
 * this account (earn.js then answers unknown_case), else { result, reward, replay?, capped?, flagged?, unlocked? }.
 * Pays the difficulty's rate, once per draw, if: not a replay, not faster than the board's minimum, and fewer than
 * cfg.infinite_paid_per_day "infinite" coin lines on this day (the database counts, in the paying batch). Otherwise reward 0,
 * and the solve still counts for quests and achievements.
 */
export async function solveInfinite(ctx, ev, at, day) {
  const { d, id, cfg, now } = ctx;
  if (!(await infiniteReady(d))) return null;
  const seconds = intIn(ev.seconds, 0, 864000), hints = intIn(ev.hints, 0, 999);
  if (typeof ev.caseId !== "string" || !CASE_ID_RE.test(ev.caseId) || seconds === null || hints === null) return { result: "rejected", reason: "format" };
  if (ev.draw !== undefined && (typeof ev.draw !== "string" || !DRAW_ID_RE.test(ev.draw))) return { result: "rejected", reason: "format" };
  if (await d.prepare("SELECT 1 AS x FROM infinite_draws WHERE account_id = ? AND solve_event = ?").bind(id, ev.eventId).first()) return { result: "duplicate" };
  const row = await d.prepare(
    `SELECT x.id, x.puzzle_id, x.difficulty, x.replay, x.solved_at, x.body_key, p.size FROM infinite_draws x JOIN pool p ON p.id = x.puzzle_id
     WHERE x.account_id = ? AND x.puzzle_id = ? ${ev.draw ? "AND x.id = ?" : "AND x.solved_at IS NULL"} ORDER BY x.at DESC LIMIT 1`,
  ).bind(id, ev.caseId, ...(ev.draw ? [ev.draw] : [])).first();
  if (!row) {
    const any = await d.prepare("SELECT 1 AS x FROM infinite_draws WHERE account_id = ? AND puzzle_id = ?").bind(id, ev.caseId).first();
    return any ? { result: "duplicate" } : null; // every draw of it is solved already: a resend
  }
  if (row.solved_at) return { result: "duplicate" };
  // the solve proof (proof.js, SEC-03): the answer is in the board's own body, the one this draw served
  const checks = await proofReady(d), proof = checks ? proofOf(answerOf(await body(ctx.env, row.body_key)), ev.placements) : null;
  if (proof && !proofPays(ctx, proof)) {
    if (proof === "wrong") await flag(d, id, "solve_proof", { caseId: row.puzzle_id, draw: row.id, proof }, now).run();
    return { result: "rejected", reason: `proof_${proof}` };
  }
  const min = cfg.min_solve_seconds[row.size] || 0, fast = seconds < min;
  const rate = Object.hasOwn(REWARDS, row.difficulty) ? REWARDS[row.difficulty] : 0;
  const pays = !row.replay && !fast && rate > 0;
  const op = newOp(), line = newOp(), mine = when.gate("infinite_draws", op, "solve_op");
  const stmts = [
    d.prepare("UPDATE infinite_draws SET solved_at = ?, seconds = ?, hints = ?, day = ?, solve_op = ?, solve_event = ? WHERE id = ? AND account_id = ? AND solved_at IS NULL RETURNING id")
      .bind(now, seconds, hints, day, op, ev.eventId, row.id, id),
    d.prepare(`UPDATE infinite_served SET solved = solved + 1 WHERE account_id = ? AND puzzle_id = ? AND ${mine.sql}`).bind(id, row.puzzle_id, ...mine.binds),
  ];
  if (pays) {
    stmts.push(...post(d, {
      id: line, account: id, delta: rate, reason: "infinite", ref: row.puzzle_id, day, at: now, meta: { draw: row.id, difficulty: row.difficulty },
      guards: [mine, when.perDay("infinite", day, cfg.infinite_paid_per_day)],
    }));
  }
  // the board's first solve is a contract for the achievements (they count `solves`); a replay of it adds no row
  stmts.push(d.prepare(
    `INSERT INTO solves (account_id, case_id, mode, difficulty, seconds, hints, device_at, at, day, paid, flagged, op${checks ? ", proof" : ""})
     SELECT ?, ?, 'infinite', ?, ?, ?, ?, ?, ?, COALESCE((SELECT delta FROM ledger WHERE id = ?), 0), ?, ?${checks ? ", ?" : ""} WHERE ${mine.sql}
     ON CONFLICT (account_id, case_id) DO NOTHING`,
  ).bind(id, row.puzzle_id, row.difficulty, seconds, hints, Number.isFinite(ev.at) ? Math.trunc(ev.at) : 0, now, day, line, fast ? 1 : 0, op, ...(checks ? [proof] : []), ...mine.binds));
  if (proof === "wrong") stmts.push(flag(d, id, "solve_proof", { caseId: row.puzzle_id, draw: row.id, proof }, now, mine));
  if (fast) stmts.push(flag(d, id, "fast_solve", { caseId: row.puzzle_id, draw: row.id, seconds, min }, now, mine));
  stmts.push(...questBumps(ctx, await questDefs(ctx), day, (kind) => questCounts(kind, { hints, difficulty: row.difficulty, mode: "infinite" }), mine));
  const ach = await achievementStatements(ctx, ON.solve({ mode: "infinite", difficulty: row.difficulty, hints }), { op, day, guard: mine });
  stmts.push(...ach);
  const res = await d.batch(stmts);
  if (!wrote(res[0])) return { result: "duplicate" }; // a racing resend solved it first
  const paid = pays && wrote(res[2]);
  const unlocked = ach.length ? await unlocksOf(ctx, op) : [];
  return {
    result: "ok", reward: paid ? rate : 0,
    ...(row.replay ? { replay: true } : {}), ...(pays && !paid ? { capped: true } : {}), ...(fast ? { flagged: "fast_solve" } : {}), ...(proof ? { proof } : {}),
    ...(unlocked.length ? { unlocked } : {}),
  };
}
