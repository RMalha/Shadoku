// POST /api/app/infinite/draw { ticket } | { difficulty }  →  { draw, puzzleId, difficulty, version, replay, reward, board }
// One Infinite board for one paid "infinite" ad ticket (a ticket deals once), or, for an account with No ads or a membership
// and for the browser build (X-Shadoku-Platform: web: Infinite is free there), for the difficulty alone. The board is one this account was never served; when its difficulty has none left, the one
// served longest ago comes back as a replay that pays nothing. Errors and rules: functions/_lib/app/infinite.js drawBoard.
import { json } from "../../../_lib/auth.js";
import { readBody } from "../../../_lib/db.js";
import { appContext } from "../../../_lib/app/context.js";
import { drawBoard } from "../../../_lib/app/infinite.js";

export async function onRequestPost({ request, env }) {
  const ctx = await appContext(request, env, { write: true, rate: { name: "app-infinite-draw", max: 30, windowSec: 600 } });
  if (ctx.error) return ctx.error;
  const body = await readBody(request, 1024);
  if (!body) return json({ error: "format" }, 400);
  const out = await drawBoard(ctx, body);
  return json(out.body, out.status);
}
