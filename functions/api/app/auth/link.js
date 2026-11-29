// POST /api/app/auth/link { provider, <its proof> | resume, leaveGuest? }  →  { ok, signIns, merge? }
// A signed-in player adds a second sign-in to the account (Profile > Linked accounts): from then on it opens this account in the
// app. The proof is the one the provider's sign-in endpoint takes: google { idToken }, pgs { code }, github { code, verifier },
// dev { name } (local testing). The rules (architecture 5, "Linking and merging"; functions/_lib/app/accounts.js linkIdentity):
// a sign-in with no account of its own is linked; one whose account is only a Play Games account with no codename is merged in,
// as a guest is (409 "guest_progress" { guest } first when something would stay behind: send again with leaveGuest: true);
// two full accounts are never merged.
// 409 "guest" (sign in instead) | "account_exists" | "linked_elsewhere" | "provider_linked" | "guest_progress".
// A Play Games or GitHub proof is spent by one exchange: its 409s carry `resume`, which stands in for it for 10 minutes
// (here with leaveGuest: true, or at POST /auth/<provider> to switch to that sign-in's own account).
import { json } from "../../../_lib/auth.js";
import { readBody } from "../../../_lib/db.js";
import { appContext } from "../../../_lib/app/context.js";
import { linkIdentity, proveIdentity, proofFailure, withResume } from "../../../_lib/app/accounts.js";

export async function onRequestPost({ request, env }) {
  const ctx = await appContext(request, env, { write: true, rate: { name: "app-link", max: 20, windowSec: 3600 } });
  if (ctx.error) return ctx.error;
  const body = await readBody(request, 8192);
  if (!body || typeof body.provider !== "string") return json({ error: "format" }, 400);
  const who = await proveIdentity(env, request, body.provider, body);
  if (!who.ok) { const out = proofFailure(who); return json(out.body, out.status); }
  const out = await withResume(env, who, ctx.id, await linkIdentity(ctx, who, body));
  return json(out.body, out.status);
}
