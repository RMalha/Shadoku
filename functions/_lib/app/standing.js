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
 * Nothing names another player: the answer is counts and averages. Index: migrations/0011_app_standing.sql.
 */
import { CASE_ID_RE, intIn } from "./economy.js";

/** The groups, by the share of the fastest players (in %). */
export const BANDS = Object.freeze([1, 5, 10, 25, 50]);

/** How many of `n` players the top `p` % holds: at least the fastest one. */
export const bandSize = (n, p) => Math.max(1, Math.ceil((n * p) / 100));

/**
 * The group of a player at `rank` (1 = fastest) among `total` players: the smallest band whose share holds rank / total, or 0 (below
 * the top 50 %). Pure.
 */
export function bandOf(rank, total) {
  if (!(total > 0) || !(rank > 0)) return 0;
  const pct = (rank / total) * 100;
  for (const p of BANDS) if (pct <= p) return p;
  return 0;
}

const OTHERS = "FROM solves WHERE case_id = ? AND flagged = 0 AND seconds > 0 AND account_id <> ?";

/**
 * → { status, body }. body: { first: true, total: 1 } when nobody else has closed the case; else
 *   { first: false, total, rank, band, bands: [{ top, seconds, players }] }: `total` counts the caller, `rank` is 1 + the players
 *   strictly faster, `band` is BANDS' entry or 0 (below the top 50 %), each band's `seconds` the average time (rounded) of its
 *   `players` fastest other players.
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
  const sizes = BANDS.map((p) => bandSize(others, p));
  const avgs = await d.batch(sizes.map((k) => d.prepare(`SELECT AVG(seconds) AS a FROM (SELECT seconds ${OTHERS} ORDER BY seconds LIMIT ?)`).bind(caseId, id, k)));
  const total = others + 1, rank = faster + 1;
  return {
    status: 200,
    body: {
      first: false, total, rank, band: bandOf(rank, total),
      bands: BANDS.map((top, i) => ({ top, seconds: Math.round(Number(avgs[i].results[0].a) || 0), players: sizes[i] })),
    },
  };
}

/** The query string's seconds: a whole number of seconds up to 10 days, or null. */
export const secondsParam = (v) => (v === null || v === "" ? null : intIn(Number(v), 1, 864000));
