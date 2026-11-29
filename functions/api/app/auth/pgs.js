// POST /api/app/auth/pgs { code | resume, leaveGuest?, installId?, appVersion? }  →  { token, expires, account, device, merge }
// Google Play Games Services v2 on the phone: the app asks Play Games for a one-time server auth code (requestServerSideAccess,
// with the web client PGS_CLIENT_ID) and sends it here; the server exchanges it at Google and asks the Games API whose it is
// for our game (functions/_lib/app/identity.js verifyPgsCode). The phone is signed in to "pgs:<playerId>", or to the account
// that Play Games sign-in was linked to. Sent with the phone's current token (Authorization: Bearer): a guest's things come
// along, as with /auth/google (409 "guest_progress" { guest, resume }: send { resume, leaveGuest: true } once the player agreed;
// the code itself cannot be sent twice). While the phone is signed in to another full account the app links Play Games
// (/auth/link) instead of signing in with it.
// 503 "signin_unavailable": PGS_CLIENT_ID, PGS_CLIENT_SECRET or PGS_APP_ID is not set. 401 "invalid": Google said no.
// 502 "upstream": Google did not answer. No cookie is read or set.
import { json } from "../../../_lib/auth.js";
import { appDoor } from "../../../_lib/app/context.js";
import { signInRequest } from "../../../_lib/app/accounts.js";

export async function onRequestPost({ request, env }) {
  const door = await appDoor(request, env, { rate: { name: "app-signin", max: 30, windowSec: 600 } });
  if (door.error) return door.error;
  const out = await signInRequest(door, request, "pgs");
  return json(out.body, out.status);
}
