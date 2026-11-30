/**
 * caseText.js — a case's player-facing text, rebuilt in the browser from the tokens the engine exports.
 *
 * The English the engine writes into a case JSON (clue, text, rule, globalRules[].text, steps[].text) is rendered from tokens by
 * engine/shadoku_i18n.py (templates + formatters). This module is the same evaluator in JavaScript, reading the TEMPLATES and the
 * WORD FORMS from the active locale instead of from Python, so a translated locale file (src/locales/<lang>.json) re-words every clue,
 * house rule and hint step. scripts/test-case-text.mjs renders all 13 cases from tokens with en.json and requires an exact match
 * with the English stored in the JSON (including punctuation).
 *
 * Keys read through `tr(key)` (→ string, or undefined when the locale has no such key):
 *   generated (engine): CLUE*, ATOM.*, HID.*, GLOBAL.*, RULE_*, FRAG_*, REASON_*, STEP_*, BAN_*, CONTRA_*, FUSED.*, ASSASSIN_CLUE,
 *                       PROP.<ID>.{a,the,noun,prep,onPhrase}, TRAIT.<ID>.<form>, SURFACE.<ID>, ZONE.<ID>, ZONE_PREP.<ID>, ZONE_WORD.<WORD>,
 *                       DIFFICULTY.<ID>, CASE.<id>.{TITLE,SUBTITLE}
 *                       PROP.<ID>.onPhrase may also come as .m / .f / .n (a language whose verbs inflect for gender, e.g. Arabic): the variant of
 *                       the atom's subject is read first, the plain phrase when the locale has none. Likewise a clue sentence (ATOM.<kind>…,
 *                       FUSED.ALONE_IN_ROOM) may come as <key>.m / .f / .n for the subject's gender (Arabic "كانت" / "كان"); the plain key
 *                       is the fallback, so a language only writes the variants that differ.
 *   hand-written (ui.fmt.*): the language-dependent words of the formatters (lists, pronouns, "the X", "r{row}c{col}", "a room", the preposition+article merges of ui.fmt.contract …).
 * Anything that fails to render (a missing key, a case without tokens) falls back to the English stored in the case JSON.
 */

import { SCENARIOS } from "./scenarioThemes.js";

const PH = /\{(\w+)(?:\|(\w+)(?::([^}]*))?)?\}/g;
/** A sub-biome reads its door phrase from its parent biome (engine SUB_BIOME_DEFS). */
const SUB_BIOME_PARENT = { LINER: "BEACH", CARNIVAL: "STREET", OPERA: "MANSION", BAYOU: "FOREST",
  ...Object.fromEntries(Object.entries(SCENARIOS).map(([id, s]) => [id, s.parent])) }; // + the 71 scenarios (2026-11-25)
const SELF_KINDS = ["WITH_P", "TWO_P_ROOM", "NO_P_ROOM", "ALONE_WITH_P", "DIAG_P", "ALONE_WITH_TWO_P", "WALL_ZONE_P", "WALL_SHARE_P", "ALONE_WITH_P_CLS", "ALONE_WITH_TWO_P_CLS",
  "WITH_P2", "ROW_P", "COL_P", "ALL_P", "TWO_P_BESIDE", "ZONE_P_ROW_HAS", "ZONE_P_COL_HAS", "ALONE_SIT"]; // second line: 2026-11-21, the people-in-the-area family
// the company-count clues pick their template by the count: "with someone" (ONE), "with two other people" (TWO), "with at least ..." (MIN)
const COUNT_KINDS = ["ALONE_WITH_N", "ALONE_WITH_PPL", "ALONE_WITH_N_CLS", "ALONE_WITH_PPL_CLS"];

/** Param name → type (engine/shadoku_i18n.py PARAM_TYPES). */
const TYPE = {};
const typed = (t, names) => names.split(" ").forEach((n) => { TYPE[n] = t; });
typed("SuspectRef", "suspect owner other partner pinned blocked x y subject clueOf self other2"); // self: the clue's own subject ({self|poss} "her area")
typed("WhoRef", "who");
typed("SuspectRefList", "suspects holders");
typed("RoomId", "room room2");
typed("RoomIdList", "rooms empty");
typed("ZoneClassId", "zclass"); // a kind of area ("indoor area", "deck"): ZCLASS.<ID>.one / .many / .in
typed("WaterId", "water"); // 2026-11-21: a board's water body ("the creek", "the pool"): WATER.<ID>.the / .noun
typed("Coord", "coord");
typed("CoordList", "coords common options");
const MARKED_MAX = 3; // longer tile lists read "the marked tiles" (engine/shadoku_i18n.py MARKED_MAX)
/** Prop groups a clue may name (engine/shadoku_catalog.py PROP_GROUPS): "a tree" is any of these kinds. */
const PROP_GROUPS = { ANY_TREE: ["TREE", "OAK", "BIRCH", "PINE", "SNOW_PINE", "PALM"] };
/** Prop kind → how many separate objects of it the board holds (a multi-tile rug is ONE rug; engine/shadoku_i18n.py prop_objects). */
function propObjects(d) {
  const multi = d.multiTile || [], grouped = new Set(multi.flatMap((g) => g.cells.map(([r, c]) => `${r},${c}`))), n = {};
  multi.forEach((g) => { n[g.kind] = (n[g.kind] || 0) + 1; });
  (d.contents || []).forEach((row, r) => row.forEach((k, c) => { if (k && !grouped.has(`${r},${c}`)) n[k] = (n[k] || 0) + 1; }));
  return n;
}
typed("PropId", "prop prop2");
typed("PropIdList", "lows props");
typed("TraitId", "trait");
typed("SurfaceId", "surface");
typed("Index", "index line from to");
typed("IndexList", "lines");
typed("Dir", "dir");
typed("Int", "dist dist2 count n expected fits allows watch"); // dist2: the columns of a two-axis offset (OFF2_P)
typed("Bool", "selfMatch");
typed("Token", "said poll rule lead ban reason contra summary span src left body");
typed("AtomToken", "atom");
typed("TokenList", "bits groups items seats entries parts place people");

const sub = (tpl, vars) => String(tpl).replace(/\{(\w+)\}/g, (_, k) => (vars[k] == null ? "" : vars[k]));

class Ctx {
  constructor(d, tr) {
    this.d = d;
    this.tr = tr;
    this.theme = d.theme;
    this.zoneWord = d.zoneWord || "room";
    this.zw = String(this.zoneWord).toUpperCase();
    this.sus = new Map((d.suspects || []).map((s) => [s.id, s]));
    this.ass = new Map((d.assassins || []).map((a) => [a.id, a]));
    this.rooms = new Map((d.roomIds || []).map((id, i) => [id, (d.roomNames || [])[i]]));
    this.objects = propObjects(d);
    this.wording = d.wording || 1; // the case's wording generation (engine shadoku_board.WORDING): a case keeps the wording it was written with
  }
  /** Wording 2 (the author, 2026-11-21: "any" only when the board holds more than one of a prop, else "the"): this case is written that way and holds one object of prop `k`. */
  theOne(k) { return this.wording >= 2 && !!k && this.onlyOne(k); }
  los(key) { return this.wording >= 3 && !!key && this.has(`${key}.LOS`) ? `${key}.LOS` : key; }
  w6(key) { return this.wording >= 6 && !!key && this.has(`${key}.W6`) ? `${key}.W6` : key; } // wording 6 (engine shadoku_i18n.w6_key, 2026-11-24): "r1c3 or r2c3", "the top row of her area"...; it supersedes .LOS and .SG // wording 3 (engine shadoku_i18n.los_key): "line of sight" where older cases say "sightline" / "stretch"
  /** The board holds exactly one object of prop `k` (a prop group: of all its kinds together): its clue reads "the fireplace". */
  onlyOne(k) { return (PROP_GROUPS[k] || [k]).reduce((s, x) => s + (this.objects[x] || 0), 0) === 1; }
  /** The template/word of `key`; throws when the locale lacks it (the caller falls back to the English in the JSON). */
  T(key) {
    const v = this.tr(key);
    if (v == null) throw new Error(`no text for ${key}`);
    return v;
  }
  has(key) { return this.tr(key) != null; }
  fmt(key, vars) { return sub(this.T(key), vars); }
  name(L) {
    const v = this.tr(`ui.assassin.${L}`);
    if (v != null && (L === "S" || this.ass.has(L))) return v;
    if (L === "S") return "S. H. Adow";
    const a = this.ass.get(L), s = this.sus.get(L);
    if (a) return a.name;
    if (!s) throw new Error(`unknown suspect ${L}`);
    return s.name;
  }
  /** `key` with the gender suffix of suspect `who` (.m / .f; .n for assassins, S. H. Adow and unknown) when the locale has that variant, else `key`. */
  gKey(key, who) {
    if (who == null) return key;
    const g = this.gender(who);
    const k = `${key}.${g === "m" || g === "f" ? g : "n"}`;
    return this.has(k) ? k : key;
  }
  gender(L) { const s = this.sus.get(L); return s && !this.ass.has(L) ? s.gender : null; }
  roomName(id) {
    const v = this.tr(`ZONE.${id}`);
    if (v != null) return v;
    if (!this.rooms.has(id)) throw new Error(`unknown room ${id}`);
    return this.rooms.get(id);
  }
  prep(id) { return this.tr(`ZONE_PREP.${id}`) ?? "in"; }
  clue(L) { const s = this.sus.get(L); if (!s) throw new Error(`no clue for ${L}`); return [s.atoms, s.clueTokens]; }

  /** "a, b, c" (all but the last), then the last with the list-and / list-or template. */
  head(words) { return words.reduce((acc, w) => this.fmt("ui.fmt.list.more", { head: acc, tail: w })); }
  andList(words) {
    if (!words.length) return "";
    if (words.length === 1) return words[0];
    return this.fmt("ui.fmt.list.and", { head: this.head(words.slice(0, -1)), last: words[words.length - 1] });
  }
  orList(words) {
    if (!words.length) return "";
    if (words.length === 1) return words[0];
    return this.fmt("ui.fmt.list.or", { head: this.head(words.slice(0, -1)), last: words[words.length - 1] });
  }
  commaList(words) { return words.length ? this.head(words) : ""; }
  /** A locale whose prepositions merge with the article (pt "de o" → "do") lists the pairs in ui.fmt.contract ("de o=do|em a=na|…"); every rendered phrase passes through it. */
  contract(text) {
    if (this.pairs === undefined) {
      this.pairs = (this.tr("ui.fmt.contract") || "").split("|").filter(Boolean).map((p) => {
        const i = p.lastIndexOf("="), from = p.slice(0, i), to = p.slice(i + 1); // the last "=": a pattern may hold a lookahead (hu "a\(z\)(?=\s+[aeiou…])=az")
        // an elision (to ends in an apostrophe: fr "de(?=\s+[AEIOU…])=d’") also takes the space after it: "de Ira" → "d’Ira"
        const end = /['’]$/.test(to) ? String.raw`\s+(?=\p{L})` : String.raw`(?![\p{L}])`;
        return [new RegExp(String.raw`(^|[^\p{L}])(${from.replace(/ /g, String.raw`\s+`)})${end}`, "giu"), to];
      });
    }
    return this.pairs.reduce((s, [re, to]) => s.replace(re, (_, pre, hit) => pre + (hit[0] !== hit[0].toLowerCase() ? to[0].toUpperCase() + to.slice(1) : to)), text);
  }
  coord(c) { return this.fmt("ui.fmt.coord", { row: c[0] + 1, col: c[1] + 1 }); }
  roomIn(id) {
    const prep = this.prep(id), room = this.roomName(id);
    return /['’]$/.test(prep) ? prep + room : this.fmt("ui.fmt.roomIn", { prep, room }); // fr/it "dans l'" + "Orangerie": no space after an elided article
  }
  /** PROP.<id>.<form>, preferring its .m/.f/.n variant when a subject `who` is given (suspect letter; assassins and S. H. Adow are "n"). */
  propForm(id, form, who) {
    const v = this.tr(this.gKey(`PROP.${id}.${form}`, who));
    if (v == null) throw new Error(`no PROP.${id}.${form}`);
    return v;
  }
}

function zoneFmt(ctx, f) {
  if (f == null) return ctx.T(`ZONE_WORD.${ctx.zw}`);
  if (f === "a") return ctx.T(`ui.fmt.zoneA.${ctx.zw}`);
  if (f === "plural") return ctx.T(`ui.fmt.zonePl.${ctx.zw}`);
  throw new Error(`zone|${f}`);
}

function pronoun(ctx, g, f) {
  const x = g === "m" || g === "f" ? g : "n";
  if (f === "obj") return ctx.T(`ui.fmt.pronounObj.${x}`);
  if (f === "poss") return ctx.T(`ui.fmt.pronounPoss.${x}`); // 2026-11-21: "his / her / their" area
  return ctx.T(`${f === "Pronoun" ? "ui.fmt.pronounCap" : "ui.fmt.pronoun"}.${x}`);
}

function fmtParam(key, val, f, arg, ctx, who) {
  const t = TYPE[key];
  if (t === "SuspectRef") {
    if (f == null) return ctx.name(val);
    if (f === "pronoun" || f === "Pronoun" || f === "obj" || f === "poss") return pronoun(ctx, ctx.gender(val), f);
    if (f === "clue") return renderClue(val, ctx, false);
    if (f === "gw") { // a word chosen by this person's gender: {owner|gw:ο:η:ο/η} (masculine:feminine:unknown)
      const [m, fe, n = m] = String(arg || "").split(":"), g = ctx.gender(val);
      return g === "m" ? m : g === "f" ? fe : n;
    }
  } else if (t === "WhoRef" && f == null) {
    return val === "ALL" ? ctx.T("ui.fmt.assassins") : ctx.name(val);
  } else if (t === "ZoneClassId" && f) {
    return ctx.T(`ZCLASS.${val}.${f}`);
  } else if (t === "WaterId" && f) {
    return ctx.T(`WATER.${val}.${f}`);
  } else if (t === "SuspectRefList") {
    const names = val.map((x) => ctx.name(x));
    if (f === "and") return ctx.andList(names);
    if (f === "comma") return ctx.commaList(names);
    if (f === "and_or_nobody") return ctx.andList(names) || ctx.T("ui.fmt.nobody");
  } else if (t === "RoomId" && f == null) {
    return ctx.roomName(val);
  } else if (t === "RoomId" && f === "in") {
    return ctx.roomIn(val);
  } else if (t === "RoomIdList") {
    if (f === "the_or") return ctx.orList(val.map((r) => ctx.fmt("ui.fmt.the", { name: ctx.roomName(r) })));
    if (f === "the_and") return ctx.andList(val.map((r) => ctx.fmt("ui.fmt.the", { name: ctx.roomName(r) }))); // wording 6
    if (f === "comma") return ctx.commaList(val.map((r) => ctx.roomName(r)));
    if (f === "in_or") return ctx.orList(val.map((r) => ctx.roomIn(r)));
  } else if (t === "Coord" && f == null) {
    return ctx.coord(val);
  } else if (t === "CoordList") {
    if ((f == null || f === "or" || f === "and") && val.length > MARKED_MAX) return ctx.T("FRAG_MARKED_TILES"); // the hint marks them on the board
    if (f == null) return ctx.commaList([...val].sort((a, b) => a[0] - b[0] || a[1] - b[1]).map((c) => ctx.coord(c)));
    if (f === "or") return ctx.orList(val.map((c) => ctx.coord(c)));
    if (f === "and") return ctx.andList(val.map((c) => ctx.coord(c)));
    if (f === "isare") return ctx.T(val.length === 1 ? "ui.fmt.is" : "ui.fmt.are");
  } else if (t === "PropId") {
    if (f === "a") return ctx.onlyOne(val) && ctx.has(`PROP.${val}.the`) ? ctx.propForm(val, "the") : ctx.propForm(val, "a"); // a locale without .the keeps its "a" form
    if (f === "noun") return ctx.propForm(val, "noun");
    if (f === "prep") return ctx.propForm(val, "prep");
    if (f === "on") return ctx.propForm(val, "onPhrase", who);
    // a locale's own case forms (PROP.<id>.<form>: tr gen, uk and el beside/any, fr de_a); <form>_the when the board holds just one
    if (f && ctx.has(`PROP.${val}.${f}`)) return ctx.propForm(val, ctx.onlyOne(val) && ctx.has(`PROP.${val}.${f}_the`) ? `${f}_the` : f);
  } else if (t === "PropIdList" && f === "noun_or") {
    return ctx.orList(val.map((p) => ctx.propForm(p, "noun")));
  } else if (t === "PropIdList" && f === "any_or") { // "any television, chair or fridge"; a kind the board holds one of reads "the": "the television, any chair or the fridge"
    const any = (noun) => ctx.fmt("ui.fmt.anyProp", { noun });
    if (!val.some((p) => ctx.onlyOne(p))) return any(ctx.orList(val.map((p) => ctx.propForm(p, "noun"))));
    return ctx.orList(val.map((p) => (ctx.onlyOne(p) ? ctx.propForm(p, ctx.has(`PROP.${p}.the`) ? "the" : "a") : any(ctx.propForm(p, "noun")))));
  } else if (t === "TraitId" && f) {
    // wording 5 (engine PRED_TEXT_SG, 2026-11-24): "a scapegoat with black hair" where older cases say "someone"
    if (ctx.wording >= 5 && ctx.has(`TRAIT.${val}.${f}.SG`)) return ctx.T(`TRAIT.${val}.${f}.SG`);
    return ctx.T(`TRAIT.${val}.${f}`);
  } else if (t === "SurfaceId" && f == null) {
    return ctx.T(`SURFACE.${val}`);
  } else if (t === "Index" && f === "n1") {
    return String(val + 1);
  } else if (t === "IndexList" && f === "n1_or") {
    return ctx.orList(val.map((x) => String(x + 1)));
  } else if (t === "Int") {
    if (f == null) return String(val);
    if (f === "plural") { const [one, other] = arg.split(":"); return val === 1 ? one : other; }
    if (f === "pick") return arg.split(":")[val - 1]; // 2026-11-20: the val-th form, 1-based ("one row:two rows:three rows:four rows")
  } else if (t === "Token" && f == null) {
    return render(val, ctx);
  } else if (t === "AtomToken" && f == null) {
    return renderAtom(val, ctx);
  } else if (t === "TokenList") {
    const parts = val.map((x) => render(x, ctx));
    if (f === "join") return parts.join(arg);
    if (f === "and") return ctx.andList(parts);
  }
  throw new Error(`no formatter ${key}|${f} for ${t}`);
}

/** `who`: the suspect the sentence is about (an atom's subject), for the gendered word forms. */
function fill(pattern, params, ctx, elims, who) {
  return ctx.contract(pattern.replace(PH, (_, key, f, arg) => {
    if (key === "zone") return zoneFmt(ctx, f);
    if (key === "elims") return ""; // the hint marks the eliminated tiles on the board
    if (!(key in params)) throw new Error(`missing param ${key}`);
    return fmtParam(key, params[key], f, arg, ctx, who);
  }));
}

function atomKey(tok, ctx, register = "ATOM") {
  const k = tok.kind, p = tok.params || {};
  const base = `${register}.${k}`;
  let v = null;
  if (k === "NOT_BESIDE" && p.prop === "CORPSE") v = "CORPSE";
  else if (k === "NOT_BESIDE") v = ctx.theOne(p.prop) ? "ONE" : null;
  else if (k === "DOOR") v = SUB_BIOME_PARENT[ctx.theme] || ctx.theme;
  else if (k === "EXACT_OFFSET") v = p.dir + ((p.dist || 1) > 1 ? ".FAR" : "");
  else if (k === "DARK_OFF" || k === "DARK_OFF_ONE") v = p.dir + (!p.dist ? ".ANY" : k === "DARK_OFF" && p.dist > 2 ? ".FAR" : "");
  else if (k === "ROOM_DIR_SG" || k === "ROOM_DIR_P" || k === "OFF_PROP" || k === "OFF_SG" || k === "OFF_A") v = p.dir;
  else if (k === "EDGE" || k === "ZONE_EDGE" || k === "OCT_OF" || k === "DIR_SAME_ROOM" || k === "ZONE_MOST") v = p.dir; // 2026-11-21, the position family: N / S / E / W, the last two also NE / NW / SE / SW
  else if (k === "BANK_SIDE") v = p.dir; // 2026-11-21, water: "on the north side of the creek"
  else if (k === "EDGE2") v = p.axis; // ROW / COLUMN
  else if (k === "MIX_MF") v = p.trait; // MALE / FEMALE: "another man and a woman" / "a man and another woman"
  else if (k === "OTHER_NOT_BESIDE") v = ctx.onlyOne(p.prop) ? "ONE" : null;
  else if (k === "ROW_NOT_HAS" || k === "COL_NOT_HAS") v = ctx.onlyOne(p.prop) ? "ONE" : null; // the author, 2026-11-21: "the fireplace" when the board holds one, "any fireplace" otherwise
  else if (k === "OFF_P" || k === "OFF2_P" || k === "OFF_ALONE_P") v = p.dir + (p.selfMatch ? ".SELF" : ""); // OFF2_P (2026-11-21): NE / NW / SE / SW
  else if (k === "OFF_BESIDE" || k === "ZONE_DIR_EMPTY" || k === "ZONE_DIR_OCC") v = p.dir; // 2026-11-21, the pointer family
  else if (k === "ONLY_G_ROOM") v = p.trait;
  else if (SELF_KINDS.includes(k) && p.selfMatch) v = "SELF";
  else if (COUNT_KINDS.includes(k)) v = p.atLeast ? "MIN" : p.count === 1 ? "ONE" : p.count === 2 ? "TWO" : null;
  else if (register === "HID" && k === "ON" && p.prop === "BED") v = "BED";
  else if (k === "BARE" && ctx.wording >= 4) v = "PLAIN"; // wording 4 (2026-11-23, the author: "keep bare ground, but don't explain what it is on the clue"): no list of floor props
  return ctx.w6(v != null && ctx.has(`${base}.${v}`) ? `${base}.${v}` : base); // wording 6: "the top row of her area"
}

function renderAtom(tok, ctx, register = "ATOM") {
  return fill(ctx.T(ctx.gKey(atomKey(tok, ctx, register), tok.subject)), tok.params || {}, ctx, undefined, tok.subject);
}

function globalKey(tok) {
  if (tok.kind === "DARK_LINE") return `GLOBAL.DARK_LINE.${tok.params.axis}`; // the dark row / column house rule: ROW or COLUMN
  return tok.kind === "NO_TWO_IN_ROOM" ? `GLOBAL.NO_TWO_IN_ROOM.${tok.params.trait}` : `GLOBAL.${tok.kind}`;
}

function render(tok, ctx, elims) {
  if (tok.templateKey) {
    let key = ctx.w6(tok.templateKey);
    if (key === tok.templateKey) {
      key = ctx.los(key);
      if (ctx.wording >= 6 && ctx.has(`${key}.SG`)) key += ".SG"; // wording 6 (engine shadoku_i18n.sg_key): "no scapegoat" where older cases say "nobody"
    }
    // wording 3 first (KEY.LOS), as the engine does; then wording 2: a hint step that says "any piano" reads "the piano" on a board with one (STEP_*.ONE)
    if (key.startsWith("STEP_") && ctx.theOne((tok.params || {}).prop) && ctx.has(`${key}.ONE`)) key += ".ONE";
    return fill(ctx.T(ctx.gKey(key, tok.who)), tok.params || {}, ctx, elims);
  }
  if (tok.subject) return renderAtom(tok, ctx);
  return fill(ctx.T(globalKey(tok)), tok.params || {}, ctx);
}

function part(entry, atoms) {
  if (Number.isInteger(entry)) return atoms[entry];
  if (entry && entry.fuse === "ALONE_IN_ROOM") return { templateKey: "FUSED.ALONE_IN_ROOM", who: atoms[entry.atoms[0]].subject, params: { room: atoms[entry.atoms[0]].params.room } };
  // "was alone in an area with a television": entry.atoms = [ZONE_HAS, ALONE]
  if (entry && entry.fuse === "ALONE_ZONE_HAS") return { templateKey: "FUSED.ALONE_ZONE_HAS", who: atoms[entry.atoms[0]].subject, params: { prop: atoms[entry.atoms[0]].params.prop } };
  throw new Error("unknown clue part");
}

/** Wording 6 (engine shadoku_i18n.but_room): a two-fact clue "<...> X" + "was not in the same area as X" reads "<...> X, but not in her area" (CLUE_BODY.BUT_ROOM); null otherwise. */
function butRoom(parts, ctx) {
  if (ctx.wording < 6 || parts.length !== 2 || !parts.every((x) => x.kind && x.subject)) return null;
  for (const [lead, diff] of [parts, [parts[1], parts[0]]]) {
    if (diff.kind === "DIFF_ROOM" && lead.kind !== "DIFF_ROOM" && (lead.params || {}).other === diff.params.other) {
      return { templateKey: "CLUE_BODY.BUT_ROOM", who: lead.subject, params: { lead, other: diff.params.other } };
    }
  }
  return null;
}

function renderClue(letter, ctx, full = true) {
  const [atoms, p] = ctx.clue(letter);
  const place = (p.place || []).map((x) => part(x, atoms)), people = (p.people || []).map((x) => part(x, atoms));
  const but = !(place.length && people.length) ? butRoom(place.length ? place : people, ctx) : null;
  const body = but ? but // wording 6: "was on the same diagonal as Felicity, but not in her area"
    : place.length && people.length
    ? { templateKey: "CLUE_BODY.BOTH", params: { subject: letter, place, people } }
    : { templateKey: "CLUE_BODY.ONE", params: { parts: place.length ? place : people } };
  if (!full) return render(body, ctx);
  return render({ templateKey: "CLUE", params: { subject: letter, body } }, ctx);
}

function renderAssassinClue(atoms, layout, ctx) {
  const parts = layout.parts.map((i) => atoms[i]);
  return fill(ctx.T("ASSASSIN_CLUE"), {
    subject: layout.subject,
    parts: parts.map((a) => ({ templateKey: atomKey(a, ctx, "HID"), params: a.params })),
  }, ctx);
}

/** t(key) → string, or undefined when no locale (nor the in-code English) has the key: the `tr` that caseRenderer / localizeHead / localizeCase read templates through. */
export const trOf = (t) => (k) => { const v = t(k); return typeof v === "string" && v !== k ? v : undefined; };

const attempt = (fn, fallback) => {
  try { const v = fn(); return typeof v === "string" && v ? v : fallback; } catch (e) { return fallback; }
};
/** The render functions of one case. Each takes the English stored in the JSON as its fallback. */
export function caseRenderer(d, tr) {
  const ctx = new Ctx(d, tr);
  return {
    clue: (letter, fb) => attempt(() => renderClue(letter, ctx), fb),
    assassinClue: (a, fb) => attempt(() => renderAssassinClue(a.atoms, a.clueTokens, ctx), fb),
    globalRule: (g, fb) => attempt(() => render({ kind: g.kind, params: g.params }, ctx), fb),
    step: (st, fb) => attempt(() => render({ templateKey: st.i18n.templateKey, params: st.i18n.params }, ctx, st.elims), fb),
    stepRule: (st, fb) => attempt(() => fill(ctx.T(ctx.los(st.i18n.ruleKey)), {}, ctx), fb),
    roomName: (id, fb) => attempt(() => ctx.roomName(id), fb),
    ruleByKey: (key, fb) => attempt(() => fill(ctx.T(ctx.los(key)), {}, ctx), fb),
    /** Strict variants (throw) for tests. */
    strict: {
      clue: (letter) => renderClue(letter, ctx),
      assassinClue: (a) => renderAssassinClue(a.atoms, a.clueTokens, ctx),
      globalRule: (g) => render({ kind: g.kind, params: g.params }, ctx),
      step: (st) => render({ templateKey: st.i18n.templateKey, params: st.i18n.params }, ctx, st.elims),
      stepRule: (st) => fill(ctx.T(ctx.los(st.i18n.ruleKey)), {}, ctx),
    },
  };
}

/** "Very Easy" → DIFFICULTY.VERY_EASY */
export const difficultyKey = (d) => `DIFFICULTY.${String(d || "").trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_").replace(/^_|_$/g, "")}`;

/**
 * A daily contract's date ("2026-11-03") in the page's language: "3 November" by default. Read as a calendar day, so no time zone
 * moves it to the day before.
 */
export function dailyDate(iso, opts = { day: "numeric", month: "long" }) {
  const [y, m, d] = String(iso || "").split("-").map(Number);
  let lang;
  try { lang = document.documentElement.lang || undefined; } catch (e) { /* no DOM (scripts/test-case-text.mjs) */ }
  try { return new Intl.DateTimeFormat(lang, opts).format(new Date(y, m - 1, d)); } catch (e) { return String(iso || ""); }
}
const fillIn = (s, vars) => String(s).replace(/\{(\w+)\}/g, (_, k) => (vars[k] == null ? "" : vars[k]));

/**
 * Title, subtitle and difficulty only (cheap; used by lists and envelopes). The English `difficulty` stays in `diffId`
 * (CSS classes and grouping use it); `difficulty` becomes the display name. A daily contract (`daily`: its date) shares one title
 * and subtitle for every day (ui.daily.title "Daily Contract · {date}", ui.daily.subtitle "{difficulty} · {theme}").
 */
export function localizeHead(p, tr) {
  if (!p) return p;
  const difficulty = tr(difficultyKey(p.diffId || p.difficulty)) || p.difficulty;
  if (p.daily || p.story) { // a Story contract (the app's pack: "story": true) shares the daily's subtitle key; its title key is app.story.<slot>.title
    const title = p.titleKey && tr(p.titleKey), subtitle = p.subtitleKey && tr(p.subtitleKey);
    return {
      ...p, diffId: p.diffId || p.difficulty, difficulty,
      title: title ? fillIn(title, { date: p.daily ? dailyDate(p.daily) : "" }) : p.title,
      subtitle: subtitle ? fillIn(subtitle, { difficulty, theme: tr(`THEME.${p.theme}`) || p.theme }) : p.subtitle,
    };
  }
  return {
    ...p,
    diffId: p.diffId || p.difficulty,
    title: (p.titleKey && tr(p.titleKey)) || p.title,
    subtitle: (p.subtitleKey && tr(p.subtitleKey)) || p.subtitle,
    difficulty,
  };
}

/**
 * Everything a case shows, in the active locale: head fields, `roomLabels` (zone names; `roomNames` stays English because the art
 * picks floors from it), each suspect's `clue`, `globalRules[].text` and every step's `text` / `rule`. Rebuilt from tokens; anything that
 * cannot be rebuilt keeps its English. Call it on the cast puzzle (after getCastForPuzzle) so the names match the portraits.
 */
export function localizeCase(p, tr) {
  if (!p) return p;
  const R = caseRenderer(p, tr);
  const head = localizeHead(p, tr);
  const step = (st) => (st.i18n ? { ...st, text: R.step(st, st.text), rule: R.stepRule(st, st.rule) } : st);
  return {
    ...head,
    roomLabels: (p.roomNames || []).map((n, i) => (p.roomIds && p.roomIds[i] ? R.roomName(p.roomIds[i], n) : n)),
    suspects: (p.suspects || []).map((s) => (s.atoms && s.clueTokens ? { ...s, clue: R.clue(s.id, s.clue) } : s)),
    ...(p.assassins ? { assassins: p.assassins.map((a) => (a.atoms && a.clueTokens ? { ...a, clue: R.assassinClue(a, a.clue) } : a)) } : null),
    globalRules: (p.globalRules || []).map((g) => (g.kind ? { ...g, text: R.globalRule(g, g.text) } : g)),
    steps: (p.steps || []).map((st) => (st.i18n ? step(st)
      : st.ruleKey ? { ...st, rule: R.ruleByKey(st.ruleKey, st.rule) } : st)), // old compact steps: only the rule name can be rebuilt
    ...(p.hints ? { hints: p.hints.map((h) => ({ ...h, chain: h.chain.map(step), place: step(h.place) })) } : null),
  };
}
