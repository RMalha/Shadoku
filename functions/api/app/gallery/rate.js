// PUT /api/app/gallery/rate { codename, stars: 1-5 }  →  { ok, rating: { avg, count, mine } }
//   A signed-in player rates a shared hideout (one rating per rater, replaceable; never one's own). The owner's Inbox gets a hideout_rated
//   notice. 400 format; 403 signin_required | own; 404 no_account | not_shared; 429; 503 schema. (functions/_lib/app/gallery.js rateShared)
import { json } from "../../../_lib/auth.js";
import { readBody } from "../../../_lib/db.js";
import { appContext } from "../../../_lib/app/context.js";
import { rateShared } from "../../../_lib/app/gallery.js";

export async function onRequestPut({ request, env }) {
  const ctx = await appContext(request, env, { write: true, rate: { name: "app-gallery-rate", max: 60, windowSec: 600 } });
  if (ctx.error) return ctx.error;
  const body = await readBody(request, 2048);
  if (!body) return json({ error: "format" }, 400);
  const out = await rateShared(ctx, body);
  return json(out.body, out.status);
}
