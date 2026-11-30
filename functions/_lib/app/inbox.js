/**
 * The Inbox (the author 2026-11-29): one list per account of
 *   author          a message from the author (updates, news, rewards): inbox_broadcasts, written only by the author with the SQL
 *                   `node scripts/inbox-broadcast.mjs` prints. Its reward (coins, hints, one pack) is claimed once, through the
 *                   ledger (reason "inbox", ref the message id), by a signed-in account; the amount is the row's, never the phone's.
 *   friend_request  a friend request waiting for the caller (friendships, friends.js)
 *   duel_invite     an open friendly-match invitation to the caller (duel_invites, duel.js)
 *   hideout_rated   a friend rated the caller's hideout (friends.js rateHideout)
 *   puzzle_rated    someone rated a community puzzle the caller made (functions/api/community/[id]/rate.js → notePuzzleRated)
 * read / unread, mark read, claim, delete. Tables: migration 0017 (inbox, inbox_broadcasts, inbox_marks). Endpoints:
 * functions/api/app/inbox/**. The app's contract: game/audit/full-check-2026-11-29/fix/api-contract.md.
 * An item's id says where it lives: "a:<broadcast>", "f:<friend request>", "d:<invitation>", "n:<notice>". The live kinds (a, f, d)
 * keep the caller's read / deleted / claimed state in inbox_marks; deleting a friend request or an invitation from the Inbox only
 * hides it (it stays open in its own list). No answer carries an account id.
 * Until migration 0017 is applied every call answers 503 schema.
 */
import { getRecord } from "../auth.js";
import { shownAvatar } from "../db.js";
import { snapshot } from "./context.js";
import { dayKey } from "./economy.js";
import { newOp, post, when, wrote } from "./ledger.js";
import { socialReady } from "./friends.js";

export const NOTICES_KEPT = 100, BROADCASTS_SHOWN = 50, MARK_MAX = 100;
const ITEM_RE = /^(a|f|d|n):([A-Za-z0-9_-]{1,64})$/;
const answer = (status, body) => ({ status, body });
const parse = (text, fallback) => { try { const v = JSON.parse(text); return v && typeof v === "object" ? v : fallback; } catch { return fallback; } };
/** A broadcast's text { "<locale>": text } as stored ("en" always there; a plain string is read as English). */
const texts = (raw) => { const v = parse(raw, null); return v && !Array.isArray(v) ? v : { en: String(raw || "") }; };

/**
 * The statements that write (or, for the same `ref`, update and mark unread again) a notice in `to`'s Inbox and keep its newest
 * NOTICES_KEPT. For a caller that checked socialReady. kind: hideout_rated | puzzle_rated. data: { stars, puzzle? }.
 */
export function noticeStatements(d, { to, kind, source, ref, fromName, data, now }) {
  return [
    d.prepare(
      `INSERT INTO inbox (id, account_id, kind, source, ref, from_name, data, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (account_id, kind, ref) DO UPDATE SET from_name = excluded.from_name, data = excluded.data, created = excluded.created, read_at = NULL`,
    ).bind(crypto.randomUUID(), to, kind, source, String(ref).slice(0, 200), String(fromName || "").slice(0, 40), JSON.stringify(data || {}), now),
    d.prepare(`DELETE FROM inbox WHERE account_id = ?1 AND id NOT IN (SELECT id FROM inbox WHERE account_id = ?1 ORDER BY created DESC, id LIMIT ${NOTICES_KEPT})`).bind(to),
  ];
}

/**
 * The app account a site user is (puzzle authors are site users: puzzles.author_id): the same id, or the account a sign-in with
 * that id is linked to (identities, accounts.js linkIdentity: "<provider>:<sub>"). → the account id, or null.
 */
async function appAccountOf(d, siteId) {
  if (typeof siteId !== "string" || !siteId.includes(":")) return null;
  const same = await d.prepare("SELECT id FROM accounts WHERE id = ? AND kind = 'full' AND merged_into IS NULL").bind(siteId).first();
  if (same) return same.id;
  const cut = siteId.indexOf(":");
  const linked = await d.prepare("SELECT i.account_id AS id FROM identities i JOIN accounts a ON a.id = i.account_id AND a.kind = 'full' AND a.merged_into IS NULL WHERE i.provider = ? AND i.sub = ?")
    .bind(siteId.slice(0, cut), siteId.slice(cut + 1)).first().catch(() => null);
  return linked ? linked.id : null;
}

/**
 * Someone rated a community puzzle (PUT /api/community/<id>/rate): its author's Inbox gets a puzzle_rated notice (one per rater
 * and puzzle: a new rating updates it). Never throws and never fails the rating: a database without the app's tables, or an author
 * with no app account, gets nothing.
 */
export async function notePuzzleRated(env, d, { author, rater, puzzleId, title, stars, now = Date.now() }) {
  try {
    if (!author || author === rater || !(await socialReady(d))) return false;
    const to = await appAccountOf(d, author);
    if (!to) return false;
    const from = (await getRecord(env, rater).catch(() => ({}))).username || "Agent";
    await d.batch(noticeStatements(d, { to, kind: "puzzle_rated", source: rater, ref: `${puzzleId}|${rater}`, fromName: from, data: { stars, puzzle: { id: puzzleId, title: String(title || "").slice(0, 80) } }, now }));
    return true;
  } catch (e) {
    console.warn(JSON.stringify({ at: "inbox", error: String((e && e.message) || e).slice(0, 160) }));
    return false;
  }
}

/** The author messages this account may see now (newest first), with its marks. */
function broadcastsQuery(d, { id, now, created }) {
  return d.prepare(
    `SELECT b.*, m.read_at, m.deleted_at, m.claimed_at FROM inbox_broadcasts b LEFT JOIN inbox_marks m ON m.account_id = ? AND m.item = 'a:' || b.id
     WHERE b.active = 1 AND b.created <= ? AND (b.expires IS NULL OR b.expires > ?) AND (b.before IS NULL OR ? < b.before)
     ORDER BY b.created DESC, b.id LIMIT ${BROADCASTS_SHOWN}`,
  ).bind(id, now, now, created);
}
const rewardOf = (b) => (b.reward_coins || b.reward_hints || b.reward_pack
  ? { ...(b.reward_coins ? { coins: b.reward_coins } : {}), ...(b.reward_hints ? { hints: b.reward_hints } : {}), ...(b.reward_pack ? { pack: b.reward_pack } : {}) } : null);

/** Every item of the caller's Inbox, newest first (deleted ones left out). */
async function items(ctx) {
  const { d, env, id, now, account } = ctx, full = account.kind === "full";
  const q = [
    broadcastsQuery(d, { id, now, created: account.created }),
    d.prepare("SELECT * FROM inbox WHERE account_id = ? ORDER BY created DESC, id LIMIT ?").bind(id, NOTICES_KEPT),
    ...(full ? [
      d.prepare(`SELECT f.id, f.requester, f.created, m.read_at, m.deleted_at FROM friendships f JOIN accounts a ON a.id = f.requester AND a.kind = 'full' AND a.banned = 0 AND a.merged_into IS NULL
        LEFT JOIN inbox_marks m ON m.account_id = f.addressee AND m.item = 'f:' || f.id WHERE f.addressee = ? AND f.state = 'pending' ORDER BY f.created DESC LIMIT 100`).bind(id),
    ] : []),
  ];
  const res = await d.batch(q);
  let invites = [];
  if (full) {
    try {
      invites = (await d.prepare(`SELECT i.id, i.account_id, i.from_name, i.created, i.expires, m.read_at, m.deleted_at FROM duel_invites i LEFT JOIN inbox_marks m ON m.account_id = i.to_account AND m.item = 'd:' || i.id
        WHERE i.to_account = ? AND i.state = 'open' AND i.expires > ? ORDER BY i.created DESC LIMIT 50`).bind(id, now).all()).results;
    } catch { invites = []; } // no 1v1 tables (migration 0008)
  }
  const requests = full ? res[2].results.filter((r) => !r.deleted_at) : [];
  const recs = await Promise.all(requests.map((r) => getRecord(env, r.requester).catch(() => ({}))));
  const out = [
    ...res[0].results.filter((b) => !b.deleted_at).map((b) => ({ id: `a:${b.id}`, kind: "author", created: b.created, read: !!b.read_at, title: texts(b.title), body: texts(b.body), reward: rewardOf(b), claimed: !!b.claimed_at })),
    ...requests.map((r, i) => ({ id: `f:${r.id}`, kind: "friend_request", created: r.created, read: !!r.read_at, from: (recs[i] && recs[i].username) || "Agent", avatar: shownAvatar((recs[i] && recs[i].avatar) || "", { avatar: "" }), request: r.id })),
    ...invites.filter((i) => !i.deleted_at).map((i) => ({ id: `d:${i.id}`, kind: "duel_invite", created: i.created, read: !!i.read_at, from: i.from_name || "Agent", invite: i.id, expires: i.expires })),
    ...res[1].results.map((n) => {
      const data = parse(n.data, {});
      return { id: `n:${n.id}`, kind: n.kind, created: n.created, read: !!n.read_at, from: n.from_name || "Agent", stars: data.stars || 0, ...(n.kind === "puzzle_rated" && data.puzzle ? { puzzle: data.puzzle } : {}) };
    }),
  ];
  return out.sort((x, y) => y.created - x.created || (x.id < y.id ? -1 : 1));
}

async function refused(ctx) {
  return (await socialReady(ctx.d)) ? null : answer(503, { error: "schema" });
}

/**
 * GET /api/app/inbox → { items: [...], unread }. Each item: { id, kind, created, read } and, by kind:
 *   author { title: { "<locale>": text }, body: { … }, reward: { coins?, hints?, pack? } | null, claimed }
 *   friend_request { from, avatar, request (the id for POST /api/app/friends/respond) }
 *   duel_invite { from, invite (the id for POST /api/app/duel/queue { invite } and /duel/invites/respond), expires }
 *   hideout_rated { from, stars }    puzzle_rated { from, stars, puzzle: { id, title } }
 * A guest sees the author's messages only.
 */
export async function listInbox(ctx) {
  const no = await refused(ctx);
  if (no) return no;
  const list = await items(ctx);
  return answer(200, { items: list, unread: list.filter((i) => !i.read).length });
}

/** The statement that sets a mark column of a live item (a, f, d) for the caller. */
const markStatement = (d, id, item, column, now) => d.prepare(
  `INSERT INTO inbox_marks (account_id, item, ${column}) VALUES (?, ?, ?) ON CONFLICT (account_id, item) DO UPDATE SET ${column} = COALESCE(inbox_marks.${column}, excluded.${column})`,
).bind(id, item, now);

/** → the caller's item of that id, from its current list, or null. */
async function own(ctx, itemId) {
  if (typeof itemId !== "string" || !ITEM_RE.test(itemId)) return null;
  return (await items(ctx)).find((i) => i.id === itemId) || null;
}

/**
 * POST /api/app/inbox/read { ids: ["…"] } | { all: true } → { ok, unread }. Marks items read (an id that is not in the caller's
 * list is ignored). 400 format (no ids, more than MARK_MAX, or one that is no item id).
 */
export async function readInbox(ctx, body) {
  const no = await refused(ctx);
  if (no) return no;
  const { d, id, now } = ctx;
  const all = !!(body && body.all === true);
  const ids = all ? null : body && Array.isArray(body.ids) && body.ids.length && body.ids.length <= MARK_MAX && body.ids.every((x) => typeof x === "string" && ITEM_RE.test(x)) ? body.ids : null;
  if (!all && !ids) return answer(400, { error: "format" });
  const list = await items(ctx), want = all ? list.filter((i) => !i.read) : list.filter((i) => ids.includes(i.id) && !i.read);
  const stmts = want.map((i) => (i.id.startsWith("n:")
    ? d.prepare("UPDATE inbox SET read_at = ? WHERE id = ? AND account_id = ? AND read_at IS NULL").bind(now, i.id.slice(2), id)
    : markStatement(d, id, i.id, "read_at", now)));
  if (stmts.length) await d.batch(stmts);
  return answer(200, { ok: true, unread: list.filter((i) => !i.read).length - want.length });
}

/** POST /api/app/inbox/delete { id } → { ok }. Takes the item off the caller's list. 400 format; 404 no_item. */
export async function deleteInbox(ctx, body) {
  const no = await refused(ctx);
  if (no) return no;
  const { d, id, now } = ctx;
  const item = await own(ctx, body && body.id);
  if (!item) return answer(body && typeof body.id === "string" && ITEM_RE.test(body.id) ? 404 : 400, { error: body && typeof body.id === "string" && ITEM_RE.test(body.id) ? "no_item" : "format" });
  await (item.id.startsWith("n:") ? d.prepare("DELETE FROM inbox WHERE id = ? AND account_id = ?").bind(item.id.slice(2), id) : markStatement(d, id, item.id, "deleted_at", now)).run();
  return answer(200, { ok: true });
}

/**
 * POST /api/app/inbox/claim { id: "a:<message>" } → { ok, reward: { coins?, hints?, pack? }, state } (state: the wallet snapshot).
 * Once per account and message, signed-in accounts only. The amounts are the message's row; nothing in the request counts.
 * 400 format; 403 signin_required (a guest); 404 no_item; 409 no_reward | claimed | reward_unavailable (its pack is not sold any more).
 */
export async function claimInbox(ctx, body) {
  const no = await refused(ctx);
  if (no) return no;
  const { d, id, now, tz } = ctx;
  if (!body || typeof body.id !== "string" || !/^a:[A-Za-z0-9_-]{1,64}$/.test(body.id)) return answer(400, { error: "format" });
  if (ctx.account.kind !== "full") return answer(403, { error: "signin_required" });
  const item = await own(ctx, body.id);
  if (!item) return answer(404, { error: "no_item" });
  if (!item.reward) return answer(409, { error: "no_reward" });
  if (item.claimed) return answer(409, { error: "claimed" });
  const bid = body.id.slice(2), b = await d.prepare("SELECT * FROM inbox_broadcasts WHERE id = ?").bind(bid).first();
  if (b.reward_pack && !(await d.prepare("SELECT 1 AS x FROM items WHERE id = ? AND kind = 'pack'").bind(b.reward_pack).first())) return answer(409, { error: "reward_unavailable" });
  const op = newOp(), mine = when.gate("inbox_marks", op), day = dayKey(now, tz);
  const stmts = [
    d.prepare(
      `INSERT INTO inbox_marks (account_id, item, read_at, claimed_at, op) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (account_id, item) DO UPDATE SET claimed_at = excluded.claimed_at, op = excluded.op, read_at = COALESCE(inbox_marks.read_at, excluded.read_at)
       WHERE inbox_marks.claimed_at IS NULL RETURNING item`,
    ).bind(id, body.id, now, now, op),
  ];
  if (b.reward_coins > 0) stmts.push(...post(d, { id: newOp(), account: id, delta: b.reward_coins, reason: "inbox", ref: bid, day, at: now, meta: { message: bid }, guards: [mine] }));
  if (b.reward_hints > 0) stmts.push(...post(d, { id: newOp(), account: id, currency: "hint", delta: b.reward_hints, reason: "inbox", ref: bid, day, at: now, meta: { message: bid }, guards: [mine] }));
  if (b.reward_pack) {
    stmts.push(d.prepare(`INSERT INTO inventory (account_id, item_id, qty, first_at) SELECT ?, ?, 1, ? WHERE ${mine.sql} ON CONFLICT (account_id, item_id, tier) DO UPDATE SET qty = qty + 1`)
      .bind(id, b.reward_pack, now, ...mine.binds));
  }
  const res = await d.batch(stmts);
  if (!wrote(res[0])) return answer(409, { error: "claimed" });
  return answer(200, { ok: true, reward: item.reward, state: await snapshot(ctx) });
}
