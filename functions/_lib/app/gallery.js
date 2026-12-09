/**
 * Shared hideouts: the Social gallery (the author, 2026-12-09: "on Social, people should be able to view shared hideouts and rank them with
 * stars"; architecture 4.29). Tables: hideouts.public / shared_at / reports_cleared and hideout_reports (migration 0018), hideout_ratings
 * (0017). Endpoints: functions/api/app/gallery/** (the list, one hideout, rate, report) and functions/api/app/hideout/share.js (the switch).
 *
 * Rules (the author's answers of 2026-12-09)
 *   - Opt-in: the owner's "Share my hideout" switch, signed-in accounts with a Codename only, off by default. Only shared hideouts are
 *     listed or shown; switching it off takes the hideout out at once (its ratings stay, and count again if it is shared again).
 *   - Anyone may look, a guest too. Only a signed-in player rates (403 signin_required), 1-5 stars, one rating per rater, replaceable,
 *     never their own (403 own). Ratings are hideout_ratings, the friends' table: a friend's rating and a gallery rating are one rating.
 *     A friendship that ends keeps the ratings of a shared hideout (friends.js removeFriend).
 *   - Two lists: "top" (the average of its stars, only hideouts with GALLERY_MIN_RATINGS ratings or more, ties by the number of
 *     ratings) and "new" (the newest shared first), PAGE at a time with an opaque cursor.
 *   - Room names are typed by the owner and become public, so each shared hideout can be reported (signed-in players, not one's own).
 *     A report hides it from the reporter at once; GALLERY_HIDE_AT reports from different players made after the author last cleared it
 *     hide it from everyone (its owner still sees it, and is told) until the author clears it (scripts/hideout-reports.mjs prints the SQL).
 *   - Players are named by Codename and no answer carries an account id; banned, merged and guest accounts are never listed or shown.
 * Until migration 0018 is applied every call answers 503 schema.
 */
import { getRecord } from "../auth.js";
import { shownAvatar } from "../db.js";
import { hideoutFor } from "./hideout.js";
import { noticeStatements } from "./inbox.js";
import { wrote } from "./ledger.js";
import { findAccount, hideoutRating, people, socialReady } from "./friends.js";

export const GALLERY_PAGE = 20, GALLERY_MIN_RATINGS = 3, GALLERY_HIDE_AT = 3, GALLERY_MAX_OFFSET = 2000;
export const GALLERY_SORTS = Object.freeze(["top", "new"]);
const CODENAME_RE = /^[A-Za-z0-9_]{3,20}$/;
const answer = (status, body) => ({ status, body });

/** True once migrations 0017 and 0018 are applied (remembered per isolate once they are). */
let seen = false;
export async function galleryReady(d) {
  if (seen) return true;
  if (!(await socialReady(d))) return false;
  const row = await d.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'hideout_reports'").first();
  seen = !!row && row.n === 1;
  return seen;
}

/** SQL: the hideout of h.account_id is hidden from everyone (GALLERY_HIDE_AT reports since the author last cleared it). */
const HIDDEN_SQL = `(SELECT COUNT(*) FROM hideout_reports x WHERE x.owner = h.account_id AND x.at > h.reports_cleared) >= ${GALLERY_HIDE_AT}`;
/** SQL: an account that may be listed or shown (signed in, not banned, not closed by a sign-in). */
const OPEN_SQL = "a.kind = 'full' AND a.banned = 0 AND a.merged_into IS NULL";

/** → { shared, hidden, sharedAt, reported } of one account's hideout for the caller `me` (reported: `me` reported it). */
async function stateOf(d, owner, me) {
  const r = await d.prepare(
    `SELECT h.public, h.shared_at, ${HIDDEN_SQL} AS hidden, EXISTS (SELECT 1 FROM hideout_reports x WHERE x.owner = h.account_id AND x.account_id = ?2) AS reported
     FROM hideouts h WHERE h.account_id = ?1`,
  ).bind(owner, me).first();
  return r ? { shared: !!r.public, hidden: !!r.hidden, sharedAt: r.shared_at || null, reported: !!r.reported } : { shared: false, hidden: false, sharedAt: null, reported: false };
}

/** The cursor of a page: the offset of its first row, as a string ("" or absent: the first page). → the offset, or null when it is not one. */
const offsetOf = (cursor) => {
  if (cursor === null || cursor === undefined || cursor === "") return 0;
  if (typeof cursor !== "string" || !/^\d{1,4}$/.test(cursor)) return null;
  const n = Number(cursor);
  return n <= GALLERY_MAX_OFFSET ? n : null;
};

/**
 * GET /api/app/gallery?sort=top|new&cursor=<from the last page> → { sort, items: [{ codename, avatar, you, rooms, rating: { avg, count }, sharedAt }],
 * next: <cursor> | null, min: GALLERY_MIN_RATINGS }. Open to guests. A hideout the caller reported is left out for the caller, one reported
 * by GALLERY_HIDE_AT players for everyone. 400 format.
 */
export async function listGallery(ctx, sort, cursor) {
  const { d, env, id } = ctx;
  if (!(await galleryReady(d))) return answer(503, { error: "schema" });
  const s = sort === undefined || sort === null || sort === "" ? "top" : sort;
  const offset = offsetOf(cursor);
  if (!GALLERY_SORTS.includes(s) || offset === null) return answer(400, { error: "format" });
  const shown = `h.public = 1 AND NOT (${HIDDEN_SQL}) AND NOT EXISTS (SELECT 1 FROM hideout_reports x WHERE x.owner = h.account_id AND x.account_id = ?1)`;
  const rooms = "(SELECT COUNT(*) FROM hideout_rooms m WHERE m.account_id = h.account_id)";
  const sql = s === "top"
    ? `SELECT h.account_id AS owner, h.shared_at, ${rooms} AS rooms, COUNT(r.rater) AS n, AVG(r.stars) AS avg
       FROM hideouts h JOIN accounts a ON a.id = h.account_id AND ${OPEN_SQL} JOIN hideout_ratings r ON r.owner = h.account_id
       WHERE ${shown} GROUP BY h.account_id HAVING COUNT(r.rater) >= ${GALLERY_MIN_RATINGS}
       ORDER BY avg DESC, n DESC, h.shared_at DESC, h.account_id LIMIT ?2 OFFSET ?3`
    : `SELECT h.account_id AS owner, h.shared_at, ${rooms} AS rooms,
         (SELECT COUNT(*) FROM hideout_ratings r WHERE r.owner = h.account_id) AS n, (SELECT AVG(stars) FROM hideout_ratings r WHERE r.owner = h.account_id) AS avg
       FROM hideouts h JOIN accounts a ON a.id = h.account_id AND ${OPEN_SQL}
       WHERE ${shown} ORDER BY h.shared_at DESC, h.account_id LIMIT ?2 OFFSET ?3`;
  const rows = (await d.prepare(sql).bind(id, GALLERY_PAGE + 1, offset).all()).results;
  const page = rows.slice(0, GALLERY_PAGE);
  const recs = await Promise.all(page.map((r) => getRecord(env, r.owner).catch(() => ({}))));
  const items = [];
  page.forEach((r, i) => {
    if (!recs[i] || !recs[i].username) return; // shared, then the Codename went: nobody can open it, so it is not listed
    items.push({ codename: recs[i].username, avatar: shownAvatar(recs[i].avatar || "", { avatar: "" }), you: r.owner === id, rooms: Math.max(1, r.rooms), rating: { avg: r.n ? Math.round(r.avg * 10) / 10 : 0, count: r.n }, sharedAt: r.shared_at || 0 });
  });
  const more = rows.length > GALLERY_PAGE && offset + GALLERY_PAGE <= GALLERY_MAX_OFFSET;
  return answer(200, { sort: s, items, next: more ? String(offset + GALLERY_PAGE) : null, min: GALLERY_MIN_RATINGS });
}

/** The owner behind a codename for a gallery call, and its state for the caller → { owner, state } or an error answer. `mayHidden`: its owner. */
async function sharedOwner(ctx, codename) {
  if (typeof codename !== "string" || !CODENAME_RE.test(codename)) return { error: answer(400, { error: "format" }) };
  const owner = await findAccount(ctx, codename);
  if (!owner) return { error: answer(404, { error: "no_account" }) };
  const state = await stateOf(ctx.d, owner, ctx.id);
  if (owner === ctx.id) return { owner, state };
  if (!state.shared || state.hidden) return { error: answer(404, { error: "not_shared" }) };
  return { owner, state };
}

/**
 * GET /api/app/gallery/view?codename=<a shared hideout's owner, or one's own> → { codename, avatar, you, shared, hidden, sharedAt,
 * hideout: { rooms, updated }, rating: { avg, count, mine } } (the friend card's hideout and rating). Open to guests (mine: null).
 * 400 format; 404 no_account | not_shared (not shared, or hidden from everyone) | hidden (the caller reported it).
 */
export async function viewShared(ctx, codename) {
  const { d, env, id } = ctx;
  if (!(await galleryReady(d))) return answer(503, { error: "schema" });
  const got = await sharedOwner(ctx, codename);
  if (got.error) return got.error;
  const { owner, state } = got;
  if (owner !== id && state.reported) return answer(404, { error: "hidden" });
  const [who, hideout, rating] = await Promise.all([people(env, [owner]), hideoutFor(d, owner), hideoutRating(d, owner, id)]);
  return answer(200, {
    ...who.get(owner), you: owner === id, shared: state.shared, ...(owner === id ? { hidden: state.hidden } : {}), sharedAt: state.sharedAt,
    hideout, rating: ctx.account.kind === "full" ? rating : { ...rating, mine: null },
  });
}

/** What rating and reporting start with → an error answer, or null. */
async function refused(ctx) {
  if (!(await galleryReady(ctx.d))) return answer(503, { error: "schema" });
  if (ctx.account.kind !== "full") return answer(403, { error: "signin_required" });
  return null;
}

/**
 * PUT /api/app/gallery/rate { codename, stars: 1-5 } → { ok, rating: { avg, count, mine } }. A signed-in player rates a shared hideout (one
 * rating per rater, a new one replaces it; never one's own). The owner's Inbox gets (or updates) a hideout_rated notice.
 * 400 format; 403 signin_required | own; 404 no_account | not_shared.
 */
export async function rateShared(ctx, body) {
  const no = await refused(ctx);
  if (no) return no;
  const { d, env, id, now } = ctx;
  if (!body || !Number.isInteger(body.stars) || body.stars < 1 || body.stars > 5) return answer(400, { error: "format" });
  const got = await sharedOwner(ctx, body.codename);
  if (got.error) return got.error;
  if (got.owner === id) return answer(403, { error: "own" });
  const owner = got.owner, me = await getRecord(env, id);
  const res = await d.batch([
    // only while it is still shared (the owner may switch it off meanwhile)
    d.prepare(`INSERT INTO hideout_ratings (owner, rater, stars, at) SELECT ?1, ?2, ?3, ?4 WHERE EXISTS (SELECT 1 FROM hideouts WHERE account_id = ?1 AND public = 1)
      ON CONFLICT (owner, rater) DO UPDATE SET stars = excluded.stars, at = excluded.at RETURNING stars`).bind(owner, id, body.stars, now),
    ...noticeStatements(d, { to: owner, kind: "hideout_rated", source: id, ref: id, fromName: me.username || "Agent", data: { stars: body.stars }, now }),
  ]);
  if (!wrote(res[0])) return answer(404, { error: "not_shared" });
  return answer(200, { ok: true, rating: await hideoutRating(d, owner, id) });
}

/**
 * POST /api/app/gallery/report { codename } → { ok, hidden: true }. A signed-in player reports a shared hideout (its room names): it is hidden
 * from them at once; GALLERY_HIDE_AT reports hide it from everyone until the author clears it. Reporting again is harmless.
 * 400 format; 403 signin_required | own; 404 no_account | not_shared.
 */
export async function reportShared(ctx, body) {
  const no = await refused(ctx);
  if (no) return no;
  const { d, id, now } = ctx;
  if (!body) return answer(400, { error: "format" });
  const got = await sharedOwner(ctx, body.codename);
  if (got.error) return got.error;
  if (got.owner === id) return answer(403, { error: "own" });
  await d.prepare("INSERT INTO hideout_reports (account_id, owner, at) VALUES (?, ?, ?) ON CONFLICT (account_id, owner) DO NOTHING").bind(id, got.owner, now).run();
  console.warn(JSON.stringify({ at: "hideout-report", n: (await d.prepare("SELECT COUNT(*) AS n FROM hideout_reports WHERE owner = ?").bind(got.owner).first()).n }));
  return answer(200, { ok: true, hidden: true });
}

/**
 * GET /api/app/hideout/share → { shared, hidden, sharedAt, rating: { avg, count } }: the caller's own switch. hidden: reported by
 * GALLERY_HIDE_AT players, so the gallery leaves it out until the author has looked. 403 signin_required (a guest's hideout is never shared).
 */
export async function getShare(ctx) {
  const no = await refused(ctx);
  if (no) return no;
  const { d, id } = ctx;
  const [state, rating] = await Promise.all([stateOf(d, id, id), hideoutRating(d, id, id)]);
  return answer(200, { shared: state.shared, hidden: state.hidden, sharedAt: state.sharedAt, rating: { avg: rating.avg, count: rating.count } });
}

/**
 * PUT /api/app/hideout/share { shared: true | false } → { ok, shared, hidden, sharedAt }. On: the hideout joins the gallery (New, from now);
 * off: it leaves at once. 400 format; 403 signin_required; 409 no_codename (players open a shared hideout by its owner's Codename).
 */
export async function setShare(ctx, body) {
  const no = await refused(ctx);
  if (no) return no;
  const { d, env, id, now } = ctx;
  if (!body || typeof body.shared !== "boolean") return answer(400, { error: "format" });
  if (body.shared && !(await getRecord(env, id)).username) return answer(409, { error: "no_codename" });
  if (body.shared) {
    await d.prepare(`INSERT INTO hideouts (account_id, public, shared_at) VALUES (?1, 1, ?2)
      ON CONFLICT (account_id) DO UPDATE SET shared_at = CASE WHEN hideouts.public = 1 THEN hideouts.shared_at ELSE excluded.shared_at END, public = 1`).bind(id, now).run();
  } else await d.prepare("UPDATE hideouts SET public = 0 WHERE account_id = ?").bind(id).run();
  const state = await stateOf(d, id, id);
  return answer(200, { ok: true, shared: state.shared, hidden: state.hidden, sharedAt: state.sharedAt });
}
