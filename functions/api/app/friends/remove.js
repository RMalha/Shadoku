// POST /api/app/friends/remove { codename }  →  { ok }   Ends a friendship (and the hideout ratings the two gave each other).
//   400 format; 403 signin_required; 404 not_friend; 503 schema.
import { json } from "../../../_lib/auth.js";
import { readBody } from "../../../_lib/db.js";
import { appContext } from "../../../_lib/app/context.js";
import { removeFriend } from "../../../_lib/app/friends.js";

export async function onRequestPost({ request, env }) {
  const ctx = await appContext(request, env, { write: true, rate: { name: "app-friend-remove", max: 30, windowSec: 600 } });
  if (ctx.error) return ctx.error;
  const body = await readBody(request, 2048);
  if (!body) return json({ error: "format" }, 400);
  const out = await removeFriend(ctx, body);
  return json(out.body, out.status);
}
