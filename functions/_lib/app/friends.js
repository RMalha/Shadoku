/**
 * Friends (the author 2026-11-29): a player finds another by Codename and sends a friend request; once it is accepted the two
 * can play friendly 1v1 matches (duel.js createInvite asks for the friendship) and see each other's card: codename, avatar, their
 * standing in the Story, Community and 1v1 rankings, and their hideout (read only), which a friend may rate 1-5 stars.
 * Tables: migration 0017 (friendships, hideout_ratings). Endpoints: functions/api/app/friends/**. The contract the app follows:
 * game/audit/full-check-2026-11-29/fix/api-contract.md.
 *
 * Rules
 *   - Signed-in accounts only: a guest is answered 403 signin_required, and is never found by a search.
 *   - A player is named by Codename, never by account id: no answer carries an account id (an id names a Google or GitHub account).
 *     A search answers a codename and the avatar code a player shows to others (db.js shownAvatar, "L:…" or "") and nothing else.
 *   - Sending a request needs a codename of one's own (409 no_codename): it is what the other player sees.
 *   - A request to someone who already asked you accepts theirs. A declined, cancelled or removed friendship leaves no row.
 *   - At most MAX_FRIENDS friends and MAX_PENDING open requests sent; banned and merged accounts are not found or shown.
 * Until migration 0017 is applied every call answers 503 schema.
 */
import { codenameOwner, codenamesStarting, getRecord } from "../auth.js";
import { shownAvatar } from "../db.js";
import { newOp, wrote, when } from "./ledger.js";
import { ON, achievementStatements } from "./achievements.js";
import { dayKey } from "./economy.js";
import { pushTo } from "./push.js";
import { standingOf } from "./ranking.js";
import { duelStanding } from "./duel.js";
import { hideoutFor } from "./hideout.js";
import { noticeStatements } from "./inbox.js";

export const MAX_FRIENDS = 200, MAX_PENDING = 50, SEARCH_MAX = 10, SEARCH_MIN = 3;
const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CODENAME_RE = /^[A-Za-z0-9_]{3,20}$/;
const answer = (status, body) => ({ status, body });
/** The pair's key: the two ids sorted (one row per pair, whoever asked). */
export const pairKey = (a, b) => (a < b ? `${a}\n${b}` : `${b}\n${a}`);

/** True once migration 0017 is applied (remembered per isolate once it is). */
let seen = false;
export async function socialReady(d) {
  if (seen) return true;
  const row = await d.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('friendships', 'hideout_ratings', 'inbox', 'inbox_broadcasts', 'inbox_marks')").first();
  seen = !!row && row.n === 5;
  return seen;
}

/** What every friends call starts with → an error answer, or null. */
async function refused(ctx) {
  if (!(await socialReady(ctx.d))) return answer(503, { error: "schema" });
  if (ctx.account.kind !== "full") return answer(403, { error: "signin_required" });
  return null;
}

const shown = (rec) => shownAvatar((rec && rec.avatar) || "", { avatar: "" });
/** An account that may be found and shown: signed in, not banned, not closed by a sign-in. */
const OPEN = "a.kind = 'full' AND a.banned = 0 AND a.merged_into IS NULL";

/** → the account id behind a codename, if that account may be found; else null. */
export async function findAccount(ctx, codename) {
  const id = await codenameOwner(ctx.env, codename);
  if (!id) return null;
  const ok = await ctx.d.prepare(`SELECT 1 AS x FROM accounts a WHERE a.id = ? AND ${OPEN}`).bind(id).first();
  return ok ? id : null;
}

/** → "you" | "friend" | "incoming" (they asked you) | "outgoing" (you asked them) | "none", and the row. */
async function relation(d, me, other) {
  if (me === other) return { rel: "you", row: null };
  const row = await d.prepare("SELECT * FROM friendships WHERE pair = ?").bind(pairKey(me, other)).first();
  if (!row) return { rel: "none", row: null };
  return { rel: row.state === "accepted" ? "friend" : row.requester === me ? "outgoing" : "incoming", row };
}

/** → true when the two accounts are friends (duel.js: a friendly invitation; the card; a hideout rating). */
export async function areFriends(d, a, b) {
  if (!(await socialReady(d))) return false;
  return !!(await d.prepare("SELECT 1 AS x FROM friendships WHERE pair = ? AND state = 'accepted'").bind(pairKey(a, b)).first());
}

/** codename + avatar of each account id, as other players see them ("Agent" when it has none). */
export async function people(env, ids) {
  const recs = await Promise.all(ids.map((id) => getRecord(env, id).catch(() => ({}))));
  return new Map(ids.map((id, i) => [id, { codename: (recs[i] && recs[i].username) || "Agent", avatar: shown(recs[i]) }]));
}

/**
 * GET /api/app/friends/search?q=<codename or its start> → { results: [{ codename, avatar, relation }] }.
 * The exact codename first, then up to SEARCH_MAX whose codename starts with q (q of SEARCH_MIN characters or more: a shorter q
 * finds only an exact match). Guests, banned and merged accounts are never found. relation: none | friend | incoming | outgoing | you.
 * 400 format (q not codename characters, or longer than 20).
 */
export async function searchPlayers(ctx, q) {
  const no = await refused(ctx);
  if (no) return no;
  if (typeof q !== "string" || !/^[A-Za-z0-9_]{1,20}$/.test(q)) return answer(400, { error: "format" });
  const found = new Map();
  if (CODENAME_RE.test(q)) {
    const exact = await codenameOwner(ctx.env, q);
    if (exact) found.set(exact, true);
  }
  if (q.length >= SEARCH_MIN) for (const [, id] of await codenamesStarting(ctx.env, q, SEARCH_MAX + 1)) if (found.size < SEARCH_MAX) found.set(id, true);
  const ids = [...found.keys()];
  if (!ids.length) return answer(200, { results: [] });
  const open = new Set((await ctx.d.prepare(`SELECT a.id FROM accounts a WHERE a.id IN (SELECT value FROM json_each(?)) AND ${OPEN}`).bind(JSON.stringify(ids)).all()).results.map((r) => r.id));
  const keep = ids.filter((id) => open.has(id));
  const rows = keep.length ? (await ctx.d.prepare("SELECT * FROM friendships WHERE pair IN (SELECT value FROM json_each(?))").bind(JSON.stringify(keep.map((id) => pairKey(ctx.id, id)))).all()).results : [];
  const byPair = new Map(rows.map((r) => [r.pair, r]));
  const who = await people(ctx.env, keep);
  return answer(200, {
    results: keep.map((id) => {
      const row = byPair.get(pairKey(ctx.id, id));
      const rel = id === ctx.id ? "you" : !row ? "none" : row.state === "accepted" ? "friend" : row.requester === ctx.id ? "outgoing" : "incoming";
      return { ...who.get(id), relation: rel };
    }),
  });
}

/**
 * GET /api/app/friends → { friends: [{ codename, avatar, since }], incoming: [{ id, codename, avatar, created }],
 * outgoing: [{ id, codename, avatar, created }], max: { friends, pending } }. `id`: the request's id (for /friends/respond).
 */
export async function listFriends(ctx) {
  const no = await refused(ctx);
  if (no) return no;
  const { d, id } = ctx;
  const rows = (await d.prepare(
    `SELECT f.*, CASE WHEN f.requester = ?1 THEN f.addressee ELSE f.requester END AS other FROM friendships f
     JOIN accounts a ON a.id = CASE WHEN f.requester = ?1 THEN f.addressee ELSE f.requester END AND ${OPEN}
     WHERE f.requester = ?1 OR f.addressee = ?1 ORDER BY f.created DESC LIMIT ${MAX_FRIENDS + 2 * MAX_PENDING + 50}`,
  ).bind(id).all()).results;
  const who = await people(ctx.env, [...new Set(rows.map((r) => r.other))]);
  const out = (r, extra) => ({ ...who.get(r.other), ...extra });
  return answer(200, {
    friends: rows.filter((r) => r.state === "accepted").map((r) => out(r, { since: r.answered || r.created })).sort((x, y) => x.codename.localeCompare(y.codename)),
    incoming: rows.filter((r) => r.state === "pending" && r.addressee === id).map((r) => out(r, { id: r.id, created: r.created })),
    outgoing: rows.filter((r) => r.state === "pending" && r.requester === id).map((r) => out(r, { id: r.id, created: r.created })),
    max: { friends: MAX_FRIENDS, pending: MAX_PENDING },
  });
}

/** The batch that accepts a pending request (`row`), with the requester's "invite a friend" achievement (it shows in their list). → statements */
async function acceptStatements(ctx, row) {
  const { d, id, now } = ctx, op = newOp();
  const stmts = [d.prepare("UPDATE friendships SET state = 'accepted', answered = ?, op = ? WHERE id = ? AND addressee = ? AND state = 'pending' RETURNING id").bind(now, op, row.id, id)];
  const theirs = { ...ctx, id: row.requester, achievementsReady: undefined, achievementTables: undefined };
  stmts.push(...(await achievementStatements(theirs, ON.friend, { op, day: dayKey(now), guard: when.gate("friendships", op) })));
  return stmts;
}

/**
 * POST /api/app/friends/request { codename } → 200 { ok, state: "pending" | "accepted", request?: { id, codename, avatar, created }, duplicate? }.
 * When that player had already asked the caller, theirs is accepted (state "accepted"). 400 format | self;
 * 404 no_account (no such codename, or a guest's, banned or closed); 409 already_friends | no_codename (the caller has none) |
 * limit { max } (the caller has MAX_FRIENDS friends or MAX_PENDING open requests, or the other player MAX_FRIENDS friends).
 */
export async function requestFriend(ctx, body) {
  const no = await refused(ctx);
  if (no) return no;
  const { d, env, id, now } = ctx;
  if (!body || typeof body.codename !== "string" || !CODENAME_RE.test(body.codename)) return answer(400, { error: "format" });
  const to = await findAccount(ctx, body.codename);
  if (!to) return answer(404, { error: "no_account" });
  if (to === id) return answer(400, { error: "self" });
  const me = await getRecord(env, id);
  if (!me.username) return answer(409, { error: "no_codename" });
  const { rel, row } = await relation(d, id, to);
  const them = (await people(env, [to])).get(to);
  if (rel === "friend") return answer(409, { error: "already_friends" });
  if (rel === "outgoing") return answer(200, { ok: true, state: "pending", duplicate: true, request: { id: row.id, ...them, created: row.created } });
  const counts = await d.batch([
    d.prepare("SELECT COUNT(*) AS n FROM friendships WHERE (requester = ?1 OR addressee = ?1) AND state = 'accepted'").bind(id),
    d.prepare("SELECT COUNT(*) AS n FROM friendships WHERE requester = ? AND state = 'pending'").bind(id),
    d.prepare("SELECT COUNT(*) AS n FROM friendships WHERE (requester = ?1 OR addressee = ?1) AND state = 'accepted'").bind(to),
  ]);
  const [mine, pending, theirs] = counts.map((r) => r.results[0].n);
  if (mine >= MAX_FRIENDS || theirs >= MAX_FRIENDS || (rel === "none" && pending >= MAX_PENDING)) return answer(409, { error: "limit", max: { friends: MAX_FRIENDS, pending: MAX_PENDING } });
  if (rel === "incoming") { // they asked first: this is a yes
    const res = await d.batch(await acceptStatements(ctx, row));
    if (!wrote(res[0])) return answer(409, { error: "busy" });
    return answer(200, { ok: true, state: "accepted" });
  }
  const fid = crypto.randomUUID();
  const res = await d.batch([
    d.prepare("INSERT INTO friendships (id, requester, addressee, pair, state, created) VALUES (?, ?, ?, ?, 'pending', ?) ON CONFLICT (pair) DO NOTHING RETURNING id").bind(fid, id, to, pairKey(id, to), now),
  ]);
  if (!wrote(res[0])) return answer(409, { error: "busy" }); // a request between the two was made at the same moment: ask again
  await pushTo(ctx, to, { kind: "friend_request", ref: fid, args: [me.username] }); // a nudge: never fails the call
  return answer(200, { ok: true, state: "pending", request: { id: fid, ...them, created: now } });
}

/**
 * POST /api/app/friends/respond { id, action: "accept" | "decline" | "cancel" } → { ok, state: "accepted" | "gone" }.
 * accept / decline: the invited player; cancel: the one who asked. 400 format; 404 no_request (not pending, or not the caller's
 * to answer that way); 409 limit (accepting past MAX_FRIENDS).
 */
export async function respondFriend(ctx, body) {
  const no = await refused(ctx);
  if (no) return no;
  const { d, id } = ctx;
  if (!body || typeof body.id !== "string" || !ID_RE.test(body.id) || !["accept", "decline", "cancel"].includes(body.action)) return answer(400, { error: "format" });
  const row = await d.prepare("SELECT * FROM friendships WHERE id = ? AND state = 'pending'").bind(body.id).first();
  const mine = row && (body.action === "cancel" ? row.requester === id : row.addressee === id);
  if (!mine) return answer(404, { error: "no_request" });
  if (body.action !== "accept") {
    const res = await d.batch([d.prepare("DELETE FROM friendships WHERE id = ? AND state = 'pending' RETURNING id").bind(row.id)]);
    return wrote(res[0]) ? answer(200, { ok: true, state: "gone" }) : answer(404, { error: "no_request" });
  }
  const counts = await d.batch([
    d.prepare("SELECT COUNT(*) AS n FROM friendships WHERE (requester = ?1 OR addressee = ?1) AND state = 'accepted'").bind(id),
    d.prepare("SELECT COUNT(*) AS n FROM friendships WHERE (requester = ?1 OR addressee = ?1) AND state = 'accepted'").bind(row.requester),
  ]);
  if (counts.some((r) => r.results[0].n >= MAX_FRIENDS)) return answer(409, { error: "limit", max: { friends: MAX_FRIENDS, pending: MAX_PENDING } });
  const res = await d.batch(await acceptStatements(ctx, row));
  if (!wrote(res[0])) return answer(404, { error: "no_request" });
  return answer(200, { ok: true, state: "accepted" });
}

/**
 * POST /api/app/friends/remove { codename } → { ok }. Ends a friendship (either friend may); the hideout ratings the two gave
 * each other go with it, except a rating of a hideout its owner shares in the gallery (gallery.js: any signed-in player may rate
 * that one, so it stays), and an open friendly invitation between them is cancelled. 400 format; 404 not_friend.
 */
export async function removeFriend(ctx, body) {
  const no = await refused(ctx);
  if (no) return no;
  const { d, id, now } = ctx;
  if (!body || typeof body.codename !== "string" || !CODENAME_RE.test(body.codename)) return answer(400, { error: "format" });
  const other = await codenameOwner(ctx.env, body.codename);
  if (!other || other === id) return answer(404, { error: "not_friend" });
  const res = await d.batch([
    d.prepare("DELETE FROM friendships WHERE pair = ? AND state = 'accepted' RETURNING id").bind(pairKey(id, other)),
    d.prepare("DELETE FROM hideout_ratings WHERE ((owner = ?1 AND rater = ?2) OR (owner = ?2 AND rater = ?1)) AND NOT EXISTS (SELECT 1 FROM friendships WHERE pair = ?3) AND NOT EXISTS (SELECT 1 FROM hideouts h WHERE h.account_id = hideout_ratings.owner AND h.public = 1)").bind(id, other, pairKey(id, other)),
    d.prepare("UPDATE duel_invites SET state = 'cancelled', answered = ?1 WHERE ((account_id = ?2 AND to_account = ?3) OR (account_id = ?3 AND to_account = ?2)) AND state = 'open' AND NOT EXISTS (SELECT 1 FROM friendships WHERE pair = ?4)").bind(now, id, other, pairKey(id, other)),
  ].filter(Boolean)).catch(async (e) => { // a database without the 1v1's tables (migration 0008): the same without the invitation
    if (!/no such table/i.test(String(e && e.message))) throw e;
    return d.batch([
      d.prepare("DELETE FROM friendships WHERE pair = ? AND state = 'accepted' RETURNING id").bind(pairKey(id, other)),
      d.prepare("DELETE FROM hideout_ratings WHERE ((owner = ?1 AND rater = ?2) OR (owner = ?2 AND rater = ?1)) AND NOT EXISTS (SELECT 1 FROM friendships WHERE pair = ?3) AND NOT EXISTS (SELECT 1 FROM hideouts h WHERE h.account_id = hideout_ratings.owner AND h.public = 1)").bind(id, other, pairKey(id, other)),
    ]);
  });
  return wrote(res[0]) ? answer(200, { ok: true }) : answer(404, { error: "not_friend" });
}

/** → { avg (one decimal), count, mine (the caller's stars, or null) } for an account's hideout (also gallery.js). */
export async function hideoutRating(d, owner, me) {
  const r = await d.prepare("SELECT COUNT(*) AS n, AVG(stars) AS avg, (SELECT stars FROM hideout_ratings WHERE owner = ?1 AND rater = ?2) AS mine FROM hideout_ratings WHERE owner = ?1").bind(owner, me).first();
  return { avg: r.n ? Math.round(r.avg * 10) / 10 : 0, count: r.n, mine: owner === me ? null : r.mine === null || r.mine === undefined ? null : r.mine };
}

/**
 * GET /api/app/friends/card?codename=<a friend's, or one's own> → { codename, avatar, you, rankings: { story, community, duel },
 * hideout: { rooms, updated } | null, rating: { avg, count, mine } }. rankings: each { rank, …, of } or null (no place yet):
 * story { rank, score, solved, of }, community { rank, stars, puzzles, plays, of }, duel { rank, rating, played, wins, losses, draws, of }.
 * The hideout as its owner last saved it, read only. 400 format; 404 no_account; 403 not_friend.
 */
export async function friendCard(ctx, codename) {
  const no = await refused(ctx);
  if (no) return no;
  const { d, env, id } = ctx;
  if (typeof codename !== "string" || !CODENAME_RE.test(codename)) return answer(400, { error: "format" });
  const other = await findAccount(ctx, codename);
  if (!other) return answer(404, { error: "no_account" });
  if (other !== id && !(await areFriends(d, id, other))) return answer(403, { error: "not_friend" });
  const [who, standing, duel, hideout, rating] = await Promise.all([people(env, [other]), standingOf(d, other), duelStanding(d, other), hideoutFor(d, other), hideoutRating(d, other, id)]);
  return answer(200, { ...who.get(other), you: other === id, rankings: { story: standing.story, community: standing.community, duel }, hideout, rating });
}

/**
 * PUT /api/app/friends/rate { codename, stars: 1-5 } → { ok, rating: { avg, count, mine } }. A friend rates a friend's hideout:
 * one rating per rater, a new one replaces it; never one's own (403 own). The owner's Inbox gets (or updates) a hideout_rated notice.
 * 400 format; 404 no_account; 403 not_friend | own.
 */
export async function rateHideout(ctx, body) {
  const no = await refused(ctx);
  if (no) return no;
  const { d, env, id, now } = ctx;
  if (!body || typeof body.codename !== "string" || !CODENAME_RE.test(body.codename) || !Number.isInteger(body.stars) || body.stars < 1 || body.stars > 5) return answer(400, { error: "format" });
  const owner = await findAccount(ctx, body.codename);
  if (!owner) return answer(404, { error: "no_account" });
  if (owner === id) return answer(403, { error: "own" });
  if (!(await areFriends(d, id, owner))) return answer(403, { error: "not_friend" });
  const me = await getRecord(env, id);
  await d.batch([
    d.prepare("INSERT INTO hideout_ratings (owner, rater, stars, at) VALUES (?, ?, ?, ?) ON CONFLICT (owner, rater) DO UPDATE SET stars = excluded.stars, at = excluded.at").bind(owner, id, body.stars, now),
    ...noticeStatements(d, { to: owner, kind: "hideout_rated", source: id, ref: id, fromName: me.username || "Agent", data: { stars: body.stars }, now }),
  ]);
  return answer(200, { ok: true, rating: await hideoutRating(d, owner, id) });
}
