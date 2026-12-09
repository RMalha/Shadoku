// POST /api/app/gallery/report { codename }  →  { ok, hidden: true }
//   A signed-in player reports a shared hideout (its room names): hidden from them at once, and from everyone once 3 players have reported it,
//   until the author clears it (node scripts/hideout-reports.mjs prints the SQL). 400 format; 403 signin_required | own;
//   404 no_account | not_shared; 429 (20 an hour); 503 schema. (functions/_lib/app/gallery.js reportShared)
import { json } from "../../../_lib/auth.js";
import { readBody } from "../../../_lib/db.js";
import { appContext } from "../../../_lib/app/context.js";
import { reportShared } from "../../../_lib/app/gallery.js";

export async function onRequestPost({ request, env }) {
  const ctx = await appContext(request, env, { write: true, rate: { name: "app-gallery-report", max: 20, windowSec: 3600 } });
  if (ctx.error) return ctx.error;
  const body = await readBody(request, 2048);
  if (!body) return json({ error: "format" }, 400);
  const out = await reportShared(ctx, body);
  return json(out.body, out.status);
}
