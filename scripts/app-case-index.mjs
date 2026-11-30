// Writes the SQL that fills the app backend's `case_index` table (migrations/0001_app_wallet.sql) from the engine's case files:
// the server's own list of the bundled cases and their difficulty. A solve pays by this table, never by what the phone says,
// and a case that is not in it pays nothing. Same folders as scripts/app-pack.mjs:
//   engine/puzzles/shadoku_tutorial.json        mode tutorial
//   engine/puzzles (case1-10), puzzles_multi    mode classic
//   engine/puzzles_app                          mode story (its lesson boards, the cases with a "lesson" field: mode tutorial), once that folder exists
// Dailies are not listed: the weekday plan prices them (functions/_lib/app/economy.js dailyCase).
// The same file also fills `case_answers` (migration 0016, the solve proof: functions/_lib/app/proof.js): the answer of every
// case above AND of every daily in engine/puzzles_daily (plus any folder given with --dailies, e.g. the cloud release clone's).
// Apply migration 0016 first, or pass --no-answers.
//
//   node scripts/app-case-index.mjs                      writes .wrangler/app_case_index.sql
//   node scripts/app-case-index.mjs --out some/file.sql
//   node scripts/app-case-index.mjs --dailies ../shadoku_daily/engine/puzzles_daily     answers of more dailies
//   node scripts/app-case-index.mjs --answers-only --dailies <dir>                     only case_answers (a day's release)
//   npx wrangler d1 execute shadoku --local  --file .wrangler/app_case_index.sql     (then --remote for production)
// Run it again whenever the bundled cases change. A case that left the bundle is switched off (active = 0), never deleted.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { answerOf } from "../functions/_lib/app/proof.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ENGINE = path.join(ROOT, "engine");

const caseFiles = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.startsWith("shadoku_") && f.endsWith(".json")).sort().map((f) => path.join(dir, f)) : []);
const quote = (s) => `'${String(s).replace(/'/g, "''")}'`;

/** → [{ caseId, mode, difficulty, size, people, sha256 }] for every case the app bundles (dailies aside). */
export function caseIndex() {
  const out = new Map();
  const add = (file, modeOf) => {
    const raw = fs.readFileSync(file);
    const c = JSON.parse(raw.toString("utf8"));
    if (c.daily) return;
    if (typeof c.id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(c.id)) throw new Error(`app-case-index: ${file} has no usable id`);
    if (out.has(c.id)) throw new Error(`app-case-index: case id ${c.id} appears twice`);
    const size = Number.isInteger(c.size) ? c.size : Array.isArray(c.rooms) ? Math.max(c.rooms.length, c.rooms[0].length) : 0;
    if (!c.difficulty || !size) throw new Error(`app-case-index: ${file} has no difficulty or size`);
    out.set(c.id, { caseId: c.id, mode: modeOf(c), difficulty: c.difficulty, size, people: Array.isArray(c.suspects) ? c.suspects.length : 0, sha256: crypto.createHash("sha256").update(raw).digest("hex") });
  };
  // The website's frozen initiation is the one case labelled "Tutorial". A Story tutorial is a lesson board: labelled "Very Easy",
  // told apart by its "lesson" field (engine LESSONS, written by export()), never by the label.
  for (const dir of ["puzzles", "puzzles_multi"]) for (const f of caseFiles(path.join(ENGINE, dir))) add(f, (c) => (c.difficulty === "Tutorial" ? "tutorial" : "classic"));
  for (const f of caseFiles(path.join(ENGINE, "puzzles_app"))) add(f, (c) => (c.lesson ? "tutorial" : "story"));
  return [...out.values()];
}

/**
 * → [{ caseId, answer, sha256 }] for the solve proof: every bundled case (as caseIndex) and every daily in engine/puzzles_daily
 * and in `dailyDirs`. Throws on a case whose answer cannot be read (proof.js answerOf): a case the server could not check.
 */
export function caseAnswers({ dailyDirs = [], bundled = true } = {}) {
  const out = new Map();
  const add = (file) => {
    const raw = fs.readFileSync(file);
    const c = JSON.parse(raw.toString("utf8"));
    if (typeof c.id !== "string" || !/^[A-Za-z0-9_-]{1,80}$/.test(c.id)) throw new Error(`app-case-index: ${file} has no usable id`);
    const answer = answerOf(c);
    if (!answer) throw new Error(`app-case-index: ${file} does not say where everyone is (no answer for the solve proof)`);
    const sha256 = crypto.createHash("sha256").update(raw).digest("hex");
    const had = out.get(c.id);
    if (had && had.sha256 !== sha256) throw new Error(`app-case-index: case id ${c.id} appears twice with different files`);
    out.set(c.id, { caseId: c.id, answer, sha256 });
  };
  if (bundled) {
    for (const dir of ["puzzles", "puzzles_multi", "puzzles_app"]) for (const f of caseFiles(path.join(ENGINE, dir))) add(f);
  }
  for (const dir of [path.join(ENGINE, "puzzles_daily"), ...dailyDirs]) for (const f of caseFiles(dir)) add(f);
  return [...out.values()];
}

/** The SQL that writes those answers (an answer that changed is replaced: a case file regenerated under its id). */
export function caseAnswersSql(answers, now = Date.now()) {
  return answers.map((a) =>
    `INSERT INTO case_answers (case_id, answer, sha256, updated) VALUES (${quote(a.caseId)}, ${quote(JSON.stringify(a.answer))}, ${quote(a.sha256)}, ${Math.trunc(now)}) ` +
    "ON CONFLICT (case_id) DO UPDATE SET answer = excluded.answer, sha256 = excluded.sha256, updated = excluded.updated WHERE case_answers.sha256 <> excluded.sha256;",
  ).join("\n") + (answers.length ? "\n" : "");
}

export function caseIndexSql(cases) {
  const lines = ["-- generated by scripts/app-case-index.mjs: do not edit"];
  for (const c of cases) {
    lines.push(
      `INSERT INTO case_index (case_id, mode, difficulty, size, people, sha256, active) VALUES (${quote(c.caseId)}, ${quote(c.mode)}, ${quote(c.difficulty)}, ${c.size}, ${c.people}, ${quote(c.sha256)}, 1) ` +
      "ON CONFLICT (case_id) DO UPDATE SET mode = excluded.mode, difficulty = excluded.difficulty, size = excluded.size, people = excluded.people, sha256 = excluded.sha256, active = 1;",
    );
  }
  lines.push(`UPDATE case_index SET active = 0 WHERE case_id NOT IN (${cases.map((c) => quote(c.caseId)).join(", ") || "''"});`);
  return lines.join("\n") + "\n";
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv, i = argv.indexOf("--out");
  const out = path.resolve(i > 0 && argv[i + 1] ? argv[i + 1] : path.join(ROOT, ".wrangler", "app_case_index.sql"));
  const dailyDirs = argv.flatMap((a, k) => (a === "--dailies" && argv[k + 1] ? [path.resolve(argv[k + 1])] : []));
  const answersOnly = argv.includes("--answers-only"), noAnswers = argv.includes("--no-answers");
  const cases = answersOnly ? [] : caseIndex();
  if (!answersOnly && !cases.length) throw new Error("app-case-index: no cases found in engine/");
  const answers = noAnswers ? [] : caseAnswers({ dailyDirs, bundled: !answersOnly });
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, (answersOnly ? "-- generated by scripts/app-case-index.mjs --answers-only: do not edit\n" : caseIndexSql(cases)) + caseAnswersSql(answers), "utf8");
  const by = (k) => Object.entries(cases.reduce((m, c) => ({ ...m, [c[k]]: (m[c[k]] || 0) + 1 }), {})).map(([name, count]) => `${count} ${name}`).join(", ");
  console.log(`[app-case-index] ${cases.length} cases${cases.length ? ` (${by("mode")}; ${by("difficulty")})` : ""}, ${answers.length} answers -> ${path.relative(ROOT, out)}`);
}
