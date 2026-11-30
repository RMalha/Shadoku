/**
 * avatarTierArt.js — where the avatar cosmetics' drawn Bronze / Silver / Gold / Shadow pictures come from, if a build has them.
 *
 * kitSvg (avatarKit.js) draws a cosmetic worn as a variant through the tier's tone map. A build that ships the author's own drawings of the
 * variants (the Android app: scripts/avatar-kit/tiers.mjs, app/src/screens/profile/tierPics.js) registers a lookup here before the first
 * portrait is drawn; kitSvg then draws that picture, in the plain item's own place, instead. The website registers nothing and keeps the
 * tone map. Plain JS, no React and no imports (avatarKit.js is also used by the build scripts).
 */
let lookup = null;

/** `fn(itemId, tier)` -> the picture's URL for a cosmetic ("hat-fedora", "bronze" | "silver" | "gold" | "shadow"), or null/undefined; null to unregister. */
export function setTierArt(fn) { lookup = typeof fn === "function" ? fn : null; }

/** The drawn picture's URL for an item at a tier, or null when this build has none (kitSvg then tones the plain picture). */
export function tierArtOf(id, tier) { return (lookup && lookup(id, tier)) || null; }
