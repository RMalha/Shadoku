// GET /api/app/ranking/community  →  { players: [{ rank, name, avatar, puzzles, plays, stars, score, me }], me, total }
//   The Workshop's authors, by the stars their published puzzles received (ties: more plays, then the older author). The top 20 and the
//   caller's own row (`me` null when it has published nothing, and for a guest). No account id in any row. 503 storage.
import { json } from "../../../_lib/auth.js";
import { appContext } from "../../../_lib/app/context.js";
import { communityRanking } from "../../../_lib/app/ranking.js";

export async function onRequestGet({ request, env }) {
  const ctx = await appContext(request, env);
  if (ctx.error) return ctx.error;
  const out = await communityRanking(ctx);
  return json(out.body, out.status);
}
