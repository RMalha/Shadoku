// POST /api/auth/logout  →  the session cookie is cleared, and the account's site sessions end on the server too (auth.js
// endSiteSessions: a per-account "signed out at" mark in KV, like the `gone` mark of a deleted account), so a copy of the cookie
// stops working with the sign-out (SEC-08, 2026-11-29). Signing in again makes a new session, issued after the mark.
import { clearCookie, endSiteSessions, json, readSession, sameOrigin } from "../../_lib/auth.js";

export async function onRequestPost({ request, env }) {
  if (!sameOrigin(request, env)) return json({ error: "origin" }, 403);
  const s = await readSession(request, env);
  if (s) await endSiteSessions(env, s.id);
  return json({ ok: true }, 200, [clearCookie(request, "sh_session")]);
}
