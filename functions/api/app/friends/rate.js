// PUT /api/app/friends/rate { codename, stars: 1-5 }  →  { ok, rating: { avg, count, mine } }
//   A friend rates a friend's hideout (one rating per rater, replaceable; never one's own). The owner's Inbox gets a hideout_rated notice.
//   400 format; 403 signin_required | not_friend | own; 404 no_account; 503 schema.
import { json } from "../../../_lib/auth.js";
import { readBody } from "../../../_lib/db.js";
import { appContext } from "../../../_lib/app/context.js";
import { rateHideout } from "../../../_lib/app/friends.js";

export async function onRequestPut({ request, env }) {
  const ctx = await appContext(request, env, { write: true, rate: { name: "app-hideout-rate", max: 60, windowSec: 600 } });
  if (ctx.error) return ctx.error;
  const body = await readBody(request, 2048);
  if (!body) return json({ error: "format" }, 400);
  const out = await rateHideout(ctx, body);
  return json(out.body, out.status);
}
