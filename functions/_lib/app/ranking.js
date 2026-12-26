/**
 * The app's rankings (architecture 4.3, 4.25): the Story ranking and the Community ranking. (The 1v1 ladder is duel.js duelRanking.)
 * Endpoints: GET /api/app/ranking/story and /community (functions/api/app/ranking/).
 *
 * STORY: computed from `solves` only, Story contracts only (mode 'story'; tutorials, dailies and Infinite never count), the first solve
 * of each case by each account (the table's key), less flagged solves (a time under the board's minimum, earn.js), less banned,
 * merged and guest accounts (a guest has no place in a ranking: it is not even a codename). The score is the website's own ranking
 * formula (src/ranking.js contractPoints) done in SQL, so the two stay one idea:
 *   4 points per person to place (the case's suspects + S. H. Adow)
 *   - 4 per hint used, never below 0 for the contract (a hint's three rungs cost 4 on the site; the app counts hints, not rungs)
 *   + up to 5 for speed: round(5 x par / (par + seconds)), par by difficulty (PAR_SECONDS in src/ranking.js)
 * Ties: fewer contracts (more points per contract; since 2026-12-26, more contracts before), then fewer seconds in all, then the account id (so the order is the same on every call).
 *
 * COMMUNITY: the Workshop's authors (the `puzzles` table, shared with the site), by the stars their puzzles received; ties by plays.
 *
 * Both answer { players: [...top 20], me: <the caller's own row with its true place> | null, total }. A guest sees the list with `me` null.
 * No account id leaves the server; a name is the codename ("Agent" when the account has none: the site's rule) and the avatar the one
 * the player chose to show other players (db.js shownAvatar).
 */
import { getRecord } from "../auth.js";
import { shownAvatar } from "../db.js";
import { PAR_SECONDS } from "../../../src/ranking.js";

export const RANK_TOP = 20;

/** The par seconds per difficulty KEY ("very_easy"), as a SQL CASE: the same numbers as src/ranking.js, taken from it. */
const parCase = `CASE s.difficulty ${Object.entries(PAR_SECONDS).map(([name, sec]) => `WHEN '${name.toLowerCase().replace(/ /g, "_")}' THEN ${sec | 0}`).join(" ")} ELSE ${PAR_SECONDS.Easy | 0} END`;

// one row per account: its score, contracts and seconds, with its place
const STORY_ROWS = `
  SELECT account_id, SUM(points) AS score, COUNT(*) AS solved, SUM(secs) AS seconds,
         ROW_NUMBER() OVER (ORDER BY SUM(points) DESC, COUNT(*) ASC, SUM(secs) ASC, account_id ASC) AS rank
  FROM (
    SELECT s.account_id, s.seconds AS secs,
           4 * (c.people + 1) - MIN(4 * s.hints, 4 * (c.people + 1))
             + CAST(ROUND(5.0 * (${parCase}) / ((${parCase}) + MAX(s.seconds, 1))) AS INTEGER) AS points
    FROM solves s
    JOIN case_index c ON c.case_id = s.case_id AND c.mode = 'story'
    JOIN accounts a ON a.id = s.account_id AND a.kind = 'full' AND a.banned = 0 AND a.merged_into IS NULL
    WHERE s.mode = 'story' AND s.flagged = 0 AND s.seconds > 0
  )
  GROUP BY account_id`;

const who = async (env, rows, shown) => {
  const recs = await Promise.all(rows.map((r) => getRecord(env, r.account_id).catch(() => ({}))));
  return rows.map((r, i) => ({ r, name: (recs[i] && recs[i].username) || "Agent", avatar: shown(recs[i] || {}) }));
};
const shownOf = (rec) => shownAvatar(rec.avatar || "", { avatar: "" });

/** GET /api/app/ranking/story → { status, body }. */
export async function storyRanking(ctx) {
  const { d, env, id, account } = ctx;
  const full = account.kind === "full";
  const res = await d.batch([
    d.prepare(`SELECT * FROM (${STORY_ROWS}) ORDER BY rank LIMIT ${RANK_TOP}`),
    d.prepare(`SELECT COUNT(*) AS n FROM (${STORY_ROWS})`),
    ...(full ? [d.prepare(`SELECT * FROM (${STORY_ROWS}) WHERE account_id = ?`).bind(id)] : []),
  ]);
  const top = res[0].results, mineRow = full ? res[2].results[0] || null : null;
  const named = await who(env, mineRow && !top.some((r) => r.account_id === id) ? [...top, mineRow] : top, shownOf);
  const row = ({ r, name, avatar }) => ({ rank: r.rank, name, avatar, solved: r.solved, score: r.score, seconds: r.seconds, me: r.account_id === id });
  const rows = named.map(row);
  return { status: 200, body: { players: rows.slice(0, top.length), me: mineRow ? rows.find((p) => p.me) : null, total: res[1].results[0].n } };
}

// one row per author
const COMMUNITY_ROWS = `
  SELECT author_id AS account_id, COUNT(*) AS puzzles, SUM(plays) AS plays, SUM(rating_sum) AS stars, SUM(rating_count) AS votes,
         MAX(author) AS author, MAX(author_avatar) AS avatar, MIN(created) AS since,
         ROW_NUMBER() OVER (ORDER BY SUM(rating_sum) DESC, SUM(plays) DESC, MIN(created) ASC, author_id ASC) AS rank
  FROM puzzles
  WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = puzzles.author_id AND a.banned = 1)
  GROUP BY author_id`;

/** GET /api/app/ranking/community → { status, body }. */
export async function communityRanking(ctx) {
  const { d, id, account } = ctx;
  const full = account.kind === "full";
  const res = await d.batch([
    d.prepare(`SELECT * FROM (${COMMUNITY_ROWS}) ORDER BY rank LIMIT ${RANK_TOP}`),
    d.prepare(`SELECT COUNT(DISTINCT author_id) AS n FROM puzzles`),
    ...(full ? [d.prepare(`SELECT * FROM (${COMMUNITY_ROWS}) WHERE account_id = ?`).bind(id)] : []),
  ]);
  const avatar = (v) => (typeof v === "string" && v.startsWith("L:") ? v : "");
  const row = (r) => ({ rank: r.rank, name: r.author || "Agent", avatar: avatar(r.avatar), puzzles: r.puzzles, plays: r.plays, stars: r.stars, score: r.stars, me: r.account_id === id });
  const mine = full ? res[2].results[0] || null : null;
  return { status: 200, body: { players: res[0].results.map(row), me: mine ? row(mine) : null, total: res[1].results[0].n } };
}

/**
 * One account's places, for a friend's card (friends.js): { story: { rank, score, solved, of } | null, community: { rank, stars,
 * puzzles, plays, of } | null }, null where it has no place. The same rows as the two rankings above (`of`: how many are ranked).
 */
export async function standingOf(d, id) {
  const res = await d.batch([
    d.prepare(`SELECT * FROM (${STORY_ROWS}) WHERE account_id = ?`).bind(id),
    d.prepare(`SELECT COUNT(*) AS n FROM (${STORY_ROWS})`),
  ]);
  const s = res[0].results[0] || null;
  let community = null;
  try { // the site's puzzles table (db.js makes it): a database without it has no community ranking
    const c = await d.batch([d.prepare(`SELECT * FROM (${COMMUNITY_ROWS}) WHERE account_id = ?`).bind(id), d.prepare("SELECT COUNT(DISTINCT author_id) AS n FROM puzzles")]);
    const r = c[0].results[0];
    if (r) community = { rank: r.rank, stars: r.stars, puzzles: r.puzzles, plays: r.plays, of: c[1].results[0].n };
  } catch { community = null; }
  return { story: s ? { rank: s.rank, score: s.score, solved: s.solved, of: res[1].results[0].n } : null, community };
}
