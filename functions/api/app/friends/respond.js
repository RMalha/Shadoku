// POST /api/app/friends/respond { id, action: "accept" | "decline" | "cancel" }  →  { ok, state: "accepted" | "gone" }
//   400 format; 403 signin_required; 404 no_request; 409 limit; 503 schema.
import { json } from "../../../_lib/auth.js";
import { readBody } from "../../../_lib/db.js";
import { appContext } from "../../../_lib/app/context.js";
import { respondFriend } from "../../../_lib/app/friends.js";

export async function onRequestPost({ request, env }) {
  const ctx = await appContext(request, env, { write: true, rate: { name: "app-friend-respond", max: 60, windowSec: 600 } });
  if (ctx.error) return ctx.error;
  const body = await readBody(request, 2048);
  if (!body) return json({ error: "format" }, 400);
  const out = await respondFriend(ctx, body);
  return json(out.body, out.status);
}
