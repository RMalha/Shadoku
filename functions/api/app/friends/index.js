// GET /api/app/friends  →  { friends: [{ codename, avatar, since }], incoming: [{ id, codename, avatar, created }],
//                          outgoing: [{ id, codename, avatar, created }], max: { friends, pending } }
//   The caller's friends and open friend requests (functions/_lib/app/friends.js). 403 signin_required (a guest) | 503 schema.
import { json } from "../../../_lib/auth.js";
import { appContext } from "../../../_lib/app/context.js";
import { listFriends } from "../../../_lib/app/friends.js";

export async function onRequestGet({ request, env }) {
  const ctx = await appContext(request, env);
  if (ctx.error) return ctx.error;
  const out = await listFriends(ctx);
  return json(out.body, out.status);
}
