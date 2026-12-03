import { admin } from "./utils.ts";
import { dropBadKeywords, keywordVerdict } from "./keyrules.ts";

// SELF-LEARNING KEYWORD SCORES (migration 020_keyword_scores.sql).
// Every keyword the tool meets gets a score 0-100 that is SAVED, so the same mistake is never repeated:
//   1. rules      keyrules.ts gives a first score (operators, urls, spec soup...). "hard" failures can never be overridden.
//   2. memory     keyword_scores remembers every earlier verdict (rules, the AI editor, a keyword that really ranked on Google, a manual lock).
//   3. words      keyword_token_stats counts, per word, how often it appeared in good and in bad keywords. A new phrase made of words
//                 that were mostly bad before loses points; words that were mostly good gain points.
// Everything is best effort: if the migration has not been run yet the rules alone still work.

const norm = (k: string) => k.toLowerCase().replace(/\s*\(brand\)\s*$/i, "").replace(/\s+/g, " ").trim();
const tokensOf = (k: string) =>
  [...new Set(norm(k).split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 3))];

async function chunked<T>(items: T[], size: number, fn: (part: T[]) => Promise<void>) {
  for (let i = 0; i < items.length; i += size) await fn(items.slice(i, i + size));
}

export type Source = "rules" | "ai" | "ranked" | "learned" | "user";
type Stored = { keyword: string; score: number; verdict: "good" | "bad" | "unsure"; source: string; locked: boolean };
export type Scored = { keyword: string; ok: boolean; score: number; reasons: string[]; stored: boolean };
export type LearnItem = { keyword: string; score: number; verdict: "good" | "bad"; reasons?: string[]; source: Source };

async function loadStored(keywords: string[]): Promise<Map<string, Stored>> {
  const out = new Map<string, Stored>();
  try {
    await chunked(keywords, 150, async (part) => {
      const { data } = await admin()
        .from("keyword_scores")
        .select("keyword, score, verdict, source, locked")
        .in("keyword", part);
      for (const r of (data ?? []) as Stored[]) out.set(r.keyword, r);
    });
  } catch {
    /* migration 020 not run yet */
  }
  return out;
}

/** share of BAD uses for every word that has enough history (5+ uses). Words without history are left out. */
async function loadBadRates(tokens: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  try {
    await chunked(tokens, 150, async (part) => {
      const { data } = await admin().from("keyword_token_stats").select("token, good, bad").in("token", part);
      for (const r of (data ?? []) as { token: string; good: number; bad: number }[]) {
        const n = r.good + r.bad;
        if (n >= 5) out.set(r.token, r.bad / n);
      }
    });
  } catch {
    /* migration 020 not run yet */
  }
  return out;
}

/** Saves verdicts (and updates the word statistics in the same step, inside the database). */
export async function learnKeywords(items: LearnItem[]) {
  const seen = new Map<string, LearnItem>();
  for (const it of items) {
    const k = norm(it.keyword);
    if (k && k.length <= 120 && !seen.has(k)) seen.set(k, { ...it, keyword: k });
  }
  const list = [...seen.values()].slice(0, 600);
  if (!list.length) return;
  try {
    await chunked(list, 150, async (part) => {
      await admin().rpc("learn_keywords", {
        p_items: part.map((x) => ({
          keyword: x.keyword,
          score: Math.max(0, Math.min(100, Math.round(x.score))),
          verdict: x.verdict,
          reasons: (x.reasons ?? []).slice(0, 4),
          source: x.source,
        })),
      });
    });
  } catch {
    /* optional */
  }
}

/**
 * Scores a list of phrases: rules first, then what the database remembers, then what it learned about the words.
 * New verdicts are saved straight away (the next run already knows them).
 */
export async function scoreKeywords(phrases: string[]): Promise<Map<string, Scored>> {
  const result = new Map<string, Scored>();
  const unique = [...new Set(phrases.map(norm).filter(Boolean))];
  if (!unique.length) return result;

  const rules = new Map(unique.map((k) => [k, keywordVerdict(k)]));
  const stored = await loadStored(unique);
  const needTokens = unique.filter((k) => !stored.has(k) && !rules.get(k)!.hard);
  const rates = await loadBadRates([...new Set(needTokens.flatMap(tokensOf))]);

  const fresh: LearnItem[] = [];
  for (const k of unique) {
    const r = rules.get(k)!;
    const s = stored.get(k);
    let score = r.score;
    let ok = r.ok;
    const reasons = [...r.reasons];
    if (s?.locked) {
      ok = s.verdict === "good";
      score = s.score;
    } else if (r.hard) {
      ok = false; // a hard rule failure is final, whatever was learned
    } else if (s) {
      // remembered verdict: a keyword that was judged bad before stays bad; a good one keeps its rule score averaged with the memory
      if (s.verdict === "bad" && s.score <= 30) {
        ok = false;
        score = s.score;
        reasons.push("rejected before");
      } else {
        score = Math.round((r.score + s.score) / 2);
        ok = score >= 50;
      }
    } else {
      const rs = tokensOf(k).map((t) => rates.get(t)).filter((x): x is number => x != null);
      if (rs.length) {
        const rate = rs.reduce((a, b) => a + b, 0) / rs.length;
        const adj = Math.round((0.5 - rate) * 40); // mostly bad words: down to -20, mostly good words: up to +20
        if (adj < -5) reasons.push("its words were mostly in rejected keywords before");
        score = Math.max(0, Math.min(100, score + adj));
        ok = score >= 50;
      }
      fresh.push({ keyword: k, score, verdict: ok ? "good" : "bad", reasons, source: r.hard ? "rules" : rs.length ? "learned" : "rules" });
    }
    result.set(k, { keyword: k, ok, score, reasons, stored: !!s });
  }
  await learnKeywords(fresh);
  return result;
}

/** Keeps the phrases that score well. Returns what was kept and what was dropped (with the reason). */
export async function screenKeywords(phrases: string[]) {
  const scores = await scoreKeywords(phrases);
  const kept: string[] = [];
  const dropped: { keyword: string; reasons: string[] }[] = [];
  for (const p of phrases) {
    const s = scores.get(norm(p));
    if (!s || s.ok) kept.push(p);
    else dropped.push({ keyword: p, reasons: s.reasons });
  }
  return { kept, dropped, scores };
}

/** Teaches the database what this run found out: AI editor decisions and keywords that really rank on Google. */
export async function learnFromRun(o: { good?: string[]; bad?: string[]; source: Source }) {
  const items: LearnItem[] = [
    ...(o.good ?? []).map((keyword) => ({ keyword, score: o.source === "ranked" ? 95 : 80, verdict: "good" as const, source: o.source })),
    ...(o.bad ?? []).map((keyword) => ({ keyword, score: 15, verdict: "bad" as const, reasons: ["judged not a keyword"], source: o.source })),
  ];
  await learnKeywords(items);
}

/** Cleans a whole report (saved or new): rules first, then everything the database remembers as bad. */
export async function cleanReportKeywords<T>(report: T): Promise<T> {
  const first = dropBadKeywords(report);
  try {
    const x = first as unknown as Record<string, unknown>;
    const words: string[] = [];
    for (const key of ["rankings", "keywordTable", "ideaTable"])
      for (const row of (Array.isArray(x[key]) ? (x[key] as { keyword?: unknown }[]) : []))
        if (typeof row?.keyword === "string") words.push(row.keyword.replace(/\s*\(brand\)\s*$/i, ""));
    const { dropped } = await screenKeywords(words.slice(0, 1500));
    if (!dropped.length) return first;
    const bad = new Set(dropped.map((d) => norm(d.keyword)));
    const out: Record<string, unknown> = { ...x };
    for (const key of ["rankings", "keywordTable", "ideaTable"])
      if (Array.isArray(out[key]))
        out[key] = (out[key] as { keyword?: unknown }[]).filter(
          (r) => !(typeof r?.keyword === "string" && bad.has(norm(r.keyword.replace(/\s*\(brand\)\s*$/i, "")))),
        );
    return out as T;
  } catch {
    return first;
  }
}