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

// The front door (2026-12-08): the website keeps Home, Play, About, Contact and the legal pages; the game and its accounts live in the app
const read = (f) => fs.readFileSync(path.join(SRC, f), "utf8");
const code = (f) => read(f).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const plat = read("platform.js"), site = code("ShadokuSite.jsx"), home = code("ShadokuHome.jsx");
ok("platform.js: GAME_URL is https://app.shadoku.net/", /export const GAME_URL = "https:\/\/app\.shadoku\.net\/";/.test(plat));
ok("platform.js: APP_LETTER follows IS_ANDROID_PHONE", /export const APP_LETTER = IS_ANDROID_PHONE\b/.test(plat));
ok("App.jsx renders ShadokuSite (the front door), not the old game shell", /<ShadokuSite\b/.test(code("App.jsx")) && !/ShadokuApp/.test(code("App.jsx")));
const sitePages = (/export const SITE_PAGES = (\[[^\n]*\]);/.exec(home) || [])[1] || "";
ok("SITE_PAGES is Home, Play, About, Contact", sitePages === '[{ to: "/", key: "pHome" }, { to: "/play", key: "play" }, { to: "/about", key: "about" }, { to: "/contact", key: "contact" }]');
ok("the header has no sign-in (HeaderControls is the language only)", /export function HeaderControls\(\) \{\s*return <div className="sh-controls"><LanguageSelector \/><\/div>;/.test(home));
ok("the menu has no Initiation, Daily or Community entries", !/nav\.pInitiation|nav\.pDaily|pCommunity/.test((/export function SiteMenu[\s\S]*?\n\}\n/.exec(home) || [""])[0]));
ok("Home on the website has no Credentials card", /account=\{false\}/.test(site));
ok("the router keeps /, /play, /about, /contact, /legal, /privacy, /delete-account", /const PAGES = \{ "\/": "home", "\/play": "play", "\/about": "about", "\/contact": "contact", "\/legal": "legal", "\/privacy": "legal", "\/delete-account": "deleteAccount" \};/.test(site));
ok("old game addresses lead into the game", /const GAME_RE = \/\^\\\/\(play\|daily\|profile\|community\|test\)/.test(site));
ok("Play opens the game with location.assign, an old address with location.replace, unless APP_LETTER", /toGame\(to\) && !APP_LETTER\) \{ window\.location\.assign\(GAME_URL\)/.test(site) && /window\.location\.replace\(GAME_URL\)/.test(site) && /&& !APP_LETTER;/.test(site));
ok("the drawn envelope is the author's art (src/assets/envelopes, copies of the app's manila-stage1 and -stage5)", site.includes('from "./assets/envelopes/manila-stage1.webp"') && site.includes('from "./assets/envelopes/manila-stage5.webp"'));
for (const n of ["manila-stage1.webp", "manila-stage5.webp"]) { // the public release branch has no app/ folder: compare only where it exists
  const mine = path.join(ROOT, "src", "assets", "envelopes", n), app = path.join(ROOT, "app", "src", "assets", "envelopes", n);
  ok(`${n}: the site's copy is the app's picture`, fs.existsSync(mine) && (!fs.existsSync(app) || fs.readFileSync(mine).equals(fs.readFileSync(app))));
}
ok("the letter's main button is the Google Play page", /href=\{PLAY_URL\}/.test(site));
for (const k of ["ui.nav.play", "ui.site.opening", "ui.site.toGame", "ui.site.letter.title", "ui.site.letter.text", "ui.site.letter.open", "ui.site.letter.desktop", "ui.site.letter.sign"]) ok(`${k} in en.json`, !!en[k]);
const sitemap = fs.readFileSync(path.join(ROOT, "public", "sitemap.xml"), "utf8");
ok("sitemap.xml lists only the kept pages", !/\/(daily|community|profile)\b/.test(sitemap) && ["/", "/play", "/about", "/contact", "/legal"].every((p) => sitemap.includes(`<loc>https://www.shadoku.net${p}</loc>`)));

console.log(`${n} checks, ${bad.length} failed`);
bad.forEach((b) => console.log("  FAIL " + b));
process.exit(bad.length ? 1 : 0);
