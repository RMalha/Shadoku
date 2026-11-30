// GET /api/app/friends/search?q=<codename, or its first letters>  →  { results: [{ codename, avatar, relation }] }
//   relation: none | friend | incoming | outgoing | you. Signed-in players only, never guests; at most 10; a q under 3 letters
//   finds only the exact codename. 400 format | 403 signin_required | 429 (30 searches in 10 minutes) | 503 schema.
import { json } from "../../../_lib/auth.js";
import { appContext } from "../../../_lib/app/context.js";
import { searchPlayers } from "../../../_lib/app/friends.js";

export async function onRequestGet({ request, env }) {
  const ctx = await appContext(request, env, { rate: { name: "app-friend-search", max: 30, windowSec: 600 } });
  if (ctx.error) return ctx.error;
  const out = await searchPlayers(ctx, new URL(request.url).searchParams.get("q"));
  return json(out.body, out.status);
}
