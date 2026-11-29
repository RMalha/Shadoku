// GET /api/app/infinite/current  →  { draw, puzzleId, difficulty, version, replay, reward, board } | { draw: null }
// The newest Infinite board this account drew and has not solved, body included: "Continue contract" on a new phone, or a
// draw whose answer was lost on the way (functions/_lib/app/infinite.js currentDraw).
import { json } from "../../../_lib/auth.js";
import { appContext } from "../../../_lib/app/context.js";
import { currentDraw } from "../../../_lib/app/infinite.js";

export async function onRequestGet({ request, env }) {
  const ctx = await appContext(request, env, { rate: { name: "app-infinite-current", max: 60, windowSec: 600 } });
  if (ctx.error) return ctx.error;
  const out = await currentDraw(ctx);
  return json(out.body, out.status);
}
