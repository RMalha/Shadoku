// Regression checks for the website's 2026-11-29 full check that run in plain node (the browser checks are game/audit/full-check-2026-11-29/scripts/repro/).   npm run test:site
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC = path.join(ROOT, "src");
let n = 0; const bad = [];
const ok = (what, cond) => { n++; if (!cond) bad.push(what); };
const en = JSON.parse(fs.readFileSync(path.join(SRC, "locales", "en.json"), "utf8"));

// loc-01 / site-05: every literal t("key") call in the site's screens has its key in en.json (so translators receive it)
const LOCAL_ONLY = new Set(["daily.previews"]); // a local-testing key, never shown to players
for (const f of fs.readdirSync(SRC).filter((f) => /^Shadoku.*\.jsx$|^umbra\.jsx$/.test(f))) {
  const s = fs.readFileSync(path.join(SRC, f), "utf8");
  for (const m of s.matchAll(/\bt\(\s*"([A-Za-z][\w.]*)"/g)) {
    const k = m[1], full = /^[A-Z]/.test(k) || k.startsWith("ui.") ? k : "ui." + k;
    ok(`${f}: t("${k}") has no key ${full} in en.json`, full in en || LOCAL_ONLY.has(k));
  }
}
ok("ui.propInspector.corpseRule is in en.json", /occupied/i.test(en["ui.propInspector.corpseRule"] || ""));

// appb-10: the merge question's dialog texts (src/sync.js draws it; the old window.confirm is gone)
for (const k of ["title", "yes", "no", "one", "other"]) ok(`ui.sync.merge.${k} in en.json`, !!en[`ui.sync.merge.${k}`]);
ok("sync.js no longer calls window.confirm", !/window\.confirm\(/.test(fs.readFileSync(path.join(SRC, "sync.js"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "")));

// ux-02: the shared dialog focus hook exists and the Sign In modal and the game's Settings and How-to dialogs use it
const dlgHook = fs.readFileSync(path.join(SRC, "dialogFocus.js"), "utf8");
ok("dialogFocus.js traps Tab and restores focus", /e\.key !== "Tab"/.test(dlgHook) && /opener\.focus/.test(dlgHook));
ok("Modal (ShadokuHome) uses useDialogFocus", /useDialogFocus\(\)/.test(fs.readFileSync(path.join(SRC, "ShadokuHome.jsx"), "utf8")));
ok("SettingsPanel and HowTo use useDialogFocus", (fs.readFileSync(path.join(SRC, "ShadokuGame.jsx"), "utf8").match(/useDialogFocus\(\)/g) || []).length >= 2);
// site-06: no AudioContext is made before the visitor has acted on the page
const snd = fs.readFileSync(path.join(SRC, "sound.js"), "utf8");
ok("sound.js waits for a user gesture", /userActivation/.test(snd) && /!userActive\(\)/.test(snd));

console.log(`${n} checks, ${bad.length} failed`);
bad.forEach((b) => console.log("  FAIL " + b));
process.exit(bad.length ? 1 : 0);
