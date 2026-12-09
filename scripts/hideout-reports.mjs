// Prints the SQL to look at and clear reported shared hideouts (migration 0018 hideout_reports; functions/_lib/app/gallery.js). It writes
// nothing: the author runs the printed SQL himself. A shared hideout reported by 3 different players since the author last cleared it is
// hidden from Social's gallery for everyone (its owner still sees it); clearing it counts only the reports made after.
//
//   node scripts/hideout-reports.mjs                   the SQL that lists reported hideouts: owner id, Codename (when the ranking knows it),
//                                                      shared or not, reports since the last clear, all reports, hidden, the room names
//   node scripts/hideout-reports.mjs --clear <id>      looked at, it is fine: it shows again (the reports so far stop counting)
//   node scripts/hideout-reports.mjs --unshare <id>    not fine: switch its sharing off (its owner can switch it on again; rename the
//                                                      rooms first if that is the trouble) and clear it
// then:
//   node scripts/hideout-reports.mjs > .wrangler/reports.sql
//   npx wrangler d1 execute shadoku --local  --file .wrangler/reports.sql     (the local database)
//   npx wrangler d1 execute shadoku --remote --file .wrangler/reports.sql     (production: the author only)
// <id> is the account id the list shows (e.g. google:1234…), quoted on the command line if the shell needs it.
import { fileURLToPath } from "node:url";
import path from "node:path";

export const HIDE_AT = 3; // functions/_lib/app/gallery.js GALLERY_HIDE_AT
const quote = (s) => `'${String(s).replace(/'/g, "''")}'`;
const ID_RE = /^[A-Za-z0-9_:.@-]{1,200}$/;

/** argv → { list: true } | { clear: id } | { unshare: id } (throws with the reason on a bad option). */
export function parseArgs(argv) {
  if (!argv.length) return { list: true };
  const [a, v, ...rest] = argv;
  if (rest.length || !["--clear", "--unshare"].includes(a)) throw new Error("usage: hideout-reports.mjs [--clear <account id> | --unshare <account id>]");
  if (typeof v !== "string" || !ID_RE.test(v)) throw new Error(`${a} needs an account id (as the list shows it)`);
  return { [a.slice(2)]: v };
}

/** The SQL for parsed options; `now`: the time a clear is stamped with (ms). */
export function reportsSql(o, now = Date.now()) {
  if (o.clear) return `UPDATE hideouts SET reports_cleared = ${now} WHERE account_id = ${quote(o.clear)};\n`;
  if (o.unshare) return `UPDATE hideouts SET public = 0, reports_cleared = ${now} WHERE account_id = ${quote(o.unshare)};\n`;
  return `SELECT h.account_id AS owner, (SELECT p.codename FROM players p WHERE p.id = h.account_id) AS codename, h.public AS shared,
  (SELECT COUNT(*) FROM hideout_reports x WHERE x.owner = h.account_id AND x.at > h.reports_cleared) AS since_clear,
  (SELECT COUNT(*) FROM hideout_reports x WHERE x.owner = h.account_id) AS reports,
  (SELECT COUNT(*) FROM hideout_reports x WHERE x.owner = h.account_id AND x.at > h.reports_cleared) >= ${HIDE_AT} AS hidden,
  datetime((SELECT MAX(x.at) FROM hideout_reports x WHERE x.owner = h.account_id) / 1000, 'unixepoch') AS last_report,
  COALESCE((SELECT group_concat(CASE WHEN r.name = '' THEN '(Room ' || r.room || ')' ELSE r.name END, ' | ') FROM hideout_rooms r WHERE r.account_id = h.account_id), '(Room 1)') AS rooms
FROM hideouts h WHERE EXISTS (SELECT 1 FROM hideout_reports x WHERE x.owner = h.account_id AND x.at > h.reports_cleared)
ORDER BY since_clear DESC, last_report DESC;\n`;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.stdout.write(reportsSql(parseArgs(process.argv.slice(2))));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
