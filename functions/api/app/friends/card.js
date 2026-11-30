// GET /api/app/friends/card?codename=<a friend's, or the caller's own>  →  { codename, avatar, you, rankings: { story, community, duel },
//   hideout: { rooms, updated } | null, rating: { avg, count, mine } }   (functions/_lib/app/friends.js friendCard)
//   400 format | 403 signin_required | not_friend | 404 no_account | 503 schema.
import { json } from "../../../_lib/auth.js";
import { appContext } from "../../../_lib/app/context.js";
import { friendCard } from "../../../_lib/app/friends.js";

export async function onRequestGet({ request, env }) {
  const ctx = await appContext(request, env, { rate: { name: "app-friend-card", max: 120, windowSec: 600 } });
  if (ctx.error) return ctx.error;
  const out = await friendCard(ctx, new URL(request.url).searchParams.get("codename"));
  return json(out.body, out.status);
}
