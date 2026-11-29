// POST /api/app/auth/github { code, verifier | resume, leaveGuest?, installId?, appVersion? }  →  { token, expires, account, device, merge }
// The end of the GitHub app flow (architecture 5; functions/_lib/app/handoff.js): the app opened a Chrome Custom Tab on
// /api/auth/github/login?app=1&code_challenge=<S256 of its verifier>, the player signed in on GitHub, and the website's callback
// sent the tab to /app/auth/return?code=<60-second one-time code>, which hands the code to the app. Here the code and the
// verifier become a device token for "github:<id>" (the website's account), or for the account that GitHub sign-in was
// linked to. A guest's things come along as with /auth/google (409 "guest_progress" { guest, resume }: send
// { resume, leaveGuest: true }; the code itself works once). 401 "invalid": no such code, past its 60 seconds, already used,
// or the wrong verifier. 503 "signin_unavailable": GitHub sign-in is not set up, or migration 0009 is not applied.
import { json } from "../../../_lib/auth.js";
import { appDoor } from "../../../_lib/app/context.js";
import { signInRequest } from "../../../_lib/app/accounts.js";

export async function onRequestPost({ request, env }) {
  const door = await appDoor(request, env, { rate: { name: "app-signin", max: 30, windowSec: 600 } });
  if (door.error) return door.error;
  const out = await signInRequest(door, request, "github");
  return json(out.body, out.status);
}
