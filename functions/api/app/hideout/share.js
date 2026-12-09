// GET /api/app/hideout/share  →  { shared, hidden, sharedAt, rating: { avg, count } }
// PUT /api/app/hideout/share { shared: true | false }  →  { ok, shared, hidden, sharedAt }
//   The Hideout's "Share my hideout" switch (signed-in accounts only, off by default): on, the hideout is in Social's gallery and any
//   signed-in player may rate it; off, it leaves the gallery at once. hidden: 3 players reported it, so the gallery leaves it out until the
//   author has looked. 400 format; 403 signin_required; 409 no_codename; 429; 503 schema (migration 0018). (functions/_lib/app/gallery.js)
import { json } from "../../../_lib/auth.js";
import { readBody } from "../../../_lib/db.js";
import { appContext } from "../../../_lib/app/context.js";
import { getShare, setShare } from "../../../_lib/app/gallery.js";

export async function onRequestGet({ request, env }) {
  const ctx = await appContext(request, env);
  if (ctx.error) return ctx.error;
  const out = await getShare(ctx);
  return json(out.body, out.status);
}

export async function onRequestPut({ request, env }) {
  const ctx = await appContext(request, env, { write: true, rate: { name: "app-hideout-share", max: 30, windowSec: 3600 } });
  if (ctx.error) return ctx.error;
  const body = await readBody(request, 1024);
  if (!body) return json({ error: "format" }, 400);
  const out = await setShare(ctx, body);
  return json(out.body, out.status);
}
