// Keyword quality: is this phrase something a person would really type into Google?
// Pure functions (no network, no cost). A phrase can be written on the site and still be a bad keyword, for example:
//   "102 406 e bike snow sand"                      loose numbers copied from a product spec table
//   "xt90 battery connector mt60 phase connectors"  two part codes glued into one product title
//   "48v 20ah 1000w 26 inch"                        a list of specs
//   "polo s shirts" / "e bike and"                  broken fragments
// This file removes those shapes. The AI judge (keyjudge.ts) then handles what rules cannot see.

const UNIT_NUM =
  /^\d+(?:[.,]\d+)?(?:v|w|kw|ah|mah|wh|mm|cm|m|km|kg|g|lb|lbs|oz|gb|tb|mb|hz|mp|k|l|ml|in|inch|inches|ft|x|pc|pcs|pack|ply|th|st|nd|rd)$/;
// part number / model code: letters and digits mixed (xt90, mt60, bbs01b, rtx4090) and NOT just a number with a unit (48v, 20ah)
const CODE = /^(?=.*[a-z])(?=.*\d)[a-z0-9]{3,}$/;
// single letters that are real words / prefixes in search phrases ("e bike", "x ray", "t shirt", "v neck", "3d")
const OK_SINGLE = new Set(["e", "x", "t", "v", "a"]);

/** a bare number (102) or a part code (xt90, mt60, bbs01b): the tokens that turn a product title into spec soup. Units like 48v / 20ah are NOT noisy. */
export const isNoisyToken = (t: string) =>
  /^\d+$/.test(t) || (!UNIT_NUM.test(t) && CODE.test(t));

export type Shape = { ok: boolean; reason?: string };

/** tokens = the phrase split on spaces (already lower case, letters/digits only, as the grounding module stores them) */
export function keywordShape(phrase: string): Shape {
  const toks = phrase
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
  const n = toks.length;
  if (n < 1) return { ok: false, reason: "empty" };
  if (n > 6) return { ok: false, reason: "too long" };

  let pure = 0,
    units = 0,
    codes = 0;
  const seen = new Set<string>();
  for (const t of toks) {
    if (/^\d+$/.test(t)) pure++;
    else if (UNIT_NUM.test(t)) units++;
    else if (CODE.test(t)) codes++;
    if (t.length === 1 && !/\d/.test(t) && !OK_SINGLE.has(t))
      return { ok: false, reason: "broken word" };
    if (t.length >= 2 && seen.has(t)) return { ok: false, reason: "repeated word" };
    seen.add(t);
  }

  if (pure >= 2) return { ok: false, reason: "loose numbers" };
  // one bare number is fine in a short phrase that does not start with it ("iphone 15", "model 3"); in a longer phrase it is a
  // piece of a spec / model line ("e bike snow sand 4", "406 e bike snow sand")
  if (pure === 1 && (n > 3 || /^\d+$/.test(toks[0])))
    return { ok: false, reason: "loose number" };
  if (codes >= 2) return { ok: false, reason: "two or more part codes" };
  if (codes >= 1 && n > 4) return { ok: false, reason: "long product title with a part code" };
  if (units >= 3) return { ok: false, reason: "spec list" };
  if (units >= 1 && pure >= 1) return { ok: false, reason: "spec fragment" };
  if (units + codes + pure >= Math.ceil(n / 2) + 1 && n >= 3)
    return { ok: false, reason: "mostly numbers and codes" };
  // a phrase that is nothing but short non-words (no vowels in any token) is a code dump
  if (!toks.some((t) => /[aeiouy\u00e0-\u00ff]/.test(t)) && !toks.some((t) => /[\p{Script=Han}\p{Script=Arabic}\p{Script=Cyrillic}\p{Script=Devanagari}]/u.test(t)))
    return { ok: false, reason: "no real words" };
  return { ok: true };
}

export const isRealKeyword = (phrase: string) => keywordShape(phrase).ok;

// =====================================================================================================================
// STRONG KEYWORD VERDICT (one source of truth: used by the edge functions AND by the browser, so this file has no imports)
// A phrase gets a score 0-100 and a list of reasons. "hard" means it can never be a keyword (search operators, quotes, urls...).
// =====================================================================================================================

/** the " (brand)" label the tool adds itself to brand rows is not part of the phrase */
export const BRAND_LABEL = /\s*\(brand\)\s*$/i;

/** Google search operators and symbols: these are searches WE send (brand mentions, backlink hunts), never what a person types. */
export function hasSearchOperator(phrase: string) {
  const p = String(phrase ?? "").replace(BRAND_LABEL, "");
  return (
    /(?:^|[\s"\u201c\u201d'-])-?(?:site|intext|inurl|intitle|allintext|allinurl|allintitle|filetype|ext|related|cache|link|info|define):/i.test(p) ||
    /(?:^|\s)[-\u2212\u2013\u2014][a-z0-9]/i.test(p) ||
    /["\u201c\u201d\u201e\u201f\u00ab\u00bb]/.test(p) ||
    /\s(?:OR|AND)\s/.test(p) ||
    /[|*~=<>{}\[\]\\^]/.test(p)
  );
}

export type KeywordVerdict = {
  ok: boolean;
  score: number; // 0 (never a keyword) .. 100 (clean, natural phrase)
  hard: boolean; // true = rejected by a rule that no learning may override
  reasons: string[];
};

export function keywordVerdict(raw: string): KeywordVerdict {
  const phrase = String(raw ?? "").replace(BRAND_LABEL, "").replace(/\s+/g, " ").trim();
  const hard: string[] = [];
  const soft: [string, number][] = [];

  if (!phrase) return { ok: false, score: 0, hard: true, reasons: ["empty"] };
  if (hasSearchOperator(phrase)) hard.push("search operator or quotes (a helper search, not a keyword)");
  if (/https?:|www\.|@/i.test(phrase)) hard.push("web address or email");
  if (/[\u0000-\u001f\u007f]|\p{Extended_Pictographic}/u.test(phrase)) hard.push("emoji or control characters");
  if (phrase.length > 90) hard.push("too long");
  const words = phrase.split(" ");
  if (words.length > 9) hard.push("too many words");
  if (words.some((w) => (w.match(/\p{L}/gu) ?? []).length >= 25)) hard.push("glued words");

  const nonSpace = phrase.replace(/\s/g, "");
  const wordChars = (nonSpace.match(/[\p{L}\p{N}'\u2019-]/gu) ?? []).length;
  if (nonSpace.length && wordChars / nonSpace.length < 0.7) hard.push("too many symbols");

  // the site-phrase shape rules (spec soup, part codes, fragments) only lower the score here: a long natural question or "e bike 2024"
  // is a fine keyword, while the seed selection (isRealKeyword) stays strict for phrases copied from a website
  const shape = keywordShape(phrase);
  if (!shape.ok) soft.push([shape.reason ?? "not a natural phrase", 35]);

  if (/[()]/.test(phrase)) soft.push(["brackets", 25]);
  if (/\b[a-z0-9-]{2,}\.(?:com|net|org|io|co|uk|us|pk|in|de|fr|shop|store|app)\b/i.test(phrase)) soft.push(["looks like a domain name", 30]);
  if (words.some((w) => (w.match(/\p{L}/gu) ?? []).length >= 18)) soft.push(["very long word", 20]);
  if (phrase.length <= 2) soft.push(["too short", 40]);
  if (/(.)\1{3,}/.test(phrase)) soft.push(["repeated characters", 30]);

  const penalty = soft.reduce((a, [, n]) => a + n, 0);
  let score = Math.max(0, 100 - penalty);
  if (hard.length) score = Math.min(score, 10);
  return {
    ok: !hard.length && score >= 50,
    score,
    hard: hard.length > 0,
    reasons: [...hard, ...soft.map(([r]) => r)],
  };
}

export const isGoodKeyword = (phrase: string) => keywordVerdict(phrase).ok;

/** Removes bad keywords from every keyword list of a saved report (used when an old saved check is opened). */
export function dropBadKeywords<T>(report: T): T {
  if (!report || typeof report !== "object") return report;
  const x: Record<string, unknown> = { ...(report as Record<string, unknown>) };
  const keep = (item: unknown) => {
    if (typeof item === "string") return isGoodKeyword(item);
    const k = (item as { keyword?: unknown } | null)?.keyword;
    return typeof k === "string" ? isGoodKeyword(k) : true;
  };
  for (const key of ["rankings", "keywordTable", "ideaTable", "ideas", "gaps", "siteKeywords"])
    if (Array.isArray(x[key])) x[key] = (x[key] as unknown[]).filter(keep);
  if (x.keywordEvidence && typeof x.keywordEvidence === "object")
    x.keywordEvidence = Object.fromEntries(
      Object.entries(x.keywordEvidence as Record<string, unknown>).filter(([k]) => isGoodKeyword(k)),
    );
  return x as T;
}