/**
 * The app's accounts (architecture 4.1 and 5): guest accounts, sign-in, the phone's bearer token and its device, linked
 * sign-ins, and what happens to a guest's things when the player signs in. Endpoints: functions/api/app/auth/**.
 *
 * TOKENS. A session is a sealed token { id, aud: "app", dev } that lasts 30 days. The phone renews it (POST /auth/refresh) while
 * its device row stands; a token may be renewed up to a year after it ran out, so a guest who comes back after two months
 * still has their account (a guest has no other way in). Signing out revokes the device: every token that names it is dead.
 * A phone that signs in keeps its device, which then belongs to the new account: the tokens it held before stop working.
 *
 * WHICH ACCOUNT. A sign-in (provider, sub) is the account "<provider>:<sub>", exactly as on the website, unless a row of
 * `identities` says that sign-in was linked to another account.
 *
 * A GUEST WHO SIGNS IN keeps what they have (mergeGuest). Two cases, because a guest account costs nothing to make and the
 * economy rests on every source paying once per account:
 *   moved    the account signed in to has nothing of its own in the app yet (the usual case: a new player who played first and
 *            signed in later, an account that only ever used the website). It takes EVERYTHING: coins and hints (a `merge`
 *            ledger line on each side), cards and packs, contracts, quests, the streak, the day's hints. It becomes the guest
 *            under another name, so everything that paid once has still paid once.
 *   solves   the account already has its own history. Moving a second wallet in would pay it twice for what pays once (a new
 *            guest could collect the first Daily Reward, a Silver Pack, and hand it over, again and again). So only the
 *            contracts the guest closed that the account had not are added, each paid once at what the server paid the guest.
 *            The guest's coins, hints and cards stay behind: the sign-in answers 409 "guest_progress" with what would be left,
 *            and goes ahead only when the phone sends it again with leaveGuest: true (the player said yes).
 * Either way the guest account is closed (accounts.merged_into) and can never merge again (a trigger sees to it).
 *
 * A PLAY GAMES ACCOUNT WITH NO CODENAME is merged the same way (section 5, "Linking and merging"; migration 0009 lets the
 * trigger take it): Play Games signs the phone in at launch, so "pgs:<playerId>" is often an account the player never chose.
 * It is absorbed (`absorbable`: no codename, ranking row, community puzzle, purchase or linked sign-in) when it is linked to
 * another account (/auth/link), or when the phone signed in to it signs in to another account that has no Play Games sign-in
 * yet; either way the Play Games sign-in is then linked to that account, so the next launch opens it. Two accounts that are
 * not guests or such Play Games accounts are never merged: /auth/link answers 409 account_exists.
 *
 * ONE-TIME PROOFS. A Play Games code and a GitHub handoff code are spent by one exchange; when their sign-in or link answers
 * 409 (guest_progress, account_exists, linked_elsewhere) the answer carries a `resume` ticket (handoff.js) that stands in for
 * the proof for 10 minutes, from the same account's token only.
 */
import { sessionAlive, getRecord, getProgress, deleteRecord, getCodename } from "../auth.js";
import { readBody, seenStatement } from "../db.js";
import { limit } from "../ratelimit.js";
import { postFrom, when, wrote, newOp, openWallet } from "./ledger.js";
import { sealAppToken, readBearer, openAccount, banKey, APP_TOKEN_SEC } from "./context.js";
import { verifyIdentity, IDENTITY_FAIL } from "./identity.js";
import { ONE_TIME, sealResume, openResume } from "./handoff.js";
import { CLIENT_ID_RE, SOCIAL_NETWORKS, clampTz, dayKey } from "./economy.js";

/** A token that ran out no longer ago than this can still be renewed, or name the guest who is signing in. */
export const TOKEN_GRACE_SEC = 365 * 86400;

const cleanInstall = (v) => (typeof v === "string" && CLIENT_ID_RE.test(v) ? v : "");
const cleanVersion = (v) => (typeof v === "string" && /^[0-9A-Za-z .+_()-]{1,40}$/.test(v) ? v : "");
const providerOf = (id) => id.slice(0, id.indexOf(":"));

/** What the phone keeps after a sign-in: the token, when it runs out, who it is. `account.name` is the account's codename ("" = none; never
 *  for a guest): the app's contract (app/src/net/session.js adoptSession) needs it to show a codename set on the website and to move the
 *  phone's only to an account that has none. Missing until 2026-12-08, so the app asked a website player for a codename again.
 *  (`name` here is the provider's display name, sealed in the token: not the codename.) */
async function session(env, { id, kind, provider, name = "", avatar = "", device }) {
  return {
    token: await sealAppToken(env, { id, dev: device, provider, name, avatar }),
    expires: Date.now() + APP_TOKEN_SEC * 1000,
    account: { id, kind, provider, ...(kind === "guest" ? {} : { name: await getCodename(env, id) }) },
    device,
  };
}

const deviceRow = (d, { id, account, installId, appVersion, now }) =>
  d.prepare("INSERT INTO devices (id, account_id, install_id, app_version, created, last_seen) VALUES (?, ?, ?, ?, ?, ?)").bind(id, account, installId, appVersion, now, now);

/* ───────────── guests ───────────── */
/**
 * POST /api/app/auth/guest { installId?, appVersion?, tz? } → a new guest account, its device and its token.
 * The year of birth never reaches the server (privacy policy: it stays on the phone, app/src/store/age.js): a body that names one is
 * not read, and accounts.birth_year (migration 0001) is never written.
 * Limited per client address (cfg.guests_per_address_hour: mobile networks put many phones behind one address) and per install.
 * A guest account is worth nothing by itself: see the top of the file for what it can bring to a sign-in.
 */
export async function createGuest(door, request, body) {
  const { d, env, cfg, now } = door;
  const installId = cleanInstall(body.installId);
  const blocked = (await limit(env, request, "app-guest", { max: cfg.guests_per_address_hour, windowSec: 3600 }))
    || (installId ? await limit(env, request, "app-guest-install", { max: 5, windowSec: 86400, id: installId }) : null);
  if (blocked) return { response: blocked };
  const id = `guest:${crypto.randomUUID()}`, device = crypto.randomUUID();
  await d.batch([
    d.prepare("INSERT INTO accounts (id, kind, created, tz_offset) VALUES (?, 'guest', ?, ?)").bind(id, now, clampTz(body.tz)),
    openWallet(d, id),
    deviceRow(d, { id: device, account: id, installId, appVersion: cleanVersion(body.appVersion), now }),
    seenStatement(d, id, now), // the 12 months without a visit start here (functions/_lib/retention.js)
  ]);
  return { status: 200, body: await session(env, { id, kind: "guest", provider: "guest", device }) };
}

/* ───────────── a guest signs in ───────────── */
// what makes an account "not new to the app": a row of its own in any of these…
const HISTORY = ["ledger", "solves", "inventory", "entitlements", "hint_uses", "pack_opens", "card_merges", "ad_rewards", "shop_refreshes", "purchases", "social_visits"];
// …or a streak that started, or a quest that moved. (Quests it was only dealt, an empty streak row and unpaid ad tickets are not history.)
const FRESH_SQL = `(${[
  ...HISTORY.map((table) => `NOT EXISTS (SELECT 1 FROM ${table} WHERE account_id = ?)`),
  "NOT EXISTS (SELECT 1 FROM streaks WHERE account_id = ? AND last_date <> '')",
  "NOT EXISTS (SELECT 1 FROM quest_state WHERE account_id = ? AND (progress > 0 OR claimed_at IS NOT NULL OR replaced_at IS NOT NULL))",
].join(" AND ")})`;
const freshBinds = (id) => Array(HISTORY.length + 2).fill(id);
// everything of a guest that is keyed by its account and is not the wallet or the ledger (those move by ledger lines)
const MOVED = ["inventory", "entitlements", "solves", "quest_state", "streaks", "social_visits", "hint_uses", "pack_opens", "card_merges", "shop_refreshes", "ad_tickets", "ad_rewards", "purchases", "flags"];
// …and those of the later migrations, moved only once they exist (0005 hideouts and their rooms, 0006 achievements, 0010 the
// Infinite boards served and drawn, 0018 the hideout reports it made). The account, new to the app, can have no achievement of its
// own and at most a starter-only room 1: the guest's replace them (an Infinite draw it made without a solve goes too: its ad ticket
// did as well). KEEP_TARGET: the account's own rows stay and the guest's join them (a guest cannot report a hideout, so it has none;
// one the account reported too stays the account's).
const MOVED_LATER = ["hideouts", "hideout_rooms", "achievements", "infinite_served", "infinite_draws", "hideout_reports"];
const KEEP_TARGET = new Set(["hideout_reports"]);

/**
 * Which accounts a closing statement may close: a guest, or (absorb) a Play Games account that still has nothing that makes it
 * a full account of its own (checked again here, in the batch that closes it), merging into an account that has no Play Games
 * sign-in yet; its Play Games sign-in is then linked to that account (absorbLink, in the same batch).
 */
const closable = (absorb, guest, target) => (absorb
  ? {
    sql: `kind = 'full' AND id LIKE 'pgs:%' AND ? NOT LIKE 'pgs:%' AND NOT EXISTS (SELECT 1 FROM purchases WHERE account_id = ?)
      AND NOT EXISTS (SELECT 1 FROM identities WHERE account_id = ? OR (provider = 'pgs' AND sub = ?) OR (account_id = ? AND provider = 'pgs'))`,
    binds: [target, guest, guest, guest.slice(4), target],
  }
  : { sql: "kind = 'guest'", binds: [] });
const absorbLink = (d, { guest, target, op, now }) => {
  const mine = when.gate("accounts", op, "merge_op");
  return d.prepare(`INSERT INTO identities (provider, sub, account_id, linked_at) SELECT 'pgs', ?, ?, ? WHERE ${mine.sql}`).bind(guest.slice(4), target, now, ...mine.binds);
};

/** "moved": the statements that make `target` (new to the app) what `guest` was. All of them hang on the first one. */
function moveStatements(d, { guest, target, op, day, now, later = [], absorb = false }) {
  const mine = when.gate("accounts", op, "merge_op");
  const may = closable(absorb, guest, target);
  const tied = (sql, ...binds) => d.prepare(`${sql} AND ${mine.sql}`).bind(...binds, ...mine.binds);
  const out = { coin: newOp(), hint: newOp() }; // the guest's two closing lines
  const line = (id, account, currency, sql, binds, reason, ref, other) => postFrom(d, { id, account, currency, amount: { sql, binds }, reason, ref, day, at: now, meta: other, guards: [mine] });
  return [
    d.prepare(`UPDATE accounts SET merged_into = ?, merge_op = ?, merge_how = 'moved', merged_at = ? WHERE id = ? AND ${may.sql} AND merged_into IS NULL AND banned = 0 AND ${FRESH_SQL} RETURNING id`)
      .bind(target, op, now, guest, ...may.binds, ...freshBinds(target)),
    ...(absorb ? [absorbLink(d, { guest, target, op, now })] : []),
    // what the account was dealt while it was empty makes room for the guest's
    ...["quest_state", "streaks", "ad_tickets"].map((table) => tied(`DELETE FROM ${table} WHERE account_id = ?`, target)),
    ...MOVED.map((table) => tied(`UPDATE ${table} SET account_id = ? WHERE account_id = ?`, target, guest)),
    ...later.flatMap((table) => (KEEP_TARGET.has(table)
      ? [tied(`UPDATE OR IGNORE ${table} SET account_id = ? WHERE account_id = ?`, target, guest)]
      : [tied(`DELETE FROM ${table} WHERE account_id = ?`, target), tied(`UPDATE ${table} SET account_id = ? WHERE account_id = ?`, target, guest)])),
    tied(
      `UPDATE accounts SET tz_offset = (SELECT tz_offset FROM accounts WHERE id = ?), last_sync = MAX(last_sync, (SELECT last_sync FROM accounts WHERE id = ?)) WHERE id = ?`,
      guest, guest, target),
    // the wallet: the guest's balance goes to zero…
    ...line(out.coin, guest, "coin", "-(SELECT coins FROM wallets WHERE account_id = ?)", [guest], "merge", target, { to: target }),
    ...line(out.hint, guest, "hint", "-(SELECT hints FROM wallets WHERE account_id = ?)", [guest], "merge", target, { to: target }),
    // …and arrives in the account. A social visit's reward is paid once per account by its ledger key alone, so those lines
    // arrive under their own key (the account cannot collect them again); the rest is one `merge` line, less than zero when
    // the guest had already spent them.
    ...SOCIAL_NETWORKS.flatMap((network) => line(newOp(), target, "coin", "(SELECT delta FROM ledger WHERE account_id = ? AND currency = 'coin' AND reason = 'social' AND ref = ?)", [guest, network], "social", network, { from: guest })),
    ...line(newOp(), target, "coin", "-COALESCE((SELECT delta FROM ledger WHERE id = ?), 0) - (SELECT COALESCE(SUM(delta), 0) FROM ledger WHERE account_id = ? AND currency = 'coin' AND reason = 'social')", [out.coin, target], "merge", guest, { from: guest }),
    ...line(newOp(), target, "hint", "-(SELECT delta FROM ledger WHERE id = ?)", [out.hint], "merge", guest, { from: guest }),
  ];
}

/** "solves": the contracts the guest closed and `target` had not, each paid once at what the server paid the guest. */
function solveStatements(d, { guest, target, op, day, now, absorb = false }) {
  const mine = when.gate("accounts", op, "merge_op");
  const may = closable(absorb, guest, target);
  return [
    d.prepare(`UPDATE accounts SET merged_into = ?, merge_op = ?, merge_how = 'solves', merged_at = ? WHERE id = ? AND ${may.sql} AND merged_into IS NULL AND banned = 0 AND NOT ${FRESH_SQL} RETURNING id`)
      .bind(target, op, now, guest, ...may.binds, ...freshBinds(target)),
    ...(absorb ? [absorbLink(d, { guest, target, op, now })] : []),
    d.prepare(
      `INSERT INTO solves (account_id, case_id, mode, difficulty, seconds, hints, device_at, at, day, paid, flagged, op)
       SELECT ?, s.case_id, s.mode, s.difficulty, s.seconds, s.hints, s.device_at, s.at, s.day, s.paid, s.flagged, ? FROM solves s
       WHERE s.account_id = ? AND ${mine.sql} ON CONFLICT (account_id, case_id) DO NOTHING`,
    ).bind(target, op, guest, ...mine.binds),
    ...postFrom(d, { id: newOp(), account: target, amount: { sql: "(SELECT SUM(paid) FROM solves WHERE account_id = ? AND op = ?)", binds: [target, op] }, reason: "merge", ref: guest, day, at: now, meta: { from: guest, how: "solves" }, guards: [mine] }),
    d.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(paid), 0) AS coins FROM solves WHERE account_id = ? AND op = ?").bind(target, op),
  ];
}

/**
 * The guest account `guest` signs in as `target` (see the top of the file). `leave`: the player agreed to leave behind what a
 * "solves" merge does not take. The choice between the two cases is made by the database inside the batch that closes the guest.
 * `absorb`: `guest` is a Play Games account (`absorbable`), not a guest; its Play Games sign-in is linked to `target` with it.
 * → { result: "moved", coins, hints } | { result: "solves", solves, coins, left: { coins, hints, items } }
 *   | { result: "confirm", guest: { coins, hints, items } } (nothing changed) | { result: "already" } (it had become this account before)
 *   | { result: "none" } (not a guest that can merge) | { result: "busy" }
 */
export async function mergeGuest(d, { guest, target, leave = false, now, absorb = false }) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const pre = await d.batch([
      d.prepare("SELECT a.kind, a.merged_into, a.banned, a.tz_offset, COALESCE(w.coins, 0) AS coins, COALESCE(w.hints, 0) AS hints FROM accounts a LEFT JOIN wallets w ON w.account_id = a.id WHERE a.id = ?").bind(guest),
      d.prepare("SELECT COALESCE(SUM(qty), 0) AS n FROM inventory WHERE account_id = ?").bind(guest),
      d.prepare(`SELECT ${FRESH_SQL} AS fresh`).bind(...freshBinds(target)),
      d.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${MOVED_LATER.map(() => "?").join(", ")})`).bind(...MOVED_LATER),
    ]);
    const g = pre[0].results[0];
    if (!g || g.kind !== (absorb ? "full" : "guest") || guest === target) return { result: "none" };
    if (g.merged_into) return { result: g.merged_into === target ? "already" : "none" };
    if (g.banned) return { result: "none" };
    const has = { coins: g.coins, hints: g.hints, items: pre[1].results[0].n };
    const op = newOp(), day = dayKey(now, g.tz_offset);
    if (pre[2].results[0].fresh) {
      const res = await d.batch(moveStatements(d, { guest, target, op, day, now, later: pre[3].results.map((t) => t.name), absorb }));
      if (!wrote(res[0])) continue; // the guest merged meanwhile, or the account stopped being new: look again
      const lines = (await d.prepare("SELECT currency, delta FROM ledger WHERE account_id = ? AND reason = 'merge' AND ref = ?").bind(guest, target).all()).results;
      const moved = (currency) => -(lines.find((l) => l.currency === currency) || { delta: 0 }).delta;
      return { result: "moved", coins: moved("coin"), hints: moved("hint") };
    }
    if (!leave && (has.coins > 0 || has.hints > 0 || has.items > 0)) return { result: "confirm", guest: has };
    const res = await d.batch(solveStatements(d, { guest, target, op, day, now, absorb }));
    if (!wrote(res[0])) continue;
    const added = res[res.length - 1].results[0];
    return { result: "solves", solves: added.n, coins: added.coins, left: has };
  }
  return { result: "busy" };
}

/**
 * → true when the account `id` is a Play Games account a link or sign-in may absorb (top of the file): open, not banned, no
 * codename, no ranking row, no community puzzle, no purchase (money is never left in a closed account), and migration 0009
 * applied (its trigger is what lets a Play Games account merge). Its avatar and saved progress do not count: the phone keeps
 * its boards and sync.js merges them into the account it becomes.
 */
async function absorbable(env, d, id) {
  if (!id.startsWith("pgs:")) return false;
  const r = await d.prepare(
    `SELECT (SELECT kind FROM accounts WHERE id = ?1 AND merged_into IS NULL AND banned = 0) AS kind,
       EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_signin_codes') AS v9,
       (EXISTS (SELECT 1 FROM players WHERE id = ?1) OR EXISTS (SELECT 1 FROM puzzles WHERE author_id = ?1)) AS site,
       EXISTS (SELECT 1 FROM purchases WHERE account_id = ?1) AS paid`,
  ).bind(id).first();
  if (!r || r.kind !== "full" || !r.v9 || r.site || r.paid) return false;
  return !(await getRecord(env, id)).username;
}

/** What an absorbed Play Games account kept on the website's side (no codename: only an avatar or saved progress) goes. */
const dropAbsorbed = async (env, merge, id) => { if (["moved", "solves"].includes(merge.result)) await deleteRecord(env, id); };

/* ───────────── sign-in ───────────── */
/**
 * `who` (identity.js) signs in on this phone → { status, body: { token, expires, account, device, merge } }.
 * The request may carry the phone's current token: a guest's is merged into the account (mergeGuest); the device goes on as
 * the account's. Sent twice (the answer was lost), the second call finds the guest already merged and only signs in.
 * body.leaveGuest: see mergeGuest. body.installId, body.appVersion: for a phone that has no device row yet.
 */
export async function signIn(door, request, who, body) {
  const { d, env, now } = door;
  const prior = await readBearer(request, env, TOKEN_GRACE_SEC);
  const linked = await d.prepare("SELECT account_id FROM identities WHERE provider = ? AND sub = ?").bind(who.provider, who.sub).first();
  const target = linked ? linked.account_id : `${who.provider}:${who.sub}`;
  const pre = await d.batch([
    openAccount(d, target, "full", now, await banKey(target)), // banned from its first moment if this sign-in's deleted account was (kept_bans)
    openWallet(d, target),
    d.prepare("SELECT id, kind, banned, merged_into FROM accounts WHERE id IN (?, ?)").bind(target, prior ? prior.id : target),
    d.prepare("SELECT account_id, revoked_at FROM devices WHERE id = ?").bind(prior ? prior.dev : ""),
  ]);
  const row = (id) => pre[2].results.find((a) => a.id === id);
  const account = row(target);
  if (account.banned) return { status: 403, body: { error: "banned" } };
  if (account.kind !== "full" || account.merged_into) return { status: 409, body: { error: "account" } };
  // the phone's own session, if it is still what its token says: the account not deleted since, the device not signed out and
  // still that account's (or this one's already: the same sign-in, sent again)
  const device = pre[3].results[0];
  const mine = !!prior && (await sessionAlive(env, prior)) && (!prior.dev || (!!device && !device.revoked_at && [prior.id, target].includes(device.account_id)));
  const from = mine && prior.id !== target ? row(prior.id) : null;
  let merge = { result: "none" };
  // a guest comes along; so does a Play Games account with no codename, when the account has no Play Games sign-in of its own
  const absorb = !!from && from.kind === "full" && !from.merged_into && (await absorbable(env, d, from.id)) && !(await signIns(d, target)).includes("pgs");
  if (from && (from.kind === "guest" || absorb)) {
    merge = await mergeGuest(d, { guest: from.id, target, leave: body.leaveGuest === true, now, absorb });
    if (merge.result === "confirm") return { status: 409, body: { error: "guest_progress", guest: merge.guest } };
    if (merge.result === "busy") return { status: 503, body: { error: "busy" } };
    if (absorb) await dropAbsorbed(env, merge, from.id);
  }
  const appVersion = cleanVersion(body.appVersion);
  let dev = "";
  if (mine && prior.dev) {
    const kept = await d.prepare(
      "UPDATE devices SET account_id = ?, last_seen = ?, app_version = CASE WHEN ? <> '' THEN ? ELSE app_version END WHERE id = ? AND revoked_at IS NULL AND account_id IN (?, ?) RETURNING id",
    ).bind(target, now, appVersion, appVersion, prior.dev, prior.id, target).first();
    if (kept) dev = prior.dev;
  }
  if (!dev) {
    dev = crypto.randomUUID();
    await deviceRow(d, { id: dev, account: target, installId: cleanInstall(body.installId), appVersion, now }).run();
  }
  await seenStatement(d, target, now).run();
  return { status: 200, body: { ...(await session(env, { id: target, kind: "full", provider: who.provider, name: who.name, avatar: who.avatar, device: dev })), merge } };
}

/**
 * → who the request proves to be for `provider`: the provider's own proof (identity.js), or `body.resume`, a ticket an earlier
 * 409 of the same account gave for a one-time proof (handoff.js). The ticket only works with the bearer token of that account.
 */
export async function proveIdentity(env, request, provider, body) {
  if (body.resume === undefined) return verifyIdentity(env, request, provider, body);
  const s = await readBearer(request, env, TOKEN_GRACE_SEC);
  return (await openResume(env, body.resume, provider, s && s.id)) || { ok: false, error: "invalid" };
}

/** A failed proof → its answer. */
export const proofFailure = (who) => ({ status: IDENTITY_FAIL[who.error], body: { error: who.error === "unconfigured" ? "signin_unavailable" : who.error } });

const RESUMABLE = ["guest_progress", "account_exists", "linked_elsewhere"];
/** A 409 that the player may answer later, for a one-time proof: + `resume`, for account `by` (the token that asked). */
export async function withResume(env, who, by, out) {
  if (out.status !== 409 || !(ONE_TIME.has(who.provider) || who.oneTime) || !RESUMABLE.includes(out.body.error) || !by) return out;
  return { ...out, body: { ...out.body, resume: await sealResume(env, who, by) } };
}

/** The whole of a sign-in endpoint after its door: read the body, check the proof, sign in. → Response-ready { status, body }. */
export async function signInRequest(door, request, provider) {
  const body = await readBody(request, 8192);
  if (!body) return { status: 400, body: { error: "format" } };
  const who = await proveIdentity(door.env, request, provider, body);
  if (!who.ok) return proofFailure(who);
  const out = await signIn(door, request, who, body);
  const prior = out.status === 409 ? await readBearer(request, door.env, TOKEN_GRACE_SEC) : null;
  return withResume(door.env, who, prior && prior.id, out);
}

/* ───────────── renewal, sign-out ───────────── */
/** POST /api/app/auth/refresh { appVersion? } → a new token for the same account and device. */
export async function refresh(door, request, body) {
  const { d, env, now } = door;
  const s = await readBearer(request, env, TOKEN_GRACE_SEC);
  if (!s || !(await sessionAlive(env, s))) return { status: 401, body: { error: "auth" } };
  const blocked = await limit(env, request, "app-refresh", { max: 30, windowSec: 3600, id: s.id });
  if (blocked) return { response: blocked };
  const appVersion = cleanVersion(body.appVersion);
  const res = await d.batch([
    d.prepare("SELECT kind, banned, merged_into FROM accounts WHERE id = ?").bind(s.id),
    d.prepare("UPDATE devices SET last_seen = ?, app_version = CASE WHEN ? <> '' THEN ? ELSE app_version END WHERE id = ? AND account_id = ? AND revoked_at IS NULL RETURNING id")
      .bind(now, appVersion, appVersion, s.dev, s.id),
  ]);
  const account = res[0].results[0];
  if (!account) return { status: 401, body: { error: "auth" } };
  if (account.banned) return { status: 403, body: { error: "banned" } };
  if (account.merged_into) return { status: 409, body: { error: "merged", into: account.merged_into } };
  if (s.dev && !wrote(res[1])) return { status: 401, body: { error: "revoked" } };
  return { status: 200, body: await session(env, { id: s.id, kind: account.kind, provider: s.provider || providerOf(s.id), name: s.name, avatar: s.avatar, device: s.dev }) };
}

/** POST /api/app/auth/logout: the phone signs out. Its device is revoked: no token that names it works again. */
export async function signOut(ctx) {
  if (ctx.dev) await ctx.d.prepare("UPDATE devices SET revoked_at = ?, fcm_token = '' WHERE id = ? AND account_id = ? AND revoked_at IS NULL").bind(ctx.now, ctx.dev, ctx.id).run();
  return { status: 200, body: { ok: true } };
}

/** POST /api/app/devices { fcmToken?, appVersion? }: the phone's push token and version, on its own device row. */
export async function noteDevice(ctx, body) {
  if (!ctx.dev) return { status: 409, body: { error: "no_device" } };
  const fcm = body.fcmToken;
  if (fcm !== undefined && (typeof fcm !== "string" || fcm.length > 4096 || !/^[A-Za-z0-9_:.-]*$/.test(fcm))) return { status: 400, body: { error: "format" } };
  const appVersion = cleanVersion(body.appVersion);
  const binds = [fcm === undefined ? 0 : 1, fcm || "", appVersion, appVersion, ctx.now, ctx.dev, ctx.id];
  try { // migration 0013 added fcm_at (when the token was handed in) and push_fail (failed sends in a row: a new token starts clean)
    await ctx.d.prepare("UPDATE devices SET fcm_token = CASE WHEN ?1 THEN ?2 ELSE fcm_token END, fcm_at = CASE WHEN ?1 THEN ?5 ELSE fcm_at END, push_fail = CASE WHEN ?1 THEN 0 ELSE push_fail END, app_version = CASE WHEN ?3 <> '' THEN ?4 ELSE app_version END, last_seen = ?5 WHERE id = ?6 AND account_id = ?7")
      .bind(...binds).run();
  } catch (e) {
    if (!/no such column/i.test(String((e && e.message) || e))) throw e;
    await ctx.d.prepare("UPDATE devices SET fcm_token = CASE WHEN ? THEN ? ELSE fcm_token END, app_version = CASE WHEN ? <> '' THEN ? ELSE app_version END, last_seen = ? WHERE id = ? AND account_id = ?").bind(...binds).run();
  }
  return { status: 200, body: { ok: true } };
}

/* ───────────── linked sign-ins ───────────── */
/** → the providers an account can be signed in to with: its own, and the ones linked to it. */
export async function signIns(d, id) {
  const linked = (await d.prepare("SELECT provider FROM identities WHERE account_id = ? ORDER BY linked_at").bind(id).all()).results.map((r) => r.provider);
  return id.startsWith("guest:") ? linked : [providerOf(id), ...linked];
}

/** → true when "<provider>:<sub>" is somebody's account already: in the app, or on the website (a codename, an avatar, saved progress, a ranking row, a puzzle). */
async function hasAccount(env, d, own) {
  const row = await d.prepare(
    "SELECT (EXISTS (SELECT 1 FROM accounts WHERE id = ?) OR EXISTS (SELECT 1 FROM players WHERE id = ?) OR EXISTS (SELECT 1 FROM puzzles WHERE author_id = ?)) AS x",
  ).bind(own, own, own).first();
  if (row.x) return true;
  const rec = await getRecord(env, own);
  return !!(rec.username || rec.avatar || rec.since || (await getProgress(env, own)));
}

/**
 * POST /api/app/auth/link: a signed-in account adds a second sign-in (Profile > Linked accounts). From then on that sign-in
 * opens THIS account in the app (architecture 5, "Linking and merging"). One sign-in per provider. Allowed when that sign-in
 *   - has no account of its own, in the app or on the website: it is linked;
 *   - has only a Play Games account with no codename (`absorbable`): that account is merged into this one, as a guest's is
 *     (`moved` or `solves`; 409 guest_progress first when something would stay behind, then again with leaveGuest: true).
 * Two full accounts are never merged: 409 account_exists (the app says that sign-in already has its own file and offers to
 * switch to it: POST /auth/<provider> with the same proof, or the `resume` ticket a one-time proof's 409 carries).
 * → 200 { ok, signIns, merge? } | 409 guest | account_exists | linked_elsewhere | provider_linked | guest_progress | busy
 */
export async function linkIdentity(ctx, who, body = {}) {
  const { d, id, now, env } = ctx;
  if (ctx.account.kind !== "full") return { status: 409, body: { error: "guest" } }; // a guest signs in instead: POST /auth/<provider>
  const own = `${who.provider}:${who.sub}`;
  const done = async (extra = {}) => ({ status: 200, body: { ok: true, ...extra, signIns: await signIns(d, id) } });
  if (own === id) return done({ duplicate: true });
  const row = await d.prepare("SELECT account_id FROM identities WHERE provider = ? AND sub = ?").bind(who.provider, who.sub).first();
  if (row) return row.account_id === id ? done({ duplicate: true }) : { status: 409, body: { error: "linked_elsewhere" } };
  if ((await signIns(d, id)).includes(who.provider)) return { status: 409, body: { error: "provider_linked" } };
  if (await hasAccount(env, d, own)) {
    if (!(await absorbable(env, d, own))) return { status: 409, body: { error: "account_exists" } };
    const merge = await mergeGuest(d, { guest: own, target: id, leave: body.leaveGuest === true, now, absorb: true });
    if (merge.result === "confirm") return { status: 409, body: { error: "guest_progress", guest: merge.guest } };
    if (merge.result === "busy") return { status: 503, body: { error: "busy" } };
    if (merge.result === "none") return { status: 409, body: { error: "account_exists" } }; // it stopped qualifying meanwhile
    await dropAbsorbed(env, merge, own);
    return done({ merge });
  }
  const res = await d.batch([
    d.prepare( // checked again by the database: not while that sign-in got an account, or this account another sign-in of that provider
      `INSERT INTO identities (provider, sub, account_id, linked_at) SELECT ?, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE id = ?)
         AND NOT EXISTS (SELECT 1 FROM identities WHERE account_id = ? AND provider = ?) ON CONFLICT (provider, sub) DO NOTHING RETURNING provider`,
    ).bind(who.provider, who.sub, id, now, own, id, who.provider),
  ]);
  return wrote(res[0]) ? done() : { status: 409, body: { error: "busy" } };
}
