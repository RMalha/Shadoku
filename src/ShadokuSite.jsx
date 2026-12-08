/* eslint-disable react/prop-types */
/**
 * ShadokuSite.jsx — www.shadoku.net, the game's front door (the author, 2026-12-08). The game itself lives in the app: its browser build at
 * GAME_URL (https://app.shadoku.net/) and the Android app on Google Play (PLAY_URL). src/App.jsx renders this; the old in-site game shell
 * (ShadokuApp.jsx) is kept for the standalone bundle (src/bundle.py) only.
 *
 *   /                 Home: the landing page as it was, with the author's drawn envelope (DrawnEnvelope) instead of the contract envelope
 *                     and no sign-in card. The envelope opens the game; on an Android phone it opens to the letter (AppLetter).
 *   /play             Play: the game (window.location: GAME_URL); an Android phone stays here and reads the letter (PlayLetterPage)
 *   /about /contact   plain pages (ShadokuPages.jsx)
 *   /legal (/privacy) /delete-account   the legal pages the Play Store listing links to
 *   every old game address (/play/<name>, /daily, /profile[/…], /community[/…], /test/umbra): the game, the same way (replace, so Back
 *                     does not bounce off this site); an Android phone gets the letter at /play
 *   anything else     Home
 *   /app/auth/return* static files (public/app/auth), never this router (public/_redirects serves them as they are)
 *
 * The menu's pages are SITE_PAGES (ShadokuHome.jsx); a new page (the Book, later) is an entry there and a line in PAGES below.
 * APP_LETTER (src/platform.js): an Android phone, or any tab opened with ?phonegate=preview (to try the letter on a computer).
 */
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import ShadokuHome, { ShadokuProviders, pushPath, useLang } from "./ShadokuHome.jsx";
import { AboutPage, ContactPage, LegalPage, DeleteAccountPage, Page, usePageTitle } from "./ShadokuPages.jsx";
import { APP_LETTER, GAME_URL, PLAY_URL, appLink } from "./platform.js";
// The author's drawn manila envelope, sealed and open with the letter out: copies of app/src/assets/envelopes/manila-stage1 and -stage5
// (the public release branch has no app/ folder, so the site keeps its own two copies; redraw both places together).
import ENV_CLOSED from "./assets/envelopes/manila-stage1.webp";
import ENV_OPEN from "./assets/envelopes/manila-stage5.webp";

/* ═════════════════════════ ROUTER ═════════════════════════ */
/** The pages this site draws, by address (lower case, no trailing slash). */
const PAGES = { "/": "home", "/play": "play", "/about": "about", "/contact": "contact", "/legal": "legal", "/privacy": "legal", "/delete-account": "deleteAccount" };
/** The old game's addresses: they all lead into the game now. */
const GAME_RE = /^\/(play|daily|profile|community|test)(\/|$)/;
const normalise = (p) => (String(p || "/").replace(/\/+$/, "") || "/").toLowerCase();
/** "home" | "play" | "about" | … | "game" (an old game address) */
export const siteView = (p) => { const n = normalise(p); return PAGES[n] || (GAME_RE.test(n) ? "game" : "home"); };
/** True when `p` leads into the game (Play and every old game address). */
const toGame = (p) => { const v = siteView(p); return v === "play" || v === "game"; };
/** The address shown for `p`: a page's own, /play for any game address (the letter), "/" for anything unknown. */
const canonical = (p) => {
  const n = normalise(p), v = siteView(n);
  if (v === "game") return "/play";
  if (v === "home") return "/";
  return n;
};
const currentPath = () => { try { return window.location.pathname; } catch { return "/"; } };

function useSiteRoute() {
  const [path, setPath] = useState(currentPath);
  useEffect(() => {
    const onPop = () => setPath(currentPath());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  /** Opens `to`: into the game with a full page load (an Android phone: the letter at /play), any other page in place. */
  const go = useCallback((to) => {
    if (toGame(to) && !APP_LETTER) { window.location.assign(GAME_URL); return; }
    const next = canonical(to);
    if (next !== currentPath()) pushPath(next);
    setPath(next);
    try { window.scrollTo(0, 0); } catch { /* noop */ }
  }, []);
  return [path, go];
}

/* ═════════════════════════ THE DRAWN ENVELOPE ═════════════════════════ */
/**
 * Home's envelope: the author's sealed manila envelope. A click opens the game (a plain link to GAME_URL); on an Android phone the
 * envelope opens in place to the letter that sends the player to Google Play.
 */
export function DrawnEnvelope() {
  const { t } = useLang();
  const [open, setOpen] = useState(false);
  if (open) return <div id="sh-envelope" className="sh-denv"><AppLetter focus /></div>;
  const art = <img src={ENV_CLOSED} alt="" width="724" height="542" draggable="false" />;
  return (
    <div id="sh-envelope" className="sh-denv">
      {APP_LETTER ? <>
        <button type="button" className="sh-denv-art" onClick={() => setOpen(true)} aria-label={t("hub.open")}>{art}</button>
        <button type="button" className="sh-btn sh-denv-go" onClick={() => setOpen(true)}>{t("hub.open")}</button>
      </> : <>
        <a className="sh-denv-art" href={GAME_URL} aria-label={t("env.aria")}>{art}</a>
        <p className="sh-denv-prompt sh-type">{t("env.prompt")}</p>
        <a className="sh-btn sh-denv-go" href={GAME_URL}>{t("about.play")}</a>
      </>}
    </div>
  );
}

/**
 * The letter out of the open envelope (an Android phone's browser): the game is played in the Google Play app. The main button is the
 * Play Store page; "Open the app" is Chrome's intent link for players who have it (its path is under /app/, the address the app's App
 * Link answers: any other path would always fall back to the Play Store).
 */
export function AppLetter({ focus = false }) {
  const { t } = useLang();
  const ref = useRef(null);
  useEffect(() => { if (focus) ref.current?.focus({ preventScroll: true }); }, [focus]);
  return (
    <div className="sh-letter">
      <img className="sh-letter-env" src={ENV_OPEN} alt="" width="682" height="688" draggable="false" />
      <article className="sh-paper sh-letter-paper" aria-labelledby="sh-letter-h">
        <span className="sh-tape" aria-hidden="true" />
        <h2 id="sh-letter-h" className="sh-type" tabIndex={-1} ref={ref}>{t("site.letter.title")}</h2>
        <p>{t("site.letter.text")}</p>
        <div className="sh-letter-cta">
          <a className="sh-btn" href={PLAY_URL} target="_blank" rel="noopener noreferrer">{t("appGate.get")}</a>
          <a className="sh-btn ghost" href={appLink("/app/")}>{t("site.letter.open")}</a>
        </div>
        <p className="sh-letter-note">{t("site.letter.desktop")}</p>
        <p className="sh-letter-sign sh-type">— {t("site.letter.sign")}</p>
      </article>
    </div>
  );
}

/** /play on an Android phone (and every old game address there): the open envelope and its letter. */
function PlayLetterPage({ go }) {
  usePageTitle("page.appGate");
  return (
    <Page go={go} current="/play">
      <div className="sh-denv sh-denv-page"><AppLetter /></div>
    </Page>
  );
}

/** A game address on a computer: the page is being replaced by the game; the link is there should the browser not follow. */
function OpeningGame({ go }) {
  const { t } = useLang();
  usePageTitle("page.play");
  return (
    <Page go={go} current="/play">
      <p className="sh-page-lead sh-opening"><a className="sh-link" href={GAME_URL}>{t("site.opening")}</a></p>
    </Page>
  );
}

/* ═════════════════════════ ROOT ═════════════════════════ */
export default function ShadokuSite({ screenshots }) {
  const [path, go] = useSiteRoute();
  const view = siteView(path);
  const leaving = (view === "play" || view === "game") && !APP_LETTER;
  useLayoutEffect(() => { // an address into the game, opened here: on to the game (replace: Back must not bounce off this page again)
    if (leaving) window.location.replace(GAME_URL);
  }, [leaving]);
  useEffect(() => { // an old or unknown address: the address bar shows the page that is really open
    const now = currentPath(), c = canonical(now);
    if (!leaving && c !== now) { try { window.history.replaceState(window.history.state, "", c + window.location.search + window.location.hash); } catch { /* noop */ } }
  }, [path, leaving]);
  useEffect(() => { // the page's canonical address for search engines (index.html only knows the home page)
    let link = document.querySelector('link[rel="canonical"]');
    if (!link) { link = document.createElement("link"); link.rel = "canonical"; document.head.appendChild(link); }
    link.href = "https://www.shadoku.net" + canonical(path);
  }, [path]);
  return (
    <ShadokuProviders onNav={go}>
      <style data-shadoku="site">{SITE_CSS}</style>
      {leaving ? <OpeningGame go={go} />
        : view === "play" || view === "game" ? <PlayLetterPage go={go} />
        : view === "about" ? <AboutPage go={go} />
        : view === "contact" ? <ContactPage go={go} />
        : view === "legal" ? <LegalPage go={go} />
        : view === "deleteAccount" ? <DeleteAccountPage go={go} />
        : <ShadokuHome onPlay={() => go("/play")} onNav={go} screenshots={screenshots} envelope={<DrawnEnvelope />} account={false} />}
    </ShadokuProviders>
  );
}

const SITE_CSS = `
.sh-denv{display:flex;flex-direction:column;align-items:center;gap:6px;margin:clamp(8px,2vw,18px) auto 0;width:min(560px,100%)}
.sh-denv-art{display:block;width:min(500px,86vw);padding:0;border:0;background:none;cursor:pointer;border-radius:18px;
  transform:rotate(-2deg);transition:transform .25s cubic-bezier(.3,.7,.3,1),filter .25s;filter:drop-shadow(0 18px 22px rgba(0,0,0,.55)) drop-shadow(0 0 26px rgba(217,155,38,.18))}
.sh-denv-art img{display:block;width:100%;height:auto;-webkit-user-drag:none;user-select:none}
.sh-denv-art:hover,.sh-denv-art:focus-visible{transform:rotate(0deg) translateY(-6px) scale(1.02);filter:drop-shadow(0 26px 26px rgba(0,0,0,.6)) drop-shadow(0 0 34px rgba(240,180,70,.45));outline:none}
.sh-denv-art:focus-visible{box-shadow:0 0 0 3px rgba(111,208,255,.7)}
.sh-denv-prompt{margin:8px 0 2px;color:var(--sh-brass);font-size:clamp(15px,2.2vw,19px);text-align:center}
.sh-denv-go{margin-top:8px;min-width:200px;min-height:46px;font-size:16px;text-decoration:none}
.sh-letter{display:flex;flex-direction:column;align-items:center;width:100%}
.sh-letter-env{display:block;width:min(240px,56vw);height:auto;filter:drop-shadow(0 14px 18px rgba(0,0,0,.55));animation:shEnvOpen .45s cubic-bezier(.3,.7,.3,1) both}
.sh-letter-paper{--rot:-.6deg;width:100%;margin-top:clamp(-46px,-8vw,-30px);text-align:center;animation:shLetterUp .55s .12s cubic-bezier(.3,.7,.3,1) both}
.sh-letter-paper h2{margin:.2em 0 .5em;font-size:clamp(24px,4.4vw,34px);line-height:1.15;color:var(--sh-crimson);outline:none}
.sh-letter-paper p{font-size:clamp(16px,2.1vw,19px)}
.sh-letter-cta{display:flex;flex-direction:column;align-items:center;gap:10px;margin:18px 0 16px}
.sh-letter-cta .sh-btn{min-width:min(280px,100%);min-height:48px;font-size:16px;text-decoration:none;white-space:normal;text-align:center}
.sh-letter-paper .sh-btn.ghost{color:var(--sh-ink);border-color:rgba(43,38,32,.45);background:rgba(255,255,255,.35)}
.sh-letter-paper .sh-btn.ghost:hover{border-color:var(--sh-crimson);background:rgba(200,62,59,.08)}
.sh-letter-paper .sh-letter-note{font-size:14.5px!important;color:#5d5346;margin-bottom:.8em}
.sh-letter-sign{text-align:end;color:#5d5346;font-size:clamp(16px,2.2vw,19px)!important}
.sh-denv-page{margin-top:0}
.sh-story+.sh-homage{margin-top:clamp(40px,7vw,84px)} /* the sign-in card that used to sit between them is gone */
.sh-opening{margin-top:12vh}
@keyframes shEnvOpen{from{opacity:0;transform:scale(.9) rotate(-3deg)}to{opacity:1;transform:none}}
@keyframes shLetterUp{from{opacity:0;transform:translateY(40px) rotate(var(--rot))}to{opacity:1;transform:rotate(var(--rot))}}
@media (prefers-reduced-motion:reduce){.sh-denv-art{transition:none}.sh-letter-env,.sh-letter-paper{animation:none}}
`;
