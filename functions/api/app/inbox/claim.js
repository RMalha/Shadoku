// POST /api/app/inbox/claim { id: "a:<message>" }  →  { ok, reward: { coins?, hints?, pack? }, state }
//   The reward of an author message, once per account, through the ledger (the amounts are the message's, never the request's).
//   400 format; 403 signin_required (a guest); 404 no_item; 409 no_reward | claimed | reward_unavailable; 503 schema.
import { json } from "../../../_lib/auth.js";
import { readBody } from "../../../_lib/db.js";
import { appContext } from "../../../_lib/app/context.js";
import { claimInbox } from "../../../_lib/app/inbox.js";

export async function onRequestPost({ request, env }) {
  const ctx = await appContext(request, env, { write: true, rate: { name: "app-inbox-claim", max: 30, windowSec: 600 } });
  if (ctx.error) return ctx.error;
  const body = await readBody(request, 2048);
  if (!body) return json({ error: "format" }, 400);
  const out = await claimInbox(ctx, body);
  return json(out.body, out.status);
}
