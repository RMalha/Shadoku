// GET /api/app/ranking/story  →  { players: [{ rank, name, avatar, solved, score, seconds, me }], me, total }
//   The Story ranking, computed from `solves` (Story contracts only; tutorials, dailies and Infinite do not count). The top 20 by score and
//   the caller's own row with its true place. A guest sees the list and gets no own row (`me` null): it has no place in a ranking.
//   No account id in any row. 503 schema.
import { json } from "../../../_lib/auth.js";
import { appContext } from "../../../_lib/app/context.js";
import { storyRanking } from "../../../_lib/app/ranking.js";

export async function onRequestGet({ request, env }) {
  const ctx = await appContext(request, env);
  if (ctx.error) return ctx.error;
  const out = await storyRanking(ctx);
  return json(out.body, out.status);
}
