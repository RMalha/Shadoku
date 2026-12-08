// GET /api/auth/<google|github>/login?return=/play  →  302 to the provider's consent page.
// GET /api/auth/github/login?app=1&code_challenge=<S256>  →  the same, started by the Android app in a Chrome Custom Tab
// (architecture 5): the callback then hands the sign-in to the app through /app/auth/return instead of setting the site's
// cookie (functions/_lib/app/handoff.js). `code_challenge`: base64url SHA-256 of a verifier only the phone holds (S256 only).
// GET /api/auth/<google|github>/login?app=1&web=1&code_challenge=<S256>  →  the browser build of the app (app.shadoku.net), in
// a full-page visit: the callback sends the browser back to https://app.shadoku.net/?signin_code=<code> (handoff.js webReturnUrl).
// Without app=1 nothing here differs from the website's own sign-in.
import { providerFor, providerConfigured, randomToken, seal, sha256b64u, setCookie, redirect, safeReturn, siteOrigin } from "../../../_lib/auth.js";
import { limit } from "../../../_lib/ratelimit.js";
import { CHALLENGE_RE, handoffReturn, handoffAllowed } from "../../../_lib/app/handoff.js";

export async function onRequestGet({ request, env, params }) {
  const blocked = await limit(env, request, "login", { max: 30, windowSec: 600 });
  if (blocked) return blocked;
  const name = params.provider;
  const url = new URL(request.url);
  const app = url.searchParams.get("app") === "1", web = app && url.searchParams.get("web") === "1";
  const challenge = app ? url.searchParams.get("code_challenge") || "" : "";
  if (app && (!handoffAllowed(name, web) || !CHALLENGE_RE.test(challenge) || (url.searchParams.get("code_challenge_method") || "S256") !== "S256")) return redirect(handoffReturn(web, { error: "request" }));
  const notConfigured = app ? handoffReturn(web, { error: "not_configured" }) : "/?auth_error=not_configured";
  if (!providerConfigured(env, name)) return redirect(notConfigured);
  const p = providerFor(env, request, name);

  // state ties the callback to this browser; the PKCE verifier ties the code to this request
  const state = randomToken(), verifier = randomToken(48);
  let cookie;
  try { cookie = await seal(env, { state, verifier, name, ret: safeReturn(url.searchParams.get("return")), ...(app ? { app: challenge, ...(web ? { web: true } : {}) } : {}) }, 600); }
  catch { return redirect(notConfigured); }

  const to = new URL(p.authorize);
  to.search = new URLSearchParams({
    client_id: env[p.idVar],
    redirect_uri: `${siteOrigin(request, env)}/api/auth/${name}/callback`,
    response_type: "code",
    scope: p.scope,
    state,
    code_challenge: await sha256b64u(verifier),
    code_challenge_method: "S256",
    ...p.extra,
  }).toString();
  return redirect(to.toString(), [setCookie(request, "sh_oauth", cookie, 600)]);
}
