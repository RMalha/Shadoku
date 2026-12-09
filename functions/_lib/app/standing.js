/**
 * Where a solve stands among every other player's solve of the same contract, by speed (the author, 2026-11-28): the end window of each
 * contract says "top 1 % / 5 % / 10 % / 25 % / 50 %" or below, with the average time of each of those groups, or that the player is the
 * first to close it. GET /api/app/standing?case=<id>&seconds=<n> (functions/api/app/standing.js).
 *
 * What is compared: the `solves` table (one row per account and case: its first solve, the time the phone reported), less flagged rows
 * (a solve faster than the board's minimum, earn.js) and less the caller's own row. The caller's time is the one it sends: the end window
 * opens before the solve has been synced, and a replay's time is not in the table at all. That time is only shown back to the caller: it
 * changes nobody's standing and pays nothing.
 *
 * One list, one rule (2026-12-09): the caller's band and the groups shown are cut from the SAME list, the other players plus the caller,
 * by the same count. Before, the groups were the fastest ceil(share) of the OTHERS while the caller's band was its strict share of
 * everyone, so with few players a 04:29 solve was told "top 50 %" under a "top 25 %" group averaging 07:50.
 *
 * Nothing names another player: the answer is counts and averages. Index: migrations/0011_app_standing.sql.
 */
import { CASE_ID_RE, intIn } from "./economy.js";

/** The groups, by the share of the fastest players (in %). */
export const BANDS = Object.freeze([1, 5, 10, 25, 50]);

/** How many of `n` players are within the top `p` %: floor(n x p %), so 0 while the list is too short for that share (fewer than 100 / p players). */
export const bandSize = (n, p) => (n > 0 ? Math.floor((n * p) / 100) : 0);

/**
 * The group of a player at `rank` (1 = fastest) among `total` players: the smallest band that holds that rank, or 0 (below the top
 * 50 %). Pure.
 */
export function bandOf(rank, total) {
  if (!(total > 0) || !(rank > 0)) return 0;
  for (const p of BANDS) if (rank <= bandSize(total, p)) return p;
  return 0;
}

const OTHERS = "FROM solves WHERE case_id = ? AND flagged = 0 AND seconds > 0 AND account_id <> ?";

/**
 * → { status, body }. body: { first: true, total: 1 } when nobody else has closed the case; else
 *   { first: false, total, rank, band, bands: [{ top, seconds, players }] }: `total` counts the caller, `rank` is 1 + the players
 *   strictly faster, `band` is BANDS' entry or 0 (below the top 50 %). `bands` lists only the bands that hold somebody (with 6 players
 *   the top 25 % and 50 %): each one's `players` fastest of everyone, the caller with its sent time among them when its rank is inside,
 *   and `seconds` their average time (rounded). So `band`, when not 0, is always one of the bands listed, and a caller outside a band
 *   is never faster than that band's average.
 */
export async function standing(ctx, caseId, seconds) {
  const { d, id } = ctx;
  if (typeof caseId !== "string" || !CASE_ID_RE.test(caseId) || seconds === null) return { status: 400, body: { error: "format" } };
  const head = await d.batch([
    d.prepare(`SELECT COUNT(*) AS n ${OTHERS}`).bind(caseId, id),
    d.prepare(`SELECT COUNT(*) AS n ${OTHERS} AND seconds < ?`).bind(caseId, id, seconds),
  ]);
  const others = head[0].results[0].n | 0, faster = head[1].results[0].n | 0;
  if (!others) return { status: 200, body: { first: true, total: 1 } };
  const total = others + 1, rank = faster + 1;
  // each band that holds somebody: its size among everyone, and whether the caller is one of them (then one fewer of the others is read)
  const held = BANDS.map((top) => ({ top, players: bandSize(total, top) })).filter((b) => b.players > 0).map((b) => ({ ...b, mine: rank <= b.players }));
  const sums = held.length
    ? await d.batch(held.map((b) => d.prepare(`SELECT COALESCE(SUM(seconds), 0) AS s FROM (SELECT seconds ${OTHERS} ORDER BY seconds LIMIT ?)`).bind(caseId, id, b.players - (b.mine ? 1 : 0))))
    : [];
  return {
    status: 200,
    body: {
      first: false, total, rank, band: bandOf(rank, total),
      bands: held.map((b, i) => ({ top: b.top, seconds: Math.round((Number(sums[i].results[0].s) + (b.mine ? seconds : 0)) / b.players), players: b.players })),
    },
  };
}

/** The query string's seconds: a whole number of seconds up to 10 days, or null. */
export const secondsParam = (v) => (v === null || v === "" ? null : intIn(Number(v), 1, 864000));
