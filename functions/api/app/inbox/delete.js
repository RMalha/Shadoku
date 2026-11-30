// POST /api/app/inbox/delete { id }  →  { ok }   Takes an item off the caller's Inbox (a friend request or an invitation stays open in its own list).
//   400 format; 404 no_item; 503 schema.
import { json } from "../../../_lib/auth.js";
import { readBody } from "../../../_lib/db.js";
import { appContext } from "../../../_lib/app/context.js";
import { deleteInbox } from "../../../_lib/app/inbox.js";

export async function onRequestPost({ request, env }) {
  const ctx = await appContext(request, env, { write: true, rate: { name: "app-inbox-write", max: 120, windowSec: 600 } });
  if (ctx.error) return ctx.error;
  const body = await readBody(request, 2048);
  if (!body) return json({ error: "format" }, 400);
  const out = await deleteInbox(ctx, body);
  return json(out.body, out.status);
}
