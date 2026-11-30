/**
 * badgePinLoad.js — the badge pin's pictures (src/badgePins.json, made by scripts/badge-art.mjs) loaded once, in their own chunk,
 * the first time an avatar wears a pin; the measurements (src/badgeFit.json, small) come with this file. Where the pictures cannot
 * load (the standalone bundle has no dynamic import) no pin is drawn. See badgePin.js.
 */
import { useEffect, useState } from "react";
import BADGE_FIT from "./badgeFit.json";

export { BADGE_FIT };
let pins = null; // null = not loaded yet, false = cannot load
let promise = null;
export function loadBadgePins() {
  if (!promise) promise = import("./badgePins.json").then((m) => (pins = m.default || m)).catch(() => (pins = false));
  return promise;
}
/** { fit, pins } once the pictures are in, else null. Loads them only when `need` (an avatar on screen wears a pin). */
export function useBadgeArt(need = true) {
  const [got, setGot] = useState(pins);
  useEffect(() => {
    let live = true;
    if (need && pins === null) loadBadgePins().then(() => live && setGot(pins));
    return () => { live = false; };
  }, [need]);
  return got ? { fit: BADGE_FIT, pins: got } : null;
}
