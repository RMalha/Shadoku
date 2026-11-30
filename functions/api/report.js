// POST /api/report { kind, message, stack, route, build }  →  204. The app reports its own uncaught errors here (src/reportError.js).
// Kept: the error text, the route (path only, no query), the build id and the time. Not kept: the address, cookies, account or browser.
// Taken from the site's own pages and from the Android app's origin (functions/_lib/caller.js fromHere); nobody needs to be signed in, and
// a token the app sends along is not read. Stored in D1 (table `errors`, the last 30 days: functions/_lib/retention.js sweeps it daily) and logged. Read them with:
//   npx wrangler d1 execute shadoku --remote --command "SELECT datetime(at,'unixepoch') t, kind, route, message FROM errors ORDER BY id DESC LIMIT 30"
//
// A player's report of an error in a puzzle (the app's Settings > Report a problem with a contract, 2026-11-29):
//   POST /api/report { kind: "puzzle", caseId, puzzleId?, reason, text?, mode?, lang?, route?, build? }  →  204
// Only a signed-in player sends one (functions/_lib/caller.js: a guest of the app gets 403 signin_required, the site needs its session cookie): a guest
// account is free to make, so the free text would be open to anyone. Kept in the same `errors` table (30 days), kind "puzzle": `message` reads
// "<reason> <caseId> <puzzleId>: <text>" and `stack` holds the same as JSON, so the author can regenerate the board (engine --id <puzzleId>).
// The account is not kept.
//   npx wrangler d1 execute shadoku --remote --command "SELECT datetime(at,'unixepoch') t, route, message, stack FROM errors WHERE kind = 'puzzle' ORDER BY id DESC"
import { json } from "../_lib/auth.js";
import { caller, fromHere } from "../_lib/caller.js";
import { db, noStorage, readBody, ERRORS_KEEP_DAYS } from "../_lib/db.js";
import { limit } from "../_lib/ratelimit.js";

const KINDS = new Set(["render", "error", "rejection"]);
const clip = (v, n) => (typeof v === "string" ? v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "").slice(0, n) : "");
/** What a player may say is wrong with a puzzle (the app's report pop-up offers these, app.report.reason.*). */
export const PUZZLE_REASONS = Object.freeze(["two_answers", "no_answer", "wrong_clue", "board_looks_wrong", "text", "other"]);
const CASE_RE = /^[A-Za-z0-9_-]{1,80}$/, PUZZLE_ID_RE = /^[A-Za-z0-9_.-]{1,80}$/, WORD_RE = /^[A-Za-z0-9_-]{1,20}$/;

/** A puzzle report → the row to keep, or null when it is not one. The free text keeps its line breaks, at most 1000 characters. */
function puzzleRow(body) {
  if (typeof body.caseId !== "string" || !CASE_RE.test(body.caseId) || !PUZZLE_REASONS.includes(body.reason)) return null;
  if (body.puzzleId !== undefined && body.puzzleId !== "" && (typeof body.puzzleId !== "string" || !PUZZLE_ID_RE.test(body.puzzleId))) return null;
  if (body.text !== undefined && typeof body.text !== "string") return null;
  const text = (body.text || "").replace(/[\u0000-\u0009\u000b\u000c\u000e-\u001f]/g, "").trim().slice(0, 1000);
  const word = (v) => (typeof v === "string" && WORD_RE.test(v) ? v : "");
  const puzzleId = body.puzzleId || "";
  return {
    kind: "puzzle", route: clip(body.route, 120).split(/[?#]/)[0], build: clip(body.build, 40),
    message: `${body.reason} ${body.caseId}${puzzleId ? ` ${puzzleId}` : ""}: ${text}`.slice(0, 300),
    stack: JSON.stringify({ caseId: body.caseId, puzzleId, reason: body.reason, mode: word(body.mode), lang: word(body.lang), text }).slice(0, 1500),
  };
}

export async function onRequestPost({ request, env }) {
  if (!fromHere(request, env)) return json({ error: "origin" }, 403);
  const blocked = (await limit(env, request, "report", { max: 10, windowSec: 600 })) || (await limit(env, request, "report-all", { max: 300, windowSec: 3600, id: "all" }));
  if (blocked) return blocked;
  const d = await db(env);
  if (!d) return noStorage();
  const body = await readBody(request, 6 * 1024);
  let row;
  if (body && body.kind === "puzzle") {
    const who = await caller(request, env, { write: true }); // a signed-in player only: 403 signin_required for a guest of the app, 401 auth on the site
    if (who.error) return who.error;
    row = puzzleRow(body);
    if (!row) return json({ error: "format" }, 400);
  } else {
    if (!body || !KINDS.has(body.kind) || !clip(body.message, 300)) return json({ error: "format" }, 400);
    row = { kind: body.kind, route: clip(body.route, 120).split(/[?#]/)[0], build: clip(body.build, 40), message: clip(body.message, 300), stack: clip(body.stack, 1500) };
  }
  await d.prepare("INSERT INTO errors (at, route, build, message, stack, kind) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
    .bind(Math.floor(Date.now() / 1000), row.route, row.build, row.message, row.stack, row.kind).run();
  console.warn(JSON.stringify({ at: row.kind === "puzzle" ? "puzzle-report" : "client-error", ...row, stack: row.stack.slice(0, 300) }));
  if (Math.random() < 0.05) await d.prepare("DELETE FROM errors WHERE at < ?1").bind(Math.floor(Date.now() / 1000) - ERRORS_KEEP_DAYS * 86400).run().catch(() => {});
  return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}
