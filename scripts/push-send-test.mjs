// Sends ONE test push straight to FCM from your own terminal, to check a phone's Firebase set-up without the server:
//   node scripts/push-send-test.mjs --key "%USERPROFILE%\.shadoku\fcm-service-account.json" --token <the phone's FCM token> [--kind duel_invite] [--name Ann]
// The phone's token is printed in debug builds by the web console line "[push] token ..." (adb logcat -s Capacitor/Console), or read it from
// the server's `devices.fcm_token` (wrangler d1 execute). Close the app first: a message is shown by Firebase itself only while the app is not
// in the foreground. The key file is read from the path you give; nothing of it (or of the token) is printed or stored.
import fs from "node:fs";
import { PUSH_KINDS, pushMessage } from "../functions/_lib/app/push.js";
import { SCOPE_FCM, serviceAccount, googleCall } from "../functions/_lib/app/google.js";

const arg = (name, fallback = "") => { const i = process.argv.indexOf(`--${name}`); return i > 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback; };
const keyPath = arg("key"), token = arg("token"), kind = arg("kind", "test"), name = arg("name", "Test");
if (!keyPath || !token || !PUSH_KINDS[kind]) {
  console.error(`usage: node scripts/push-send-test.mjs --key <service-account.json> --token <fcm token> [--kind ${Object.keys(PUSH_KINDS).join("|")}] [--name <codename>]`);
  process.exit(2);
}
const env = { FCM_SERVICE_ACCOUNT: fs.readFileSync(keyPath, "utf8") };
const account = serviceAccount(env, "FCM_SERVICE_ACCOUNT");
if (!account || !account.projectId) { console.error("The file is not a service-account JSON key with a project_id."); process.exit(1); }
const r = await googleCall(env, account, SCOPE_FCM, "POST", `https://fcm.googleapis.com/v1/projects/${account.projectId}/messages:send`, pushMessage(token, kind, { ref: "cli-test", args: [name] }));
console.log(r.status === 200 ? `sent (FCM answered 200) to project ${account.projectId}` : `FCM answered ${r.status}: ${JSON.stringify(r.body && r.body.error ? { status: r.body.error.status, message: r.body.error.message } : r.body)}`);
process.exit(r.status === 200 ? 0 : 1);
