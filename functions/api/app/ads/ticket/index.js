// POST /api/app/ads/ticket { placement: "coins" | "hint" | "quest_refresh" | "shop_refresh" | "infinite", difficulty? }  →  { ticket, placement, reward }
// before a rewarded ad is shown. 409 cap: today's coin ads are used up (3 a day): the app shows no ad. "infinite" names the
// difficulty of the board it unlocks (409 empty: that difficulty has no board, show no ad). The ticket itself is worth nothing
// until a verifier pays it. With Play Integrity enforced (INTEGRITY_ENFORCE=1): 403 integrity_required | integrity_failed { reason }
// | integrity_unsupported, 503 integrity_unavailable, and no ticket (architecture 4.26).
import { json } from "../../../../_lib/auth.js";
import { readBody } from "../../../../_lib/db.js";
import { appContext } from "../../../../_lib/app/context.js";
import { createTicket } from "../../../../_lib/app/ads.js";
import { admitReward } from "../../../../_lib/app/integrity_enforce.js";

export async function onRequestPost({ request, env }) {
  const ctx = await appContext(request, env, { write: true, rate: { name: "app-ad-ticket", max: 40, windowSec: 600 } });
  if (ctx.error) return ctx.error;
  const body = await readBody(request, 1024);
  if (!body) return json({ error: "format" }, 400);
  // Play Integrity, when enforced (architecture 4.26): no ticket, so no ad is shown and neither AdMob's callback nor the fallback claim
  // can pay one. Token: header X-Shadoku-Integrity, request hash integrityHash("ad_ticket", <account id> + "|" + <placement>).
  const gate = await admitReward(ctx, request, "ad_ticket", `${ctx.id}|${typeof body.placement === "string" ? body.placement : ""}`);
  if (!gate.ok) return json(gate.body, gate.status);
  const out = await createTicket(ctx, body.placement, { difficulty: body.difficulty });
  return json(out.body, out.status);
}
