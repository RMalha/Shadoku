// GET /api/app/gallery?sort=top|new&cursor=<the last page's next>  →  { sort, items: [{ codename, avatar, you, rooms, rating: { avg, count }, sharedAt }],
//                                                                      next: <cursor> | null, min }
//   The shared hideouts (functions/_lib/app/gallery.js): "top" by average stars (only those with `min` ratings or more, ties by the number
//   of ratings), "new" newest shared first; 20 a page. Open to guests. 400 format | 429 | 503 schema (migration 0018 not applied).
import { json } from "../../../_lib/auth.js";
import { appContext } from "../../../_lib/app/context.js";
import { listGallery } from "../../../_lib/app/gallery.js";

export async function onRequestGet({ request, env }) {
  const ctx = await appContext(request, env, { rate: { name: "app-gallery", max: 120, windowSec: 600 } });
  if (ctx.error) return ctx.error;
  const q = new URL(request.url).searchParams;
  const out = await listGallery(ctx, q.get("sort"), q.get("cursor"));
  return json(out.body, out.status);
}
