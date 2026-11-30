// GET /api/app/inbox  →  { items: [{ id, kind, created, read, … }], unread }   (functions/_lib/app/inbox.js listInbox)
//   kinds: author | friend_request | duel_invite | hideout_rated | puzzle_rated. A guest sees the author's messages only. 503 schema.
import { json } from "../../../_lib/auth.js";
import { appContext } from "../../../_lib/app/context.js";
import { listInbox } from "../../../_lib/app/inbox.js";

export async function onRequestGet({ request, env }) {
  const ctx = await appContext(request, env);
  if (ctx.error) return ctx.error;
  const out = await listInbox(ctx);
  return json(out.body, out.status);
}
