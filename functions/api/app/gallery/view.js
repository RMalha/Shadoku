// GET /api/app/gallery/view?codename=<a shared hideout's owner, or one's own>  →  { codename, avatar, you, shared, hidden? (own only), sharedAt,
//                                                                                  hideout: { rooms, updated }, rating: { avg, count, mine } }
//   One shared hideout, read only (the friend card's hideout and rating; functions/_lib/app/gallery.js viewShared). Open to guests (mine: null).
//   400 format | 404 no_account | not_shared | hidden (the caller reported it) | 429 | 503 schema.
import { json } from "../../../_lib/auth.js";
import { appContext } from "../../../_lib/app/context.js";
import { viewShared } from "../../../_lib/app/gallery.js";

export async function onRequestGet({ request, env }) {
  const ctx = await appContext(request, env, { rate: { name: "app-gallery-view", max: 120, windowSec: 600 } });
  if (ctx.error) return ctx.error;
  const out = await viewShared(ctx, new URL(request.url).searchParams.get("codename"));
  return json(out.body, out.status);
}
