// POST /api/app/friends/request { codename }  →  { ok, state: "pending" | "accepted", request?, duplicate? }
//   Sends a friend request (or accepts theirs, when that player already asked). 400 format | self; 403 signin_required;
//   404 no_account; 409 already_friends | no_codename | limit; 429 (30 requests an hour); 503 schema.
import { json } from "../../../_lib/auth.js";
import { readBody } from "../../../_lib/db.js";
import { appContext } from "../../../_lib/app/context.js";
import { requestFriend } from "../../../_lib/app/friends.js";

export async function onRequestPost({ request, env }) {
  const ctx = await appContext(request, env, { write: true, rate: { name: "app-friend-request", max: 30, windowSec: 3600 } });
  if (ctx.error) return ctx.error;
  const body = await readBody(request, 2048);
  if (!body) return json({ error: "format" }, 400);
  const out = await requestFriend(ctx, body);
  return json(out.body, out.status);
}
