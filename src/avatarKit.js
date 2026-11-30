/**
 * avatarKit.js — the players' avatar portrait, drawn from the Flow-redrawn kit (src/avatarKit.json, made by
 * scripts/avatar-kit/build.mjs from app/docs/design/art/New: never edit the JSON by hand).
 *
 * The kit is in the 280×280 frame of the suspects' portraits (ShadokuArt.jsx Figure), so the same crops apply. Each item
 * is a list of [role, value, d] in paint order: "i" = a picture (the 2026-11-22 cosmetics: `value` = [x, y, w, h] in the frame, `d` = its WebP data URI, never tinted); "k" = drawn in `value` (a colour); "t" = the item's chosen colour, `value`
 * being the path's shade in [-1, 1] (below 0 darker, above 0 lighter); "u" = the same for the item's second colour (the
 * T-shirt under the overall); "o" = as "t", with a thin rim in a dark tone of the colour (the wire of the round glasses, which
 * has no ink outline of its own). Plain JS (no React) so the build's preview can use it too.
 * A cosmetic worn as a Bronze, Silver, Gold or Shadow variant is drawn through the tier's tone map (tierTone.js tierFilterSvg), unless the
 * build has the author's own drawing of that variant (avatarTierArt.js: the app does): that picture then replaces the plain one in its place.
 */
import { tierFilterSvg } from "./tierTone.js";
import { tierArtOf } from "./avatarTierArt.js";

const hex2rgb = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255);
function rgb2hsl([r, g, b]) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), l = (mx + mn) / 2, d = mx - mn;
  if (!d) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  const h = mx === r ? ((g - b) / d + 6) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}
function hsl2hex(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(((h / 60) % 2) - 1)), m = l - c / 2;
  const [r, g, b] = h < 60 ? [c, x, 0] : h < 120 ? [x, c, 0] : h < 180 ? [0, c, x] : h < 240 ? [0, x, c] : h < 300 ? [x, 0, c] : [c, 0, x];
  return "#" + [r, g, b].map((v) => Math.round(Math.min(1, Math.max(0, v + m)) * 255).toString(16).padStart(2, "0")).join("");
}
const tintCache = new Map();
/** The chosen colour at a path's shade: darker shades scale its lightness down, lighter ones move it towards white. */
export function tint(color, shade) {
  const k = color + shade;
  let v = tintCache.get(k);
  if (!v) {
    const [h, s, l] = rgb2hsl(hex2rgb(color));
    const L = shade < 0 ? l * (1 + shade) : l + (1 - l) * shade * 0.8;
    v = hsl2hex(h, s, Math.min(0.97, L));
    tintCache.set(k, v);
  }
  return v;
}

/** The eyebrows' colour for a hair colour: the same hue, darker (no lighter than BROW_L), so blonde, red or grey hair gets
 *  brows to match that still read on pale skin. */
const BROW_L = 0.36;
export function browColor(hair) {
  const [h, s, l] = rgb2hsl(hex2rgb(hair));
  return hsl2hex(h, s * 0.9, Math.min(l * 0.62, BROW_L));
}

/** The look's eyes, eyebrows and mouth from the kit's redrawn features (kit.face, cut by scripts/avatar-kit/face.mjs): traced
 *  paths (["v", fill, d], fill "ink" = the face's ink), or a picture ([x, y, w, h, href]) for a soft-edged part, laid where the
 *  suspects' kit draws the same styles. A style the kit lacks falls back to its default. A woman's eyes get lashes
 *  (kit.face.lashes: two flicks at each eye's outer corner, filled in the face's ink), painted over the brows.
 *  `hair`: the hair's colour, which the brows take (browColor); without it (a hat that hides all the hair, so the brows must
 *  not tell its colour; the assassins' shadow) they stay in the face's ink. */
export function kitFace(kit, look, hair = null) {
  const f = kit.face || {}, ink = f.ink || "#2c1c16";
  const lash = look.gender === "f" && f.lashes && f.lashes[look.eyes];
  const extra = lash ? `<path d="${lash}" fill="${ink}"/>` : "";
  const part = (kind, style, fallback, inkAs = ink) => ((f[kind] && (f[kind][style] || f[kind][fallback])) || [])
    .map((p) => (p[0] === "v" ? `<path fill="${p[1] === "ink" ? inkAs : p[1]}" fill-rule="evenodd" d="${p[2]}"/>`
      : `<image x="${p[0]}" y="${p[1]}" width="${p[2]}" height="${p[3]}" href="${p[4]}" preserveAspectRatio="none"/>`)).join("");
  // the brows are one flat shape, in their colour
  const brows = part("brows", look.brows, "defaultNatural", hair ? browColor(hair) : ink);
  // the lashes go last, over the brows (a raised brow can reach them)
  return part("mouth", look.mouth, "default") + part("eyes", look.eyes, "default") + brows + extra;
}

/** The rim of an "o" path: its shade against the path's own fill, and its width in frame units (half of it shows, outside the path). */
const RIM_SHADE = -0.55, RIM_W = 1.4;

/** Hats that hide the ears: the base is drawn without them and the hat's notch is filled in its colour. */
const EARS_HIDDEN = new Set(["hijab", "winterHat1"]);

/** The kit's item ids a look wears, in paint order. `hides`: the hat covers all the hair. The back of a hat (the brim's
 *  underside) and of a garment (a blazer's collar round the neck) come first, behind the head and the hair (an id the kit
 *  lacks is skipped); the hair is cut where the hat holds it (kitSvg). */
export function kitItems(look, hides) {
  const hat = look.hat && look.hat !== "none" ? look.hat : null;
  const ids = [];
  if (hat) ids.push(`hat-${hat}-back`);
  if (look.clothing && look.clothing !== "shirtless") ids.push(`clothing-${look.clothing}-back`); // a collar that goes behind the neck (only some garments have one)
  ids.push(hat && EARS_HIDDEN.has(hat) ? "base-noEars" : "base");
  if (look.clothing && look.clothing !== "shirtless") ids.push(`clothing-${look.clothing}`);
  if (look.hairStyle && look.hairStyle !== "bald" && !(hat && hides)) ids.push(`hair-${look.hairStyle}`);
  if (look.tie && look.tie !== "none") ids.push(`tie-${look.tie}`); // over long hair, under a beard
  if (look.facialHair && look.facialHair !== "none") ids.push(`facialHair-${look.facialHair}`);
  if (hat && EARS_HIDDEN.has(hat)) ids.push(`hat-earCover-${hat}`);
  if (hat) ids.push(`hat-${hat}`);
  if (look.glasses && look.glassesStyle && look.glassesStyle !== "none") ids.push(`glasses-${look.glassesStyle}`);
  return ids;
}

/** The portrait as SVG markup in the 280 frame. `colors`: { skin, hair, hat, clothes, accent, frame } as hex; `face`: markup drawn
 *  right over the base (the eyes, brows and mouth: kitFace). Under a hat the hair keeps only what lies below
 *  the hat's edge (kit.clip; the same id for the same hat, so repeated portraits share an identical clip path).
 *  `paint(id, role, v, fill, k)`, if given, may return another fill for a path (the assassins' shadow, ShadokuArt.jsx ShadowFigure);
 *  `fill` is the colour the kit would use, `k` the path's place in its item (0: the item's silhouette, under the rest). It may also
 *  return { fill, line, width }: the path then gets an outline in `line` round it (under its fill; `width` the stroke's, RIM_W * 2 by default).
 *  `tiers`, if given: { item id: "bronze" | "silver" | "gold" | "shadow" }, the variant each cosmetic is drawn in.
 *  `clips`, if given: { item id: path d in the frame }, the item is drawn only inside that path (even-odd: a rectangle with a hole leaves
 *  the hole out). An id "<item>~<name>" draws <item> again under its own entry in `tiers` and `clips` (AvatarFigure.jsx: the headphones'
 *  cups drawn a second time in front, clipped to the cups). */
export function kitSvg(kit, ids, colors, face = "", paint = null, tiers = null, clips = null) {
  const slot = { base: colors.skin, hair: colors.hair, facialHair: colors.hair, hat: colors.hat, clothing: colors.clothes, tie: colors.accent, glasses: colors.frame };
  const hat = (ids.find((id) => /^hat-[A-Za-z0-9]+$/.test(id)) || "").slice(4);
  const cut = hat && kit.clip && kit.clip[hat] ? `avk-hat-${hat}` : null;
  let out = cut ? `<defs><clipPath id="${cut}"><path d="${kit.clip[hat]}"/></clipPath></defs>` : "";
  // one filter per tier worn; the same id for the same tier everywhere, so repeated portraits share an identical definition
  const drawn = {}; // item id -> the URL of its drawn variant (a build that has them), which needs no tone map
  // "<item>~<name>": the same item drawn a second time (its own clip, AvatarFigure.jsx: the headphones' cups in front, the band behind)
  const itemOf = (id) => kit.items[id] || kit.items[id.split("~")[0]];
  if (tiers) for (const id of ids) if (tiers[id]) { const it = itemOf(id), u = it && it.length === 1 && it[0][0] === "i" ? tierArtOf(id.split("~")[0], tiers[id]) : null; if (u) drawn[id] = u; }
  const used = tiers ? [...new Set(ids.filter((id) => !drawn[id]).map((id) => tiers[id]).filter(Boolean))] : [];
  if (used.length) out += `<defs>${used.map((t) => tierFilterSvg(t, `avk-tier-${t}`, { rim: 2 })).join("")}</defs>`;
  for (const id of ids) {
    const item = itemOf(id);
    if (item) {
      const main = slot[id.split("-")[0]];
      let paths = "";
      for (const [k, [role, v, d]] of item.entries()) {
        if (role === "i") { paths += `<image x="${v[0]}" y="${v[1]}" width="${v[2]}" height="${v[3]}" href="${drawn[id] || d}" preserveAspectRatio="none"/>`; continue; } // a picture: v = [x, y, w, h], d = its data URI
        const own = role === "k" ? v : tint(role === "u" ? colors.accent : main || "#808080", v);
        const got = (paint && paint(id, role, v, own, k)) || own, fill = typeof got === "string" ? got : got.fill;
        const line = typeof got === "string" ? (role === "o" ? tint(fill, RIM_SHADE) : null) : got.line;
        const rim = line ? ` stroke="${line}" stroke-width="${typeof got === "string" ? RIM_W : got.width || RIM_W * 2}" stroke-linejoin="round" paint-order="stroke"` : "";
        paths += `<path fill="${fill}"${rim} d="${d}"/>`;
      }
      // the hair, and the head under a hat that hides its dome (kit.cover), keep only what lies below the hat's edge
      if (tiers && tiers[id] && !drawn[id]) paths = `<g filter="url(#avk-tier-${tiers[id]})">${paths}</g>`;
      if (clips && typeof clips[id] === "function") paths = clips[id](paths); // the item's own wrapping (AvatarFigure.jsx neckWrap)
      else if (clips && clips[id]) { const cid = `avk-only-${id.replace(/[^A-Za-z0-9-]/g, "_")}`; paths = `<defs><clipPath id="${cid}"><path clip-rule="evenodd" d="${clips[id]}"/></clipPath></defs><g clip-path="url(#${cid})">${paths}</g>`; }
      out += cut && (id.startsWith("hair-") || (id.startsWith("base") && kit.cover && kit.cover.includes(hat))) ? `<g clip-path="url(#${cut})">${paths}</g>` : paths;
    }
    if (id === "base" || id === "base-noEars") out += face;
  }
  return out;
}
