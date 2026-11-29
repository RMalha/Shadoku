// POST /api/app/push/test { kind? }  →  { ok, sent, phones, skipped }   TEST BUILDS ONLY: sends one push to the caller's own phones, through the
// same path the real ones take (functions/_lib/app/push.js), so a phone's FCM setup can be checked without a second player.
// 404 anywhere else: the site's own domain never answers it (devHost: localhost or a Pages preview address), and even there it needs
// DEV_PUSH=1 (or DEV_KIT=1, the test server's switch).
import { json } from "../../../_lib/auth.js";
import { readBody } from "../../../_lib/db.js";
import { appContext } from "../../../_lib/app/context.js";
import { devHost } from "../../../_lib/app/verifiers.js";
import { pushTo, PUSH_KINDS } from "../../../_lib/app/push.js";

export async function onRequestPost({ request, env }) {
  if (!devHost(request) || !(env.DEV_PUSH === "1" || env.DEV_KIT === "1")) return json({ error: "not_found" }, 404);
  const ctx = await appContext(request, env, { write: true, rate: { name: "app-push-test", max: 20, windowSec: 600 } });
  if (ctx.error) return ctx.error;
  const body = (await readBody(request, 1024)) || {};
  const kind = typeof body.kind === "string" && PUSH_KINDS[body.kind] ? body.kind : "test";
  const out = await pushTo(ctx, ctx.id, { kind, self: true, args: ["Test"] });
  return json({ ok: out.sent > 0, ...out });
}
