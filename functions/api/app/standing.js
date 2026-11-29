// GET /api/app/standing?case=<id>&seconds=<n>  →  { first: true, total: 1 } | { first: false, total, rank, band, bands: [{ top, seconds, players }] }
// Where a solve of `seconds` stands, by speed, among every other player's solve of the case (functions/_lib/app/standing.js). Read-only.
import { json } from "../../_lib/auth.js";
import { appContext } from "../../_lib/app/context.js";
import { secondsParam, standing } from "../../_lib/app/standing.js";

export async function onRequestGet({ request, env }) {
  const ctx = await appContext(request, env, { rate: { name: "app-standing", max: 60, windowSec: 600 } });
  if (ctx.error) return ctx.error;
  const q = new URL(request.url).searchParams;
  const out = await standing(ctx, q.get("case"), secondsParam(q.get("seconds")));
  return json(out.body, out.status);
}
