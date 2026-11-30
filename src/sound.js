// Sound effects, shared by the website's game and the Android app (the app imports this file through "@site" and plugs its own engine in).
//
//   SFX        what each sound id is: its volume, the shortest gap between two plays (a drag of pencil notes must not machine-gun) and how
//              much the pitch may wander between plays (so a tap repeated ten times does not sound like a stuck key)
//   sfx(id)    plays a sound. On the website it goes through a small Web Audio player of its own, only while the game's ⚙ Settings >
//              General > Sound effects is on (off by default: "shadoku-settings".sound, setSiteSound). In the app it goes to the app's
//              engine (setSoundHost, app/src/audio/engine.js), which applies the app's own switches; the game's switch is then hidden.
//   gameSfx    what the game plays for each of its events (ShadokuGame.jsx emit): placing, lifting, pencil marks, hints, a clash, a wrong
//              Submit, a solved contract.
//
// The files are public/audio/sfx/<id>-<n>.ogg (Opus) and .m4a (AAC, for browsers with no Ogg Opus), n = 1..count, made by
// app/scripts/audio-pack.mjs from the sources in app/scripts/audio-sources.json, which also writes ./sfxFiles.json ({ id: count }) and
// the licences (public/audio/LICENSES.md, app/src/assets/audio/LICENSES.md). A sound with no file, a browser with no Web Audio, a
// failed fetch or decode: silence, never an error (the standalone bundle, src/bundle.py, has no audio folder at all).
import FILES from "./sfxFiles.json";

/** id -> { vol 0..1, gap ms, wobble (pitch spread, fraction of 1) }. Ids the game plays are first; the app's own follow. */
export const SFX = {
  select: { vol: 0.35, gap: 60, wobble: 0.04 }, // a scapegoat card picked (website only: in the app the tap of the button is enough)
  place: { vol: 0.8, gap: 50, wobble: 0.05 }, // a scapegoat set down on a tile
  lift: { vol: 0.6, gap: 50, wobble: 0.05 }, // taken off the board
  pencil: { vol: 0.3, gap: 70, wobble: 0.08 }, // a note, a light, an X, a symbol (also each tile of a drag)
  erase: { vol: 0.45, gap: 70, wobble: 0.06 },
  eraseAll: { vol: 0.6, gap: 300, wobble: 0 },
  undo: { vol: 0.4, gap: 60, wobble: 0.03 },
  page: { vol: 0.5, gap: 200, wobble: 0.03 }, // the hint panel opens
  hint: { vol: 0.55, gap: 200, wobble: 0 }, // a hint's first rung is read
  conflict: { vol: 0.6, gap: 250, wobble: 0 }, // a placement that makes two scapegoats see each other
  wrong: { vol: 0.75, gap: 400, wobble: 0 }, // Submit with mistakes
  solved: { vol: 0.85, gap: 1500, wobble: 0 }, // the contract is closed (a short jingle)
  // the app's own (app/src/audio/engine.js and the screens that call it)
  tap: { vol: 0.35, gap: 40, wobble: 0.05 },
  toggle: { vol: 0.4, gap: 60, wobble: 0.03 },
  open: { vol: 0.4, gap: 150, wobble: 0.03 }, // a pop-up drops in
  close: { vol: 0.35, gap: 150, wobble: 0.03 },
  envelope: { vol: 0.7, gap: 600, wobble: 0.02 }, // the seal cracks and the flap opens
  coin: { vol: 0.55, gap: 0, wobble: 0.06 }, // one clink: coins arriving play a few (engine.js)
  achievement: { vol: 0.7, gap: 800, wobble: 0 },
  reward: { vol: 0.7, gap: 800, wobble: 0 }, // the Daily Reward and a quest claimed (their claim buttons come in phase 9)
  "card.common": { vol: 0.6, gap: 80, wobble: 0.04 }, // a pack's card turned over, by rarity
  "card.rare": { vol: 0.7, gap: 80, wobble: 0 },
  "card.epic": { vol: 0.75, gap: 80, wobble: 0 },
  "card.legendary": { vol: 0.85, gap: 80, wobble: 0 },
  "duel.tick": { vol: 0.55, gap: 300, wobble: 0 }, // 3, 2, 1
  "duel.go": { vol: 0.7, gap: 500, wobble: 0 },
  "duel.win": { vol: 0.85, gap: 1000, wobble: 0 },
  "duel.loss": { vol: 0.7, gap: 1000, wobble: 0 },
  "duel.draw": { vol: 0.7, gap: 1000, wobble: 0 },
};

/** How many recorded takes a sound has (0: none yet, it stays silent). */
export const takesOf = (id) => (FILES && Number.isInteger(FILES[id]) ? FILES[id] : 0);

/** The game's event -> the sound it plays, or null. `hosted`: the app is playing (its own tap sounds cover the scapegoat cards). */
export function gameSoundFor(ev, hosted = false) {
  switch (ev && ev.type) {
    case "select": return hosted ? null : "select";
    case "place": return "place";
    case "unplace": return "lift";
    case "note": case "mark": case "light": case "cross": return "pencil";
    case "erase": return ev.all ? "eraseAll" : "erase";
    case "undo": case "redo": return "undo";
    case "hint": return ev.open ? "page" : null;
    case "hintUse": return "hint";
    case "conflict": return "conflict";
    case "verdict": return "wrong";
    case "solved": return "solved";
    default: return null;
  }
}

/* ---- the player (the website's, and the core the app's engine reuses) ---- */

/** Which file type this browser decodes: Ogg Opus where it can (smaller), else AAC in M4A. */
export function audioExt() {
  try {
    const a = typeof Audio === "function" ? new Audio() : null;
    return a && a.canPlayType('audio/ogg; codecs="opus"') ? "ogg" : "m4a";
  } catch { return "m4a"; }
}

/**
 * A sound effect player over a Web Audio context.
 *   context()   -> the AudioContext (made on first need) or null
 *   output()    -> the node sounds go into
 *   url(id, n)  -> the file of take n (1-based) of `id`, or null
 *   enabled()   -> may it play right now
 * → { play(id, { vol, rate, delay }), preload(ids) }
 */
export function createSfxPlayer({ context, output, url, enabled }) {
  const buffers = new Map(); // "id-n" -> AudioBuffer | Promise | null (failed)
  const lastAt = new Map(), lastTake = new Map();
  const load = (id, n) => {
    const k = `${id}-${n}`;
    if (buffers.has(k)) return buffers.get(k);
    const ctx = context(), src = url(id, n);
    if (!ctx || !src || typeof fetch !== "function") { buffers.set(k, null); return null; }
    const p = fetch(src)
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error(String(r.status)))))
      .then((data) => new Promise((res, rej) => { const q = ctx.decodeAudioData(data, res, rej); if (q && q.then) q.then(res, rej); }))
      .then((b) => { buffers.set(k, b); return b; })
      .catch(() => { buffers.set(k, null); return null; });
    buffers.set(k, p);
    return p;
  };
  const start = (ctx, buf, spec, { vol = 1, rate = 1, delay = 0 } = {}) => {
    try {
      const src = ctx.createBufferSource(), g = ctx.createGain();
      src.buffer = buf;
      const w = spec.wobble || 0;
      src.playbackRate.value = rate * (w ? 1 + (Math.random() * 2 - 1) * w : 1);
      g.gain.value = Math.max(0, Math.min(1.5, (spec.vol ?? 1) * vol));
      src.connect(g); g.connect(output());
      src.start(ctx.currentTime + Math.max(0, delay));
    } catch { /* a closed or broken context: silence */ }
  };
  return {
    play(id, opts = {}) {
      const spec = SFX[id], takes = takesOf(id);
      if (!spec || !takes || !enabled()) return false;
      const now = Date.now();
      if (spec.gap && now - (lastAt.get(id) || 0) < spec.gap && !opts.delay) return false;
      lastAt.set(id, now);
      const ctx = context();
      if (!ctx || ctx.state === "closed") return false;
      let n = 1 + Math.floor(Math.random() * takes); // a different take from the last one when there are several
      if (takes > 1 && n === lastTake.get(id)) n = (n % takes) + 1;
      lastTake.set(id, n);
      const b = load(id, n);
      if (b && typeof b.then === "function") b.then((buf) => { if (buf && enabled()) start(ctx, buf, spec, opts); }); // first play: once decoded
      else if (b) start(ctx, b, spec, opts);
      return true;
    },
    /** Fetches and decodes every take of `ids` ahead of the first play. */
    preload(ids = Object.keys(SFX)) { ids.forEach((id) => { for (let n = 1; n <= takesOf(id); n++) load(id, n); }); },
  };
}

/* ---- the website's own player, and the app's host ---- */

let host = null; // the app's engine: { play(id, opts) }
let siteOn = false;
let site = null, siteCtx = null;
const siteContext = () => {
  if (siteCtx) return siteCtx;
  try { const AC = window.AudioContext || window.webkitAudioContext; siteCtx = AC ? new AC() : null; } catch { siteCtx = null; }
  return siteCtx;
};
const sitePlayer = () => {
  if (site) return site;
  const ext = audioExt();
  site = createSfxPlayer({
    context: siteContext,
    output: () => siteCtx.destination,
    url: (id, n) => `/audio/sfx/${id}-${n}.${ext}`,
    enabled: () => siteOn,
  });
  return site;
};

/** The app's engine takes over every sfx() (called once, before the first render). */
export function setSoundHost(h) { host = h || null; }
/** Is the app playing (the game's own Sound switch is then hidden: the app's Settings hold it)? */
export const hasSoundHost = () => Boolean(host);

/** Has the visitor tapped or pressed a key on this page yet? A browser only lets audio start after that (an AudioContext made earlier logs a warning). */
const userActive = () => { try { return navigator.userActivation ? navigator.userActivation.hasBeenActive : true; } catch { return true; } };
let preloaded = false;
const wake = () => {
  const ctx = siteContext();
  if (ctx && ctx.state === "suspended") ctx.resume().catch(() => {});
  if (!preloaded) { preloaded = true; sitePlayer().preload(["place", "lift", "pencil", "solved"]); }
};

/** The website's switch (the game's Settings). On wakes the audio only once the visitor has acted on the page (the switch is a tap, so then
 *  it does at once); a saved "on" at page load just remembers it, and the first sound after a tap wakes the audio. */
export function setSiteSound(on) {
  siteOn = Boolean(on);
  if (!siteOn || host || !userActive()) return;
  wake();
}

/** Plays sound `id` (SFX). → whether it was started. */
export function sfx(id, opts) {
  try {
    if (host) return host.play(id, opts) !== false;
    if (!siteOn || !userActive()) return false; // no tap yet: the browser would refuse the audio
    wake(); // every game event is a tap or a key: the browser allows it
    return sitePlayer().play(id, opts);
  } catch { return false; }
}

/** The game's events (ShadokuGame.jsx emit) as sounds. */
export function gameSfx(ev) {
  const id = gameSoundFor(ev, Boolean(host));
  if (id) sfx(id);
}
