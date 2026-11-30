/**
 * AvatarFigure.jsx — a player's avatar portrait (an "L:" look, src/avatarLook.js) drawn from the Flow-redrawn avatar kit
 * (src/avatarKit.json via src/avatarKit.js). Same contract as ShadokuArt.jsx Figure: a <g> for a 96×96 SVG, with the same
 * [zoom, cy] crops. The kit is loaded on first use, in its own chunk; where it cannot load (the standalone bundle has no
 * dynamic import) the older SVG Figure is drawn instead. The suspects are drawn from the same kit (ShadokuArt.jsx SuspectFigure),
 * with the game's own hat rule (fixLook); an avatar follows the kit's (fixAvatarLook).
 * The avatar cosmetics (format v2, src/avatarCosmetics.js) are kit items too: a cosmetic neckwear is the kit's "neck-" item where
 * the tie goes, a background ("bg-") is painted first and an accessory ("acc-") last; a variant is drawn through its tier's tone map.
 * A badge pinned on the chest (look.badge, src/badgePin.js) is drawn over the clothes, under the accessory, wherever the crop shows
 * the chest (`pin` false leaves it out: the maker's small option pictures).
 */
import React, { useId } from "react";
import { Figure, SKIN, HAIR_HEX, HAT_COLORS, CLOTH, ACCENTS, FRAME_COLORS } from "./ShadokuArt.jsx";
import { kitFace, kitItems, kitSvg } from "./avatarKit.js";
import { useAvatarKit } from "./avatarKitLoad.js";
import { fixAvatarLook, avatarHatHides, hoodUp, isCos } from "./avatarLook.js";
import { TIER_NAMES, TIER_SLOTS, cosmeticAt } from "./avatarCosmetics.js";
import { pinInView, pinParts, pinPlace, pinSvg } from "./badgePin.js";
import { useBadgeArt } from "./badgePinLoad.js";

/** Accessories worn behind the head: drawn after the backs of the hat and the clothes, before the base, so the head, the ear and
 *  the hair hide the end that is tucked in (the pencil behind the ear; every other accessory is drawn last, over everything). */
const ACC_BEHIND = new Set(["acc-pencil"]);
/** Accessories worn round the neck (the author, 2026-11-29: "the headphones' band must go behind long beards and the neck"). Drawn ONCE,
 *  over the clothes, the hair that lies on the shoulders and the neckwear, under the beard, the hat and the glasses, and hidden wherever
 *  the head and the neck are (neckWrap: the base's own silhouette down to `top`, then the neck's column down to `neck[2]`).
 *  The picture is two halves, each a cup with the stub of the band, cut where the artist's dummy hid it: beside OUR neck, not behind it,
 *  so the cut ends showed in the air whatever the paint order. Each half is therefore tilted in (`tilt` degrees about its cup's centre,
 *  `about`) until its cut end is under the jaw. `split`: the x between the halves. */
const ACC_NECK = { "acc-headphones": { split: 140.5, tilt: 10, about: [[98, 245], [183, 245]], top: 201, neck: [113, 168, 214] } };
function neckWrap(kit, baseId, o) {
  const sil = ((kit.items[baseId] || kit.items.base || [])[0] || [])[2] || "";
  const big = 'x="-60" y="-60" width="400" height="460"', [n0, n1, n2] = o.neck;
  const defs = `<defs><mask id="avk-neck" maskUnits="userSpaceOnUse" ${big}><rect ${big} fill="#fff"/><path d="${sil}" fill="#000"/>`
    + `<rect x="-60" y="${o.top}" width="400" height="400" fill="#fff"/><rect x="${n0}" y="${o.top - 1}" width="${n1 - n0}" height="${n2 - o.top + 1}" fill="#000"/></mask>`
    + `<clipPath id="avk-neck-l"><rect x="-60" y="-60" width="${o.split + 60}" height="460"/></clipPath>`
    + `<clipPath id="avk-neck-r"><rect x="${o.split}" y="-60" width="400" height="460"/></clipPath></defs>`;
  const half = (side, deg, [cx, cy]) => (paths) => `<g transform="rotate(${deg} ${cx} ${cy})"><g clip-path="url(#avk-neck-${side})">${paths}</g></g>`;
  return (paths) => `${defs}<g mask="url(#avk-neck)">${half("l", o.tilt, o.about[0])(paths)}${half("r", -o.tilt, o.about[1])(paths)}</g>`;
}
/** What may hang out of the bottom of a Polaroid onto its frame (`spill`): the necklaces and the things that hang below the photo's
 *  edge (the author, 2026-11-29: "drawn on top of the Polaroid frame instead of being cut"). Garments (the boa, the stole, the scarf,
 *  the clothes) end at the photo's edge like the body. */
const SPILL = new Set(["neck-lanyard", "neck-bolo", "neck-clubTie", "neck-whistle", "neck-pearls", "neck-jabot", "neck-medal", "neck-locket",
  "neck-mayorChain", "neck-syndicate", "acc-parrot", "acc-cat"]); // the notebook was moved up into the photo instead (build.mjs ACC_SHIFT)

const markupCache = new Map();
/** The look's portrait markup in the 280 frame (cached). `art`: the badge pin's pictures ({ fit, pins }) when the pin is drawn. */
function avatarMarkup(kit, look, sw, art = null) {
  const L = fixAvatarLook(look || {});
  const key = JSON.stringify([L, sw, !!art]);
  let s = markupCache.get(key);
  if (s == null) {
    const colors = {
      skin: SKIN[(L.skin || 0) % SKIN.length], hair: HAIR_HEX[L.hairColor] || HAIR_HEX.none, hat: HAT_COLORS[(L.hatC || 0) % HAT_COLORS.length],
      clothes: CLOTH[(L.cloth || 0) % CLOTH.length], accent: ACCENTS[(L.accent || 0) % ACCENTS.length],
      frame: FRAME_COLORS[(L.frameC || 0) % FRAME_COLORS.length],
    };
    const hides = avatarHatHides(L.hat);
    let ids = kitItems(L, hides).map((id) => (id.startsWith("tie-") && isCos("tie", id.slice(4)) ? `neck-${id.slice(4)}` : id));
    if (hoodUp(L)) ids = ids.filter((id) => !id.startsWith("hair-")); // the hood is up: it covers all the hair
    if (L.bgArt && L.bgArt !== "none") ids.unshift(`bg-${L.bgArt}`);
    let acc = L.acc && L.acc !== "none" ? `acc-${L.acc}` : null;
    if (acc && ACC_BEHIND.has(acc)) { ids.splice(ids.findIndex((id) => id === "base" || id === "base-noEars"), 0, acc); acc = null; }
    let clips = null;
    if (acc && ACC_NECK[acc]) { // over the clothes, the hair and the neckwear; under the beard, the hat and the glasses; behind the head and the neck
      const at = ids.findIndex((id) => id.startsWith("facialHair-") || id.startsWith("hat-earCover-") || /^hat-[A-Za-z0-9]+$/.test(id) || id.startsWith("glasses-"));
      ids.splice(at < 0 ? ids.length : at, 0, acc);
      clips = { [acc]: neckWrap(kit, ids.find((id) => id === "base" || id === "base-noEars"), ACC_NECK[acc]) }; acc = null;
    }
    const tiers = {};
    for (const k of TIER_SLOTS) { const c = cosmeticAt(k, L[k]); if (c && L.tiers && L.tiers[k]) for (const id of [c.id, `${c.id}-back`]) tiers[id] = TIER_NAMES[L.tiers[k]]; } // "-back": a hat's back part (build.mjs HAT_INNER)
    const face = kitFace(kit, L, L.hat && L.hat !== "none" && hides ? null : colors.hair);
    const at = art && pinParts(L.badge) ? pinPlace(L) : null;
    const pin = at ? pinSvg(art, L.badge, at) : "";
    // the pin goes over the clothes and the hair, under the accessory (a cat on the shoulder, a raven's tail)
    s = pin ? kitSvg(kit, ids, colors, face, null, tiers, clips) + pin + (acc ? kitSvg(kit, [acc], colors, "", null, tiers) : "")
      : kitSvg(kit, acc ? [...ids, acc] : ids, colors, face, null, tiers, clips);
    // what hangs out of a Polaroid (`spill`): those items again, alone (the part outside the photo has nothing else to sit under)
    const out = [...ids, ...(acc ? [acc] : [])].filter((id) => SPILL.has(id));
    s = { all: s, spill: out.length ? kitSvg(kit, out, colors, "", null, tiers) : "" };
    if (markupCache.size > 400) markupCache.clear();
    markupCache.set(key, s);
  }
  return s;
}

/** `spill` (a Polaroid, ShadokuAvatar.jsx Portrait; its <svg> must let content overflow): the portrait is cut at the 96 box as usual,
 *  and the necklaces and other SPILL items go on past its bottom edge, over the Polaroid's frame. */
export function AvatarFigure({ look, zoom = 1, cy = 140, sw = 4.2, pin = true, spill = false }) {
  const kit = useAvatarKit();
  const uid = useId().replace(/[^A-Za-z0-9_-]/g, "");
  const wears = !!(pin && look && pinParts(look.badge) && pinInView(zoom, cy));
  const art = useBadgeArt(wears);
  if (kit === false) return <Figure look={look} zoom={zoom} cy={cy} sw={sw} />;
  if (!kit) return null;
  const k = (96 / 280) * zoom;
  const withPin = wears ? art : null;
  const m = avatarMarkup(kit, look, sw, withPin), tf = `translate(48 48) scale(${k}) translate(-140 ${-cy})`;
  if (!spill) return <g transform={tf} dangerouslySetInnerHTML={{ __html: m.all }} />;
  return (
    <>
      <defs>
        <clipPath id={`avf-in-${uid}`}><rect width="96" height="96" /></clipPath>
        <clipPath id={`avf-out-${uid}`}><rect x="-24" y="96" width="144" height="60" /></clipPath>
      </defs>
      <g clipPath={`url(#avf-in-${uid})`}><g transform={tf} dangerouslySetInnerHTML={{ __html: m.all }} /></g>
      {m.spill && <g clipPath={`url(#avf-out-${uid})`}><g transform={tf} dangerouslySetInnerHTML={{ __html: m.spill }} /></g>}
    </>
  );
}
