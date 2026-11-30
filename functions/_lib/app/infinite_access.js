// Who may open Infinite (the author, 2026-11-29; rules in infinite.js's header): a Member or a Golden Member, or an account that has
// finished every Story contract, read from the server's own tables (case_index, solves, entitlements). A module of its own, with no
// imports, so context.js (the snapshot) and infinite.js (the draw) both read it without importing each other.
/** The entitlements that open Infinite by themselves (the memberships; "remove_ads" does not). */
export const INFINITE_MEMBER_KEYS = Object.freeze(["member", "member_gold"]);
const STORY_CASE = "c.active = 1 AND c.mode = 'story'";

/** The statement that reads who may open Infinite (one row: member, total, solved), for `accessOf`. Used alone and in the snapshot's batch. */
export const accessStatement = (d, id) => d.prepare(
  `SELECT EXISTS (SELECT 1 FROM entitlements e WHERE e.account_id = ? AND e.key IN (${INFINITE_MEMBER_KEYS.map((k) => `'${k}'`).join(", ")})) AS member,
     (SELECT COUNT(*) FROM case_index c WHERE ${STORY_CASE}) AS total,
     (SELECT COUNT(*) FROM case_index c WHERE ${STORY_CASE} AND EXISTS (SELECT 1 FROM solves s WHERE s.account_id = ? AND s.case_id = c.case_id)) AS solved`,
).bind(id, id);
/** That row → { open, member, story: { solved, total } }. With no Story case listed, only a membership opens it. */
export function accessOf(row) {
  const member = !!(row && row.member), total = (row && row.total) || 0, solved = (row && row.solved) || 0;
  return { open: member || (total > 0 && solved >= total), member, story: { solved, total } };
}
