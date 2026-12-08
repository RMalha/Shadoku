// GET /api/auth/<google|github>/callback?code=…&state=…  →  session cookie, then back to the page the player came from.
// A GitHub sign-in the Android app started (login.js app=1) sets no cookie: who signed in is kept under a 60-second one-time
// code and the tab goes to /app/auth/return?code=<code> (or ?error=<why>), which hands it to the app
// (functions/_lib/app/handoff.js; the app trades code and verifier at POST /api/app/auth/github). The browser build's sign-in
// (login.js web=1, Google or GitHub) ends the same way on https://app.shadoku.net/?signin_code=<code>.
import {
  providerFor, providerConfigured, readCookie, cookieName, unseal, seal, setCookie, clearCookie, redirect, siteOrigin, SESSION_DAYS,
} from "../../../_lib/auth.js";
import { limit } from "../../../_lib/ratelimit.js";
import { issueHandoff, handoffReturn, handoffAllowed } from "../../../_lib/app/handoff.js";

export async function onRequestGet({ request, env, params }) {
  const blocked = await limit(env, request, "callback", { max: 30, windowSec: 600 });
  if (blocked) return blocked;
  const name = params.provider;
  const saved = await unseal(env, readCookie(request, cookieName(request, "sh_oauth")));
  const web = !!(saved && saved.web === true);
  const app = saved && saved.name === name && handoffAllowed(name, web) && typeof saved.app === "string" ? saved.app : ""; // the app's PKCE challenge
  const fail = (code) => redirect(app ? handoffReturn(web, { error: code }) : `/?auth_error=${code}`, [clearCookie(request, "sh_oauth")]);
  if (!providerConfigured(env, name)) return fail("not_configured");
  const p = providerFor(env, request, name);
  const url = new URL(request.url);

  if (url.searchParams.get("error")) return fail("denied"); // the player pressed Cancel on the consent page
  const code = url.searchParams.get("code"), state = url.searchParams.get("state");
  if (!code || !state || !saved || saved.name !== name || saved.state !== state) return fail("state");

  try {
    const tokenRes = await fetch(p.token, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "shadoku" },
      body: new URLSearchParams({
        client_id: env[p.idVar],
        client_secret: env[p.secretVar],
        code,
        grant_type: "authorization_code",
        redirect_uri: `${siteOrigin(request, env)}/api/auth/${name}/callback`,
        code_verifier: saved.verifier,
      }),
    });
    const token = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !token.access_token) return fail("token");

    const u = await p.profile(token.access_token);
    if (app) {
      const handoff = await issueHandoff(env, { provider: name, sub: u.sub, name: u.name, avatar: u.avatar, challenge: app });
      return handoff ? redirect(handoffReturn(web, { code: handoff }), [clearCookie(request, "sh_oauth")]) : fail("unavailable");
    }
    const session = await seal(env, { id: `${name}:${u.sub}`, provider: name, name: u.name, email: u.email, avatar: u.avatar }, SESSION_DAYS * 86400);
    return redirect(saved.ret || "/", [setCookie(request, "sh_session", session, SESSION_DAYS * 86400), clearCookie(request, "sh_oauth")]);
  } catch {
    return fail("profile");
  }
}
