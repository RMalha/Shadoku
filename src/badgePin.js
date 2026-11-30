/**
 * badgePin.js — the one badge a player may pin on the avatar's chest (the author, 2026-11-25): an achievement badge they unlocked
 * or a membership badge, drawn like a pin on the clothing wherever the avatar's chest shows (AvatarFigure.jsx, app and website).
 * The avatar code carries it as a token (src/avatarCosmetics.js lookBadge / withBadge):
 *
 *   "a-<achievementId>-<tier>"   one tier of a laddered achievement: its emblem (BADGE_EMBLEMS) on that tier's blank (badgeMaterial)
 *   "m-member"            the Member badge          "m-golden"   the Golden Member badge
 *
 * Plain JS (no React, no JSON import) so a script can draw it too: the pictures and their measurements come in as `art`
 * ({ fit: src/badgeFit.json, pins: src/badgePins.json }, both made by scripts/badge-art.mjs; badgePinLoad.js loads them).
 * The same measurements place the emblem on the app's badges (app/src/screens/profile/ProfileParts.jsx Badge): emblemBox.
 */

/** The emblem of each achievement with a badge ladder (the same list as the app's achCatalog.js EMBLEMS; profile.test.js checks it). */
export const BADGE_EMBLEMS = Object.freeze({
  contracts: "CONTRACTS",
  contracts_very_easy: "VERY_EASY", contracts_easy: "EASY", contracts_medium: "MEDIUM", contracts_hard: "HARD", contracts_expert: "EXPERT",
  no_hints_very_easy: "NOHINT_VERY_EASY", no_hints_easy: "NOHINT_EASY", no_hints_medium: "NOHINT_MEDIUM", no_hints_hard: "NOHINT_HARD", no_hints_expert: "NOHINT_EXPERT",
  packs: "PACKS", infinite: "INFINITE", duel_played: "DUEL", duel_streak: "STREAK", duel_elo: "RANKING", hideout_size: "HIDEOUT",
});
/** The badge materials by ladder step (the app's achCatalog.js TIERS, the server's achievements.js MATERIALS), and the ladders that
 *  start further up (functions/_lib/app/achievements.js `ladder(targets, 4)`: their tier 1 is Bronze). */
export const BADGE_MATERIALS = Object.freeze(["PAPER", "PLASTIC", "WOOD", "METAL", "BRONZE", "SILVER", "GOLD", "DIAMOND", "PLATINUM", "SHADOW"]);
export const BADGE_LADDER_FROM = Object.freeze({ hideout_size: 4, duel_elo: 4 });
/** The blank of an achievement's tier (1-based), or null when the ladder has no such step. */
export function badgeMaterial(achievement, tier) {
  const from = Object.prototype.hasOwnProperty.call(BADGE_LADDER_FROM, achievement) ? BADGE_LADDER_FROM[achievement] : 0;
  return Number.isInteger(tier) && tier >= 1 ? BADGE_MATERIALS[from + tier - 1] || null : null;
}
/** An achievement token → { id, tier }, or null. */
export function achievementOfToken(token) {
  const m = typeof token === "string" ? /^a-([a-z0-9_]+)-([1-9]|10)$/.exec(token) : null;
  return m ? { id: m[1], tier: +m[2] } : null;
}
/** The membership badges: [blank, emblem]. TEMPORARY art: no membership badge has been drawn yet, so the emblem is the Shop's own
 *  Member / Golden Member picture (scripts/badge-art.mjs STAND_INS) until the author's Flow badges arrive. */
export const MEMBER_PINS = Object.freeze({ "m-member": ["SILVER", "MEMBER"], "m-golden": ["GOLD", "GOLDEN_MEMBER"] });

/** A token → what to draw: { blank, emblem }, or null (unknown or not drawable). */
export function pinParts(token) {
  if (typeof token !== "string") return null;
  if (Object.prototype.hasOwnProperty.call(MEMBER_PINS, token)) return { blank: MEMBER_PINS[token][0], emblem: MEMBER_PINS[token][1] };
  const a = achievementOfToken(token);
  const emblem = a && Object.prototype.hasOwnProperty.call(BADGE_EMBLEMS, a.id) ? BADGE_EMBLEMS[a.id] : null;
  const blank = emblem ? badgeMaterial(a.id, a.tier) : null;
  return blank ? { blank, emblem } : null;
}

/** Where an emblem's picture goes on a blank: { x, y, w, h } in units of the blank's width (top-left corner and size), so its
 *  middle (a seal's middle for the seals) is on the middle of the blank's face, at the same size on every blank. null when unmeasured. */
export function emblemBox(fit, material, emblem) {
  const b = fit && fit.blank && fit.blank[material], e = fit && fit.emblem && fit.emblem[emblem];
  if (!b || !e) return null;
  const [cx, cy, d] = b, [ax, ay, body, h] = e;
  const w = (fit.EMBLEM * d) / body;
  return { x: cx - ax * w, y: cy - ay * w * h, w, h: w * h };
}

/** The pin's shadow on the cloth: one filter, the same id everywhere, so repeated portraits share an identical definition. */
const SHADOW_ID = "avk-pin-shadow";
const SHADOW = `<defs><filter id="${SHADOW_ID}" x="-25%" y="-25%" width="150%" height="150%" color-interpolation-filters="sRGB"><feDropShadow dx="0.9" dy="1.4" stdDeviation="0.9" flood-color="#1a120c" flood-opacity="0.5"/></filter></defs>`;

/**
 * The pin as SVG markup. `art`: { fit, pins }. `at`: { x, y, w, rot } — the middle of the badge's face, the blank's width (same
 * units as x and y) and a tilt in degrees. "" when the token cannot be drawn or the pictures are missing.
 */
export function pinSvg(art, token, at) {
  const p = pinParts(token);
  if (!p || !art || !art.fit || !art.pins) return "";
  const fb = art.fit.blank[p.blank], href = art.pins.blank[p.blank];
  if (!fb || !href) return "";
  const { x, y, w, rot = 0 } = at;
  const [cx, cy, , h] = fb, x0 = x - cx * w, y0 = y - cy * w;
  let out = `<image x="${x0.toFixed(2)}" y="${y0.toFixed(2)}" width="${w.toFixed(2)}" height="${(h * w).toFixed(2)}" href="${href}" preserveAspectRatio="none"/>`;
  const e = emblemBox(art.fit, p.blank, p.emblem), eh = art.pins.emblem[p.emblem];
  if (!e || !eh) return "";
  out += `<image x="${(x0 + e.x * w).toFixed(2)}" y="${(y0 + e.y * w).toFixed(2)}" width="${(e.w * w).toFixed(2)}" height="${(e.h * w).toFixed(2)}" href="${eh}" preserveAspectRatio="none"/>`;
  return `${SHADOW}<g class="avk-pin" filter="url(#${SHADOW_ID})"${rot ? ` transform="rotate(${rot} ${x.toFixed(2)} ${y.toFixed(2)})"` : ""}>${out}</g>`;
}

/* ───────────── where it sits on the avatar (the kit's 280 frame) ───────────── */
/** The middle of the pin's face on the wearer's left breast (the viewer's right), its width and tilt. Checked on every garment,
 *  neckwear, hair and accessory of the kit (2026-11-25): there it lies on the cloth, clear of lapel edges, ties and scarves. */
export const PIN_AT = Object.freeze({ x: 203, y: 254, w: 34, rot: -8 });
/** Kit items that cover that spot (measured 2026-11-25: the share of the pin's disc each one's picture covers) and where the pin
 *  goes instead, the nearest place they leave clear [x, y]. The hair is looked at first, then the neckwear, then the accessory.
 *  Hair "curvy" covers the whole chest: the pin stays and is drawn over the locks. A bikini has no cloth there: the pin goes on the top. */
export const PIN_MOVE = Object.freeze({
  "hair-dreads": [210, 264], "hair-bigHair": [170, 260],
  "neck-boa": [192, 262],
  "acc-headphones": [214, 256],
  "clothing-bikini": [204, 266],
});
/** Accessories worn on that very spot (the lapel flower) or hang down that side (the earpiece's wire, the gold monocle's chain): the pin goes on the other breast. */
export const PIN_MIRROR = Object.freeze(["acc-boutonniere", "acc-earpiece", "acc-goldMonocle"]);
/** Bare chest: no cloth to pin to, so no pin. */
const NO_PIN = new Set(["shirtless"]);

/** The pin's place for a look (a fixed look: AvatarFigure's), or null when it has nowhere to go. */
export function pinPlace(look) {
  const L = look || {};
  if (NO_PIN.has(L.clothing)) return null;
  const ids = [`hair-${L.hairStyle}`, `neck-${L.tie}`, `tie-${L.tie}`, `acc-${L.acc}`, `clothing-${L.clothing}`];
  const id = ids.find((k) => Object.prototype.hasOwnProperty.call(PIN_MOVE, k));
  const [x, y] = id ? PIN_MOVE[id] : [PIN_AT.x, PIN_AT.y];
  return PIN_MIRROR.includes(`acc-${L.acc}`) ? { ...PIN_AT, x: 280 - x, y, rot: -PIN_AT.rot } : { ...PIN_AT, x, y };
}
/** Is the pin in view in a crop [zoom, cy] of the 280 frame (the portrait shows cy ± 140 / zoom)? The face crops of the round
 *  discs and the board's tokens leave the chest out, so they draw no pin. */
export const pinInView = (zoom, cy) => cy + 140 / zoom >= PIN_AT.y + 12;
