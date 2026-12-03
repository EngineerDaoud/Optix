import {
  admin,
  handle,
  HttpError,
  json,
  requireUser,
  serperFetch,
  serperKeys,
} from "../_shared/utils.ts";
import { takeQuota } from "../_shared/quota.ts";
import { cleanReportKeywords, learnFromRun, screenKeywords } from "../_shared/kwscore.ts";
import {
  buildChecklist,
  emptyFlags,
  type CheckItem,
} from "../_shared/checklist.ts";
import {
  autocompleteInfo,
  domainStrengths,
  expandIdeas,
  keywordVolumes,
  seoEstimate,
  trafficFor,
} from "../_shared/traffic.ts";
import {
  adjustVolume,
  classifyIntent,
  compareRuns,
  extractFeatures,
  featureFactor,
  groupTopics,
  isJunkPhrase,
  isUtilityUrl,
  keywordDifficulty,
  opportunity,
  parseScope,
  scopeCountries,
  shareOfVoice,
  volumeRange,
  type Features,
  type KeywordEvidence,
  type SerpDomain,
} from "../_shared/keywords.ts";
import { claude, setAiDeadline } from "../_shared/ai.ts";
import { isRealKeyword } from "../_shared/keyquality.ts";
import { judgeKeywords } from "../_shared/keyjudge.ts";
import {
  analysePage,
  canon,
  fetchPage,
  hostOf,
  isLimited,
  LinkStats,
  norm,
  Page,
} from "../_shared/analyse.ts";
import { recordUniverse } from "../_shared/universe.ts";
import {
  buildCorpus,
  extractSiteKeywords,
  groundPhrase,
  groundSeeds,
  surfaceForms,
  type Corpus,
  type Evidence,
  type Mode,
  type SiteKeyword,
} from "../_shared/grounding.ts";
import {
  bankTableRows,
  loadBankForDomain,
  type BankAttach,
} from "../_shared/attach.ts";
import { bankSignals, computeAuthority } from "../_shared/authority.ts";
import { verifiedSignals } from "../_shared/googlemetrics.ts";
import {
  bankEvidence,
  normKw,
  noteLookups,
  rankTrends,
  recordRanks,
  saveEvidence,
  saveKeywordDetails,
  saveSnapshot,
  serpGet,
  serpPut,
} from "../_shared/bank.ts";
import {
  clean,
  crux,
  detectTech,
  domainAge,
  domainDetails,
  get,
  openPageRank,
  isShared,
  meta,
  parseInput,
  psi,
  rootDomain,
  schemaTypes,
  tranco,
} from "../_shared/siteinfo.ts";

// Domain Research agent: works for ANY public website, free data only.
// crawl -> per-page issues -> AI understands the site -> Serper rank check -> competitors + gaps -> AI action plan -> save.
// Search volume, traffic and Keyword Difficulty are ESTIMATES built from free signals (real Google positions, SERP features,
// autocomplete, Tranco rank, AI) and are labelled as estimates in the UI. Backlink counts, DR/DA and revenue are never invented.
// Scope: "country" = one country, "world" = top markets added up, "topic" = same data grouped by content topic.

const MAX_PAGES = 12;
const CACHE_DAYS = 7;
const PLATFORM_NAMES = new Set([
  "wikipedia",
  "youtube",
  "reddit",
  "facebook",
  "instagram",
  "pinterest",
  "linkedin",
  "quora",
  "twitter",
  "x",
  "tiktok",
  "medium",
  "tripadvisor",
  "yelp",
  "trustpilot",
  "amazon",
  "ebay",
  "etsy",
  "google",
  "apple",
  "github",
  "bbc",
  "forbes",
]);
const COUNTRY_BY_TLD: Record<string, string> = {
  uk: "gb",
  pk: "pk",
  in: "in",
  ae: "ae",
  ca: "ca",
  au: "au",
  de: "de",
  fr: "fr",
  es: "es",
  it: "it",
  nl: "nl",
  sa: "sa",
  tr: "tr",
  br: "br",
  mx: "mx",
  za: "za",
  ng: "ng",
};
const LANG_BY_COUNTRY: Record<string, string> = {
  de: "de",
  fr: "fr",
  es: "es",
  mx: "es",
  it: "it",
  nl: "nl",
  br: "pt",
  tr: "tr",
};
const STOP = new Set(
  "this that with from your have will they their about which would there been were what when where more than also into only other some such these those them then very just like over most make made many much each both here does doing being while after before under again once because without within between through during against could should shall might must can our out are was for and the not but you all any her his its who why how get got use used using new one two".split(
    " ",
  ),
);

type Sev = "high" | "medium" | "low";
type PageIssue = {
  id: string;
  label: string;
  severity: Sev;
  fix: string;
  detail?: string;
};
type Hit = { position: number; title: string; url: string; domain: string };
type Ranking = {
  keyword: string;
  position: number | null;
  url: string | null;
  title: string | null;
  top: Hit[];
  commercial?: boolean;
  error?: string;
  features?: Features;
  /** the site itself runs a Google ad on this search: { pos } = ad position (1 = first ad). null = no own ad. */
  paid?: { pos: number } | null;
  serp?: { domains: SerpDomain[]; titleMatches: number };
};

const CATALOG: Record<string, { label: string; severity: Sev; fix: string }> = {
  status: {
    label: "Page did not load properly",
    severity: "high",
    fix: "Fix or redirect this URL. Pages that return errors lose rankings and waste crawl budget. Also remove it from the sitemap if it is gone.",
  },
  noindex: {
    label: "Blocked from Google (noindex)",
    severity: "high",
    fix: "Remove the noindex tag if this page should appear in search results.",
  },
  "no-title": {
    label: "Missing title tag",
    severity: "high",
    fix: "Add a unique <title> of about 30 to 60 characters that includes the main keyword of the page.",
  },
  "title-short": {
    label: "Title is too short",
    severity: "low",
    fix: "Use 30 to 60 characters so the title explains the page and includes the main keyword.",
  },
  "title-long": {
    label: "Title is too long",
    severity: "low",
    fix: "Keep the title under about 60 characters. Google cuts longer titles in the results.",
  },
  "dup-title": {
    label: "Duplicate title",
    severity: "medium",
    fix: "Give every page its own title. Identical titles make it hard for Google to tell pages apart.",
  },
  "no-desc": {
    label: "Missing meta description",
    severity: "medium",
    fix: "Add a meta description of 70 to 160 characters that sells the click.",
  },
  "desc-short": {
    label: "Meta description is too short",
    severity: "low",
    fix: "Expand it to 70 to 160 characters.",
  },
  "desc-long": {
    label: "Meta description is too long",
    severity: "low",
    fix: "Shorten it to about 160 characters so it is not cut off.",
  },
  "dup-desc": {
    label: "Duplicate meta description",
    severity: "low",
    fix: "Write a unique description for each page.",
  },
  "no-h1": {
    label: "Missing H1 heading",
    severity: "medium",
    fix: "Add one H1 that states what the page is about.",
  },
  "multi-h1": {
    label: "More than one H1 heading",
    severity: "low",
    fix: "Keep a single H1 and use H2 or H3 for sub-headings.",
  },
  thin: {
    label: "Thin content (under 300 words)",
    severity: "medium",
    fix: "Add useful, original content that answers what visitors search for. Merge or noindex pages that cannot be improved.",
  },
  "no-canonical": {
    label: "No canonical tag",
    severity: "low",
    fix: 'Add <link rel="canonical"> pointing to the preferred URL to avoid duplicate-content problems.',
  },
  alt: {
    label: "Images missing alt text",
    severity: "medium",
    fix: "Add short descriptive alt text to every meaningful image. It helps accessibility and image search.",
  },
  "no-size": {
    label: "Images without width and height",
    severity: "low",
    fix: "Add width and height attributes so the page does not jump while loading (layout shift).",
  },
  "no-viewport": {
    label: "No mobile viewport tag",
    severity: "high",
    fix: 'Add <meta name="viewport" content="width=device-width, initial-scale=1"> so the page is mobile friendly.',
  },
  "no-lang": {
    label: "No language set on the page",
    severity: "low",
    fix: 'Add a lang attribute to the <html> tag, for example lang="en".',
  },
  "no-og": {
    label: "No Open Graph tags",
    severity: "low",
    fix: "Add og:title, og:description and og:image so links look good when shared.",
  },
  slow: {
    label: "Slow server response",
    severity: "medium",
    fix: "Improve hosting, caching or server work. Aim for the first response in under 800 ms.",
  },
  mixed: {
    label: "Insecure (http) resources on an https page",
    severity: "medium",
    fix: "Load every image, script and style over https to avoid browser warnings.",
  },
  "broken-ext": {
    label: "Links to a broken external page",
    severity: "low",
    fix: "Remove or replace the external links that return errors. Dead outbound links hurt user trust and look neglected.",
  },
  "broken-link": {
    label: "Links to a broken page",
    severity: "medium",
    fix: "Update or remove the links that point to pages returning errors.",
  },
  "dup-h1": {
    label: "Duplicate H1 heading",
    severity: "low",
    fix: "Give every page its own H1 that says what that page is about. Pages with the same H1 compete with each other and confuse Google about which one to rank.",
  },
  "canon-other": {
    label: "Canonical points to a different page",
    severity: "low",
    fix: "Check that this is on purpose. A canonical that points to another URL tells Google to ignore this page and rank the other one. If this page should rank by itself, point its canonical to its own address.",
  },
  "canon-offsite": {
    label: "Canonical points to another website",
    severity: "high",
    fix: "This page tells Google that another website owns the content, so it will not rank. Point the canonical to this page's own address unless the content really is a copy from that site.",
  },
  "no-schema": {
    label: "No structured data (schema)",
    severity: "low",
    fix: "Add JSON-LD structured data that matches the page (Product, Article, FAQPage, LocalBusiness, BreadcrumbList). It helps Google understand the page and can unlock rich results such as prices, stars and FAQs.",
  },
  "few-links": {
    label: "Dead-end page (almost no internal links)",
    severity: "low",
    fix: "Add links from this page to related pages, categories or the next step. Pages with almost no links out stop visitors and crawlers from moving deeper into the site.",
  },
  "url-long": {
    label: "URL is very long",
    severity: "low",
    fix: "Use shorter, readable URLs (about 60 to 100 characters). Long URLs are cut in results, hard to share and often hide duplicate or filter pages.",
  },
  "url-messy": {
    label: "URL has parameters, capitals or underscores",
    severity: "low",
    fix: "Prefer clean lowercase URLs with hyphens between words and no tracking or filter parameters. If the parameters are needed, make sure the clean URL is the canonical.",
  },
  "schema-incomplete": {
    label: "Structured data has errors or missing fields",
    severity: "low",
    fix: "Fix the JSON-LD so Google can use it: give every Product a name, image and an offer with price, priceCurrency and availability; give every Article a headline, image, author and datePublished; make sure the JSON is valid. Test the page with Google's Rich Results Test.",
  },
  orphan: {
    label: "Orphan page (no internal links point to it)",
    severity: "medium",
    fix: "Link to this page from a related page, a menu or a category page. Google finds and values pages through links, a page nobody links to is hard to discover and ranks poorly.",
  },
  "title-stuffed": {
    label: "Title repeats the same word too often",
    severity: "low",
    fix: "Write the title as a natural phrase and use the main keyword once. Repeating a word 3 or more times looks spammy and can get the title rewritten by Google.",
  },
  "desc-same-title": {
    label: "Meta description is the same as the title",
    severity: "low",
    fix: "Write a different description that adds a benefit or call to action (70 to 160 characters). Repeating the title wastes the space under your result.",
  },
  "no-h2": {
    label: "Long page without sub-headings (H2)",
    severity: "low",
    fix: "Break long content into sections with descriptive H2 headings. It helps readers scan the page and helps Google understand its topics.",
  },
  "soft-404": {
    label: "Looks like an error page but returns 200 (soft 404)",
    severity: "high",
    fix: "The page says \"not found\" but the server answers 200 OK, so Google may index an empty page. Return a real 404 (or 410) status, or 301-redirect the URL to the closest live page, and remove it from the sitemap and internal links.",
  },
  "no-lazy": {
    label: "Images are not lazy-loaded",
    severity: "low",
    fix: "Add loading=\"lazy\" to images that are below the first screen. It makes the page load faster, which helps Core Web Vitals and rankings. Keep the main (first) image eager.",
  },
};
const WEIGHT: Record<Sev, number> = { high: 25, medium: 10, low: 3 };
const SOFT_404 =
  /\b(?:page not found|error 404|404 error|404 not found|404 page|(?:this|that|the) page (?:does(?:n'?t| not)|did(?:n'?t| not)) exist|nothing found|oops!? (?:that|this) page)\b|^\s*(?:404|not found)\s*(?:[|\-–—:!]|$)|\|\s*(?:404|not found)\s*$/i;

const isPlatform = (root: string) => PLATFORM_NAMES.has(root.split(".")[0]);

async function pool<T, R>(
  items: T[],
  size: number,
  worker: (x: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await worker(items[idx]);
      }
    }),
  );
  return out;
}

function parseJson(t: string): any {
  const s = t.replace(/```json|```/g, "").trim();
  const a = s.indexOf("{"),
    b = s.lastIndexOf("}");
  return JSON.parse(a >= 0 && b > a ? s.slice(a, b + 1) : s);
}

// ---------- 1. crawl ----------

async function discover(
  origin: string,
  hostKey: string,
  homeHtml: string,
  skipUrl: string,
): Promise<string[]> {
  const found: string[] = [];
  const add = (u: string) => {
    try {
      const x = new URL(u, origin);
      x.hash = "";
      if (!/^https?:$/.test(x.protocol)) return;
      if (x.hostname.toLowerCase().replace(/^www\./, "") !== hostKey) return;
      if (
        /\.(jpe?g|png|gif|webp|svg|pdf|zip|css|js|json|xml|ico|mp4|mp3|woff2?|txt|md|markdown|ya?ml|csv|rss|atom)$/i.test(
          x.pathname,
        )
      )
        return;
      found.push(x.toString());
    } catch {
      /* skip bad url */
    }
  };
  const locsOf = (xml: string) =>
    [...xml.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => m[1]);
  try {
    let sm = `${origin}/sitemap.xml`;
    try {
      const rb = await get(`${origin}/robots.txt`, 5000);
      if (rb.ok) {
        const m = (await rb.text()).match(/^\s*sitemap:\s*(\S+)/im);
        if (m) sm = m[1];
      }
    } catch {
      /* use default sitemap path */
    }
    const r = await get(sm, 8000);
    if (r.ok) {
      const xml = await r.text();
      let locs = locsOf(xml);
      if (/<sitemapindex/i.test(xml)) {
        const pages: string[] = [];
        for (const c of locs.slice(0, 2)) {
          try {
            const cr = await get(c, 8000);
            if (cr.ok) pages.push(...locsOf(await cr.text()));
          } catch {
            /* skip child sitemap */
          }
        }
        locs = pages;
      }
      locs.forEach(add);
    }
  } catch {
    /* no sitemap, fall back to links */
  }
  for (const m of homeHtml.matchAll(/<a\b[^>]*href=["']([^"'#]+)["']/gi))
    add(m[1]);

  const seen = new Set<string>([norm(skipUrl), norm(origin)]);
  const uniq: string[] = [];
  for (const u of found) {
    const key = norm(u);
    if (seen.has(key)) continue;
    seen.add(key);
    uniq.push(u);
  }
  const depth = (u: string) =>
    new URL(u).pathname.split("/").filter(Boolean).length;
  return uniq.sort((a, b) => depth(a) - depth(b));
}

// ---------- 2. issues, per page and per site ----------

function pageIssues(
  p: Page,
  ctx: {
    dupTitle: Set<string>;
    dupDesc: Set<string>;
    dupH1: Set<string>;
    broken: Set<string>;
    brokenExt: Set<string>;
    linkedTo?: Set<string> | null; // canonical URLs that at least one OTHER checked page links to (null = not every page was checked, so no orphan test)
    homeUrl?: string;
  },
): PageIssue[] {
  const out: PageIssue[] = [];
  const add = (id: string, detail?: string, severity?: Sev) => {
    const c = CATALOG[id];
    out.push({
      id,
      label: c.label,
      severity: severity ?? c.severity,
      fix: c.fix,
      ...(detail ? { detail } : {}),
    });
  };
  if (p.status === 200 && p.nonHtml) return out; // .md / .txt / .json / .pdf files are not web pages: HTML checks do not apply
  if (p.status !== 200) {
    add(
      "status",
      p.status === 0
        ? "The page could not be fetched (timeout or connection error)"
        : `Returned status ${p.status}`,
    );
    return out;
  }
  // A page the owner deliberately keeps out of Google (noindex) or a utility page (cart, login, privacy, contact...) is not
  // meant to rank, so snippet / thin-content / schema advice on it is noise that only lowers the Health score unfairly.
  const utility = isUtilityUrl(p.url);
  const snippetMatters = !p.noindex;
  const contentMatters = !p.noindex && !utility;
  if (p.noindex) add("noindex");
  if (!p.title) add("no-title");
  else if (snippetMatters) {
    if (p.title.length < 20) add("title-short", `${p.title.length} characters`);
    if (p.title.length > 65) add("title-long", `${p.title.length} characters`);
    if (ctx.dupTitle.has(p.title.trim().toLowerCase()))
      add("dup-title", p.title.slice(0, 80));
  }
  if (snippetMatters) {
    if (!p.description) add("no-desc");
    else {
      if (p.description.length < 70)
        add("desc-short", `${p.description.length} characters`);
      if (p.description.length > 165)
        add("desc-long", `${p.description.length} characters`);
      if (ctx.dupDesc.has(p.description.trim().toLowerCase())) add("dup-desc");
    }
  }
  const h1c = p.h1n ?? p.h1s.length;
  if (h1c === 0) add("no-h1");
  else if (h1c > 1) add("multi-h1", `${h1c} H1 headings`);
  if (contentMatters && p.words < 300) add("thin", `${p.words} words`);
  // soft 404: the page itself says "not found" but the server still answered 200
  if (
    p.words < 250 &&
    SOFT_404.test(`${p.title} | ${p.h1s?.[0] ?? ""}`.slice(0, 300))
  )
    add("soft-404", `Title / H1: ${(p.h1s?.[0] || p.title).slice(0, 80)}`);
  if (!p.canonical)
    add(
      "no-canonical",
      'No <link rel="canonical"> found in the <head> of this page',
    );
  if (p.images.noAlt > 0)
    add(
      "alt",
      `${p.images.noAlt} of ${p.images.total} images`,
      p.images.noAlt > 3 ? "medium" : "low",
    );
  if (p.images.noSize > 3)
    add("no-size", `${p.images.noSize} of ${p.images.total} images`);
  if (!p.viewport)
    add(
      "no-viewport",
      'No <meta name="viewport"> found in the <head> of this page',
    );
  if (!p.lang) add("no-lang", "The <html> tag has no lang attribute");
  if (!p.og && snippetMatters)
    add(
      "no-og",
      p.ogMissing?.length
        ? `Missing in the <head>: ${p.ogMissing.join(", ")}`
        : "No og:title, og:description or og:image found in the <head>",
    );
  if (p.ms > 2000)
    add(
      "slow",
      `${p.ms} ms to first response`,
      p.ms > 4000 ? "high" : "medium",
    ); // PageSpeed (Speed score) is the real speed test; this only catches clearly slow servers
  if (p.mixed > 0 && p.url.startsWith("https:"))
    add("mixed", `${p.mixed} http resources`);
  // ---- extra checks (use only data already collected for the page, no extra requests) ----
  const h1Text = (p.h1s?.[0] ?? "").trim().toLowerCase();
  if (h1Text && ctx.dupH1.has(h1Text)) add("dup-h1", p.h1s[0].slice(0, 80));
  if (p.canonical && p.canonical !== "yes") {
    const here = canon(p.url);
    const there = canon(p.canonical);
    if (here && there && here.replace(/\/$/, "") !== there.replace(/\/$/, "")) {
      const same = (u: string) => {
        try {
          return new URL(u).hostname.replace(/^www\./, "").toLowerCase();
        } catch {
          return "";
        }
      };
      if (same(p.url) && same(p.canonical) && same(p.url) !== same(p.canonical))
        add("canon-offsite", `Canonical: ${p.canonical.slice(0, 120)}`);
      else add("canon-other", `Canonical: ${p.canonical.slice(0, 120)}`);
    }
  }
  if (contentMatters && ctx.linkedTo) {
    const me = canon(p.url);
    const home = ctx.homeUrl ? canon(ctx.homeUrl) : null;
    if (me && me !== home && !ctx.linkedTo.has(me)) add("orphan");
  }
  if (snippetMatters && p.title) {
    const words = (p.title.toLowerCase().match(/[a-z0-9\u00c0-\uffff]{4,}/g) ?? []);
    const seen = new Map<string, number>();
    for (const w of words) seen.set(w, (seen.get(w) ?? 0) + 1);
    const rep = [...seen.entries()].find(([, n]) => n >= 3);
    if (rep) add("title-stuffed", `"${rep[0]}" appears ${rep[1]} times`);
  }
  if (
    snippetMatters &&
    p.title &&
    p.description &&
    p.title.trim().toLowerCase() === p.description.trim().toLowerCase()
  )
    add("desc-same-title");
  if (contentMatters && !p.schema?.length) add("no-schema");
  if (contentMatters && p.schemaIssues?.length)
    add(
      "schema-incomplete",
      p.schemaIssues.slice(0, 4).join("; "),
      p.schemaIssues.some((x) =>
        /Invalid JSON-LD|no price|missing offers|no questions/.test(x),
      )
        ? "medium"
        : undefined,
    );
  if (contentMatters && p.words > 600 && p.h2 === 0) add("no-h2", `${p.words} words, no H2`);
  if (p.linkStats.internal < 3) add("few-links", `${p.linkStats.internal} internal link(s) on this page`);
  if (p.url.length > 115) add("url-long", `${p.url.length} characters`);
  try {
    const u = new URL(p.url);
    if (u.search || /[A-Z_]/.test(u.pathname))
      add("url-messy", u.search ? "Has query parameters" : "Has capital letters or underscores");
  } catch {
    /* url unreadable: skip */
  }
  if (p.images.total > 6 && p.images.notLazy > Math.max(6, p.images.total * 0.8))
    add("no-lazy", `${p.images.notLazy} of ${p.images.total} images`);

  const broken = p.internalUrls.filter((u) => ctx.broken.has(canon(u) ?? ""));
  if (broken.length)
    add(
      "broken-link",
      `${broken.length} broken: ${broken.slice(0, 3).join(", ")}`,
      broken.length > 3 ? "high" : undefined,
    );
  const brokenX = p.externalLinks.filter((l) =>
    ctx.brokenExt.has(canon(l.url) ?? ""),
  );
  if (brokenX.length)
    add(
      "broken-ext",
      `${brokenX.length} broken: ${brokenX
        .slice(0, 3)
        .map((l) => l.url)
        .join(", ")}`,
    );
  return out;
}

// A page that fails to load (404, 5xx, timeout) or is a soft 404 is worth nothing to Google. It used to lose only one "high"
// issue (25 points) and still scored 75 / 100, so broken pages barely moved the site Health score.
const pageScore = (issues: PageIssue[]) =>
  issues.some((i) => i.id === "status")
    ? 0
    : Math.max(
        0,
        100 -
          issues.reduce((s, i) => s + WEIGHT[i.severity], 0) -
          (issues.some((i) => i.id === "soft-404") ? 25 : 0),
      );

// Pick pages from DIFFERENT parts of the site (collections, products, blog...) one by one, so the keyword ideas cover what the
// site really sells instead of only the first few pages that were crawled.
function diversePages(pages: Page[], n: number): Page[] {
  const ok = pages.filter((p) => p.status === 200 && !isUtilityUrl(p.url)); // cart, login, privacy... never feed keyword ideas
  const groups = new Map<string, Page[]>();
  for (const p of ok) {
    let g = "";
    try {
      g = new URL(p.url).pathname.split("/")[1] ?? "";
    } catch {
      /* keep home group */
    }
    (groups.get(g) ?? groups.set(g, []).get(g)!).push(p);
  }
  const lists = [...groups.values()];
  const out: Page[] = [];
  for (
    let round = 0;
    out.length < n && lists.some((l) => l.length > round);
    round++
  ) {
    for (const l of lists) if (l[round] && out.length < n) out.push(l[round]);
  }
  return out;
}

// Alternate two keyword lists (first list first), without repeats.
function mixSeeds(a: string[], b: string[], max = 25): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; out.length < max && (i < a.length || i < b.length); i++) {
    for (const w of [a[i], b[i]])
      if (w && !seen.has(w) && !isJunkPhrase(w) && isRealKeyword(w) && out.length < max) {
        seen.add(w);
        out.push(w);
      }
  }
  return out;
}

// ---------- 3. understand the site (AI, only from crawled text) ----------

async function understand(
  site: string,
  pages: Page[],
  want = 40,
  candidates: string[] = [],
) {
  const input = JSON.stringify({
    site,
    pages: diversePages(pages, 12).map((p) => ({
      url: p.url,
      title: p.title,
      description: p.description,
      h1: p.h1s.slice(0, 2),
      h2: (p.h2s ?? []).slice(0, 6),
      text: p.text.slice(0, 900),
    })),
    phrases_found_on_site: candidates.slice(0, 70),
  });
  const system = `You analyse a website using ONLY the page data provided. Return ONLY a JSON object, no markdown:
{"topic": "one short sentence", "audience": "one short sentence", "language": "two-letter code such as en", "offerings": ["main products, services or content types"], "seed_keywords": ["..."]}
Rules:
- seed_keywords: up to ${want} phrases of 2 to 5 words. EVERY phrase must be written on the website, word for word, in the page data you were given (titles, H1/H2 headings, descriptions, link text or body text). \"phrases_found_on_site\" is a list of phrases already found on the site: prefer choosing from it, and you may add other phrases only if you can see the same words in a row in the page data. Always give the FULL phrase as the site writes it (for example \"custom embroidered polo shirts\", not just \"polo shirts\", when the site always writes the longer phrase). Spread the phrases over EVERY product category, service and topic the pages show, not only the main one. Do NOT add search words that the site does not write (buy, price, cheap, best, near me, online, for sale) and do NOT invent phrases, models or products the pages do not show. Never use utility pages as keywords: about, contact, privacy, terms, cart, checkout, login, account, password reset, shipping or returns policy, FAQ.
- No keywords that are only the brand name. Do not invent facts. If the data is too thin, return fewer keywords. Fewer exact phrases are better than many guessed ones.`;
  let lastErr = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const j = parseJson(
        await claude(system, input, 1200 + want * 25, { json: true }),
      );
      const seen = new Set<string>();
      const seeds: string[] = [];
      for (const k of Array.isArray(j.seed_keywords) ? j.seed_keywords : []) {
        const w = String(k ?? "")
          .trim()
          .toLowerCase()
          .replace(/\s+/g, " ");
        if (
          w.length < 4 ||
          w.length > 70 ||
          w.split(" ").length > 6 ||
          seen.has(w) ||
          isJunkPhrase(w)
        )
          continue;
        seen.add(w);
        seeds.push(w);
      }
      if (!seeds.length) throw new Error("no keywords found");
      return {
        topic: String(j.topic ?? "").slice(0, 300),
        audience: String(j.audience ?? "").slice(0, 300),
        language: String(j.language ?? "")
          .toLowerCase()
          .slice(0, 2),
        offerings: (Array.isArray(j.offerings) ? j.offerings : [])
          .map((o: unknown) => String(o).slice(0, 80))
          .slice(0, 8),
        seeds: seeds.slice(0, want),
      };
    } catch (e) {
      lastErr = (e as Error).message;
    }
  }
  throw new Error(`AI could not read the site: ${lastErr}`);
}

// The site's own name, taken from og:site_name, the title, or the domain. Used for brand searches in the traffic estimate.
function brandName(html: string, host: string): string {
  const og =
    html.match(
      /<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']{2,60})["']/i,
    )?.[1] ??
    html.match(
      /<meta[^>]+content=["']([^"']{2,60})["'][^>]+property=["']og:site_name["']/i,
    )?.[1];
  let name = (og ?? "").trim();
  if (!name) {
    const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? "")
      .replace(/\s+/g, " ")
      .trim();
    const parts = title
      .split(/\s[|\u2013\u2014:-]\s/)
      .map((x) => x.trim())
      .filter(Boolean);
    name = parts.length > 1 ? parts[parts.length - 1] : "";
  }
  if (!name || name.length > 40 || name.split(" ").length > 4)
    name = host.split(".")[0];
  return name.toLowerCase();
}

// ---------- 4. rank check (Serper) ----------

// Results are saved in the serp_cache table (migration 006) for 3 days, so the same keyword is not paid for twice and any site's position
// can be read from the saved top results. "Re-run with fresh data" skips the read (useCache = false) and refreshes the saved copy.
async function serperSearch(
  q: string,
  gl: string,
  hl: string,
  num: number,
  useCache = true,
): Promise<any> {
  if (useCache) {
    const hit = await serpGet(q, gl, num);
    if (hit) return { ...hit.data, _cached: true, _fetchedAt: hit.fetchedAt };
  }
  const r = await serperFetch("search", { q, gl, hl, num });
  if (!r.ok) {
    const e = new Error(`Serper error ${r.status}`) as Error & {
      status: number;
    };
    e.status = r.status;
    throw e;
  }
  const j = await r.json();
  await serpPut(q, gl, num, j);
  return j;
}

async function checkRanks(
  keywords: string[],
  siteHost: string,
  siteRoot: string,
  shared: boolean,
  gl: string,
  hl: string,
  num: number,
  useCache = true,
  deadline = Infinity,
) {
  const rankings: Ranking[] = [];
  let cached = 0;
  const domains = new Map<
    string,
    { root: string; keywords: number; posSum: number }
  >();
  const ideas = new Set<string>();
  let requests = 0;
  let fatal = "";
  const isSite = (host: string) =>
    shared ? host === siteHost : rootDomain(host) === siteRoot;

  await pool(keywords, 6, async (keyword) => {
    if (fatal || Date.now() > deadline) return; // out of time: the keywords already checked are kept
    try {
      const j = await serperSearch(keyword, gl, hl, num, useCache);
      if (j._cached) cached++;
      else requests++;
      const organic: { title?: string; link?: string; position?: number }[] =
        Array.isArray(j.organic) ? j.organic.slice(0, num) : [];
      let position: number | null = null,
        url: string | null = null,
        title: string | null = null;
      const top: Hit[] = [];
      const serpDomains: SerpDomain[] = [];
      let titleMatches = 0;
      const kwWords = keyword.toLowerCase().match(/[a-z0-9]{3,}/g) ?? [];
      organic.forEach((o, idx) => {
        const link = o.link ?? "";
        const host = hostOf(link);
        if (!host) return;
        const pos = typeof o.position === "number" ? o.position : idx + 1;
        if (pos <= 10) {
          let home = false;
          try {
            home = new URL(link).pathname.replace(/\/+$/, "") === "";
          } catch {
            /* keep false */
          }
          serpDomains.push({
            p: pos,
            d: isSite(host) ? (shared ? siteHost : siteRoot) : rootDomain(host),
            home,
          });
          const tl = (o.title ?? "").toLowerCase();
          if (kwWords.length && kwWords.every((w) => tl.includes(w)))
            titleMatches++;
        }
        if (top.length < 5)
          top.push({
            position: pos,
            title: o.title ?? "",
            url: link,
            domain: rootDomain(host),
          });
        if (isSite(host)) {
          if (position === null) {
            position = pos;
            url = link;
            title = o.title ?? "";
          }
        } else {
          const root = rootDomain(host);
          const d = domains.get(root) ?? { root, keywords: 0, posSum: 0 };
          d.keywords++;
          d.posSum += pos;
          domains.set(root, d);
        }
      });
      for (const p of j.peopleAlsoAsk ?? [])
        if (p?.question) ideas.add(String(p.question));
      for (const s of j.relatedSearches ?? [])
        if (s?.query) ideas.add(String(s.query));
      const commercial =
        (Array.isArray(j.ads) && j.ads.length > 0) ||
        (Array.isArray(j.shopping) && j.shopping.length > 0);
      // paid keywords: is one of the ads on this result page the site's own? (free, same Serper answer, no extra call)
      let paid: { pos: number } | null = null;
      if (Array.isArray(j.ads))
        j.ads.forEach((a: { link?: string; position?: number }, i: number) => {
          if (paid) return;
          const h = hostOf(a?.link ?? "");
          if (h && isSite(h))
            paid = { pos: typeof a.position === "number" ? a.position : i + 1 };
        });
      rankings.push({
        keyword,
        position,
        url,
        title,
        top,
        commercial,
        paid,
        features: extractFeatures(j),
        serp: { domains: serpDomains, titleMatches },
      });
    } catch (e) {
      const status = (e as { status?: number }).status;
      if (status === 401 || status === 403)
        fatal = "Serper rejected the API key. Check SERPER_API_KEY.";
      else if (status === 402 || status === 429)
        fatal =
          "Serper credits or rate limit reached. Try again later or top up credits.";
      rankings.push({
        keyword,
        position: null,
        url: null,
        title: null,
        top: [],
        error: (e as Error).message,
      });
    }
  });

  const checked = rankings.filter((r) => !r.error);
  const all = [...domains.values()]
    .map((d) => ({
      domain: d.root,
      keywords: d.keywords,
      avgPosition: Math.round((d.posSum / d.keywords) * 10) / 10,
      share: checked.length
        ? Math.round((d.keywords / checked.length) * 100)
        : 0,
    }))
    .sort((a, b) => b.keywords - a.keywords || a.avgPosition - b.avgPosition);

  const gaps = checked
    .filter((r) => r.position === null && r.top.length)
    .slice(0, 10)
    .map((r) => ({ keyword: r.keyword, top: r.top.slice(0, 3) }));
  const own = new Set(keywords);
  return {
    rankings: rankings.sort(
      (a, b) => (a.position ?? 999) - (b.position ?? 999),
    ),
    competitors: all.filter((d) => !isPlatform(d.domain)).slice(0, 10),
    platforms: all.filter((d) => isPlatform(d.domain)).slice(0, 5),
    gaps,
    ideas: [...ideas]
      .filter((i) => !own.has(i.toLowerCase()) && !isJunkPhrase(i))
      .slice(0, 30),
    requests,
    cached,
    fatal,
  };
}

// ---------- 5. action plan (AI, must cite evidence from the data) ----------

async function makePlan(data: unknown) {
  const input = JSON.stringify(data);
  const system = `You are an SEO analyst. Use ONLY the data provided. Return ONLY a JSON object, no markdown:
{"tasks": [{"title": "short action title", "why": "one plain sentence", "action": "one concrete step", "priority": "high"|"medium"|"low", "evidence": "the exact numbers, keywords, page counts or URLs from the data this is based on"}]}
Rules:
- 6 to 10 tasks, most important first.
- "evidence" must repeat real values from the data (for example a keyword and its position, an issue count, a URL or a score). If you cannot point to evidence, do not write the task.
- Volumes, traffic and keyword difficulty in the data are rough ESTIMATES: if you use them, call them "estimated". Never mention backlink counts, domain authority or revenue. That data is not provided.
- Do not invent competitors, keywords, pages or numbers.`;
  const lc = input.toLowerCase();
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const j = parseJson(await claude(system, input, 2500, { json: true }));
      const tasks = (Array.isArray(j.tasks) ? j.tasks : [])
        .map((t: Record<string, unknown>) => ({
          title: String(t.title ?? "").slice(0, 140),
          why: String(t.why ?? "").slice(0, 300),
          action: String(t.action ?? "").slice(0, 400),
          priority: ["high", "medium", "low"].includes(String(t.priority))
            ? String(t.priority)
            : "medium",
          evidence: String(t.evidence ?? "").slice(0, 300),
        }))
        .filter((t: { title: string; action: string; evidence: string }) => {
          if (!t.title || !t.action || t.evidence.length < 8) return false;
          const toks = t.evidence.toLowerCase().match(/[a-z0-9.]{4,}/g) ?? [];
          return toks.filter((x) => lc.includes(x)).length >= 2; // evidence must really appear in the input
        })
        .slice(0, 10);
      if (tasks.length) return tasks;
    } catch {
      /* retry once */
    }
  }
  return [];
}

// If the AI step fails, still check rankings using phrases taken from titles and H1 headings (brand-only phrases are skipped).
function fallbackSeeds(pages: Page[], host: string): string[] {
  const brand = host.split(".")[0].replace(/[^a-z0-9]/g, "");
  const seen = new Set<string>();
  const out: string[] = [];
  const add = (raw: string) => {
    for (const part of raw.split(/\s[|\-–—:•·]\s|\|/)) {
      const w = part
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9\s'&]/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      const squashed = w.replace(/\s/g, "");
      const n = w.split(" ").length;
      if (
        w.length < 4 ||
        w.length > 60 ||
        n < 2 ||
        n > 6 ||
        seen.has(w) ||
        isJunkPhrase(w)
      )
        continue;
      if (
        squashed === brand ||
        brand.includes(squashed) ||
        squashed.includes(brand)
      )
        continue;
      seen.add(w);
      out.push(w);
    }
  };
  for (const p of diversePages(pages, pages.length)) {
    p.h1s.slice(0, 1).forEach(add);
    add(p.title);
  }
  return out.slice(0, 80);
}

// ---------- main ----------

const guessCountry = (host: string) =>
  COUNTRY_BY_TLD[host.split(".").pop() ?? ""] ?? "us";

Deno.serve(
  handle(async (req) => {
    const user = await requireUser(req);
    const body = await req.json();
    const u = parseInput(body.url);
    const host = u.hostname.toLowerCase().replace(/^www\./, "");
    const c = String(body.country ?? "").toLowerCase();
    const gl = /^[a-z]{2}$/.test(c) ? c : guessCountry(host);
    const num = Number(body.depth) === 30 ? 30 : 10;
    // how many keywords to check: 40 by default (was 15), up to 100. Each one costs one Serper search, but saved results are reused for 3 days.
    const kwLimit = Math.min(100, Math.max(5, Number(body.maxKeywords) || 40));
    const scope = parseScope(body.scope);
    const serperKey = serperKeys().length > 0;
    const jobId = body.job_id ? String(body.job_id) : null; // set when the full-site crawl (crawl function) already ran
    const useCache = !body.fresh; // saved Google results and keyword numbers (data bank) are reused unless "Re-run with fresh data" was pressed

    // reuse a recent saved run so Serper credits are not wasted (the data bank below saves credits on top of this)
    if (!body.force && !jobId) {
      const since = new Date(
        Date.now() - CACHE_DAYS * 86_400_000,
      ).toISOString();
      const { data: cachedRows } = await admin()
        .from("research_runs")
        .select("id, result, created_at")
        .eq("user_id", user.id)
        .eq("host", host)
        .eq("country", gl)
        .eq("depth", num)
        .gte("created_at", since)
        .order("created_at", { ascending: false })
        .limit(5);
      // reports saved before version 3 may hold junk keywords (privacy policy, cart...) or lack difficulty, so they are ignored and re-made
      const data =
        (cachedRows ?? []).find(
          (r) =>
            (r.result?.meta?.scope ?? "country") === scope &&
            (r.result?.meta?.v ?? 1) >= 3 &&
            (r.result?.meta?.kwLimit ?? 15) >= kwLimit,
        ) ?? null;
      const staleNoSerper =
        (data?.result?.meta?.serperUsed === false ||
          (data?.result?.meta?.keywordsChecked ?? 1) === 0) &&
        serperKey;
      if (data && !staleNoSerper)
        // an old saved check may still hold bad keywords: they are removed (and remembered) before it is shown
        return json(
          await cleanReportKeywords({
            ...data.result,
            id: data.id,
            cached: true,
            createdAt: data.created_at,
          }),
        );
    }
    if (body.cacheOnly) return json({ miss: true });
    await takeQuota(user, "research"); // a real (not saved) run starts here, so it counts against the daily free limit

    const notes: string[] = [];
    const t0 = Date.now();
    setAiDeadline(t0 + 120_000); // keep well under the 150 s edge function limit
    const elapsed = () => Date.now() - t0;
    let homeRes: Response;
    try {
      homeRes = await get(u.toString(), 12000);
    } catch {
      throw new HttpError(
        502,
        "Could not open that website. Check the address and try again.",
      );
    }
    const homeMs = Date.now() - t0;
    const finalUrl = homeRes.url;
    const finalOrigin = new URL(finalUrl).origin;
    const finalHost = new URL(finalUrl).hostname
      .toLowerCase()
      .replace(/^www\./, "");
    const shared = isShared(finalHost);
    const siteRoot = rootDomain(finalHost);
    const isInternal = (h: string) =>
      shared ? h === finalHost : rootDomain(h) === siteRoot;
    const homeHtml = (homeRes.headers.get("content-type") ?? "").includes(
      "text/html",
    )
      ? (await homeRes.text()).slice(0, 1_500_000)
      : "";

    // slow free lookups run in parallel with the crawl
    const factsP = Promise.allSettled([
      Promise.race([
        psi(finalUrl),
        new Promise<never>((_, rej) =>
          setTimeout(
            () =>
              rej(
                new Error(
                  "Speed test took too long and was skipped. Press Re-run.",
                ),
              ),
            98000,
          ),
        ),
      ]),
      crux(finalOrigin),
      shared ? Promise.resolve(null) : tranco(siteRoot),
      shared ? Promise.resolve(null) : domainAge(siteRoot),
      shared ? Promise.resolve(null) : domainDetails(siteRoot),
      shared ? Promise.resolve(null) : openPageRank(siteRoot),
      Promise.race([
        psi(finalUrl, "desktop"),
        new Promise<never>((_, rej) =>
          setTimeout(
            () =>
              rej(
                new Error(
                  "Desktop speed test took too long and was skipped. Press Re-run.",
                ),
              ),
            98000,
          ),
        ),
      ]),
    ]);

    // crawl: use the full-site crawl job made by the `crawl` function, or fall back to a quick 12-page crawl
    let pages: Page[];
    let urlsDiscovered: number;
    let crawlInfo: Record<string, unknown> | null = null;
    const brokenSet = new Set<string>();
    const brokenExt = new Set<string>();
    const brokenStatus = new Map<string, number>();
    const badStatus = (st: number, kind: string) =>
      kind === "ext"
        ? st === 404 || st === 410 || st >= 500
        : st === 0 || (st >= 400 && ![401, 403, 429, 430].includes(st));
    if (jobId) {
      const { data: job } = await admin()
        .from("crawl_jobs")
        .select("*")
        .eq("id", jobId)
        .eq("user_id", user.id)
        .maybeSingle();
      if (!job) throw new HttpError(404, "Crawl not found. Start again.");
      type CrawlRow = {
        url: string;
        kind: string;
        status: number | null;
        page: Page | null;
      };
      const seenPage = new Set<string>();
      const loaded: Page[] = [];
      let linksChecked = 0;
      let discovered = 0; // internal URLs seen (pages + internal links)
      let limitedPages = 0; // pages the website would not show us because we asked too fast (429): unchecked, not broken
      // rows are handled batch by batch and then dropped, so a 500-page crawl never sits in memory all at once
      const handle = (r: CrawlRow) => {
        if (r.kind !== "ext") discovered++;
        const key = canon(r.url) ?? r.url;
        if (r.kind === "page" ? isLimited(r.page?.status ?? r.status) : isLimited(r.status)) {
          if (r.kind === "page") limitedPages++;
          return;
        }
        if (r.kind === "page" && r.page) {
          const pk = canon(r.page.url) ?? r.page.url;
          if (!seenPage.has(pk)) {
            seenPage.add(pk);
            loaded.push(r.page);
          }
        }
        if (r.kind !== "page") linksChecked++;
        const st = r.status;
        if (st === null || st === undefined) return;
        if (r.kind === "page" ? st !== 200 : badStatus(st, r.kind)) {
          if (r.kind === "ext") brokenExt.add(key);
          else if (r.kind === "link" || badStatus(st, "page")) {
            brokenSet.add(key);
            brokenStatus.set(key, st);
          }
        }
      };
      // 1) the crawled pages (these carry the big page data): small batches
      for (let from = 0; ; from += 60) {
        const { data } = await admin()
          .from("crawl_pages")
          .select("url, kind, status, page")
          .eq("job_id", jobId)
          .eq("kind", "page")
          .order("depth")
          .order("url")
          .range(from, from + 59);
        for (const r of (data ?? []) as CrawlRow[]) handle(r);
        if (!data || data.length < 60) break;
      }
      // 2) the link checks (status only, no page data): big batches
      for (let from = 0; ; from += 1000) {
        const { data } = await admin()
          .from("crawl_pages")
          .select("url, kind, status")
          .eq("job_id", jobId)
          .neq("kind", "page")
          .order("url")
          .range(from, from + 999);
        for (const r of (data ?? []) as Omit<CrawlRow, "page">[]) handle({ ...r, page: null });
        if (!data || data.length < 1000) break;
      }
      if (!loaded.length)
        throw new HttpError(502, "The crawl found no pages. Try again.");
      const homeKey = canon(finalUrl);
      loaded.sort(
        (x, y) =>
          Number(canon(y.url) === homeKey) - Number(canon(x.url) === homeKey),
      );
      pages = loaded;
      urlsDiscovered = discovered + (job.skipped ?? 0);
      crawlInfo = {
        full: true,
        maxPages: job.max_pages,
        rendered: job.rendered ?? 0,
        skipped: job.skipped ?? 0,
        linksChecked,
      };
      if (limitedPages > 0)
        notes.push(
          `${limitedPages} page(s) could not be checked because the website slowed our checker down (status 429). They are not counted as problems and do not change the scores. Run the check again in a few minutes to include them.`,
        );
      if ((job.rendered ?? 0) > 0)
        notes.push(
          `${job.rendered} page(s) are built with JavaScript, so they were opened in a browser service to read their real text and links.`,
        );
      const jsOnly = pages.filter(
        (p) =>
          p.status === 200 &&
          !p.rendered &&
          p.words < 40 &&
          p.linkStats.internal < 3,
      ).length;
      if (jsOnly > 0)
        notes.push(
          `${jsOnly} page(s) look empty without JavaScript and could not be rendered (rendering is off, the render limit was reached, or the render service failed). Their word counts and links may be too low.`,
        );
      if ((job.skipped ?? 0) > 0)
        notes.push(
          `${job.skipped} more internal URLs were found than the crawl limits allow, so they were not checked.`,
        );
    } else {
      const homePage = analysePage(
        homeHtml,
        finalUrl,
        homeRes.status,
        homeMs,
        isInternal,
        homeRes.headers.get("x-robots-tag"),
      );
      const urls = await discover(finalOrigin, finalHost, homeHtml, finalUrl);
      const others = await pool(urls.slice(0, MAX_PAGES - 1), 5, (x) =>
        fetchPage(x, isInternal),
      );
      pages = [homePage, ...others.filter((p) => !isLimited(p.status))];
      urlsDiscovered = urls.length + 1;
      for (const p of pages)
        if (p.status !== 200) {
          const k = canon(p.url) ?? p.url;
          brokenSet.add(k);
          brokenStatus.set(k, p.status);
        }
    }

    // issues per page and per site
    const okPages = pages.filter((p) => p.status === 200);
    const dupOf = (key: (p: Page) => string) => {
      const g = new Map<string, number>();
      for (const p of okPages) {
        if (p.noindex || p.nonHtml) continue;
        const k = key(p).trim().toLowerCase();
        if (k) g.set(k, (g.get(k) ?? 0) + 1);
      }
      return new Set([...g.entries()].filter(([, n]) => n > 1).map(([k]) => k));
    };
    const ctx = {
      dupTitle: dupOf((p) => p.title),
      dupDesc: dupOf((p) => p.description),
      dupH1: dupOf((p) => p.h1s?.[0] ?? ""),
      broken: brokenSet,
      brokenExt,
      linkedTo: null as Set<string> | null,
      homeUrl: pages[0]?.url,
    };
    // Orphan test needs the whole site: only run it when every discovered page was fetched (a partial crawl would flag normal pages).
    if (
      pages.length >= 3 &&
      pages.length >= (urlsDiscovered ?? 0) &&
      !okPages.some((q) => (q.internalUrls?.length ?? 0) >= 300) // link lists are capped at 300 per page: a longer list may hide links
    ) {
      const linked = new Set<string>();
      for (const q of okPages) {
        const from = canon(q.url);
        for (const u of q.internalUrls ?? []) {
          const c = canon(u);
          if (c && c !== from) linked.add(c);
        }
      }
      ctx.linkedTo = linked;
    }
    const pageOut = pages.map((p) => {
      const issues = pageIssues(p, ctx);
      return {
        url: p.url,
        status: p.status,
        ms: p.ms,
        title: p.title,
        description: p.description,
        h1s: p.h1s,
        h2: p.h2,
        h3: p.h3,
        words: p.words,
        schema: p.schema,
        linkStats: p.linkStats,
        images: p.images,
        score: pageScore(issues),
        issues,
      };
    });
    const health = pageOut.length
      ? Math.round(pageOut.reduce((s, p) => s + p.score, 0) / pageOut.length)
      : 0;
    const byId = new Map<
      string,
      {
        id: string;
        label: string;
        severity: Sev;
        fix: string;
        count: number;
        examples: string[];
      }
    >();
    const severity = { high: 0, medium: 0, low: 0 };
    for (const p of pageOut) {
      for (const i of p.issues) {
        severity[i.severity]++;
        const g = byId.get(i.id) ?? {
          id: i.id,
          label: i.label,
          severity: CATALOG[i.id].severity,
          fix: i.fix,
          count: 0,
          examples: [],
        };
        g.count++;
        if (g.examples.length < 5) g.examples.push(p.url);
        byId.set(i.id, g);
      }
    }
    const order = { high: 0, medium: 1, low: 2 };
    const issues = [...byId.values()].sort(
      (a, b) => order[a.severity] - order[b.severity] || b.count - a.count,
    );

    // broken links with the pages that contain them
    const brokenMap = new Map<
      string,
      {
        url: string;
        status: number | null;
        kind: "internal" | "external";
        count: number;
        from: string[];
      }
    >();
    for (const p of pages) {
      for (const u of p.internalUrls) {
        const k = canon(u) ?? "";
        if (!brokenSet.has(k)) continue;
        const e = brokenMap.get(k) ?? {
          url: u,
          status: brokenStatus.get(k) ?? null,
          kind: "internal" as const,
          count: 0,
          from: [],
        };
        e.count++;
        if (e.from.length < 5 && !e.from.includes(p.url)) e.from.push(p.url);
        brokenMap.set(k, e);
      }
      for (const l of p.externalLinks) {
        const k = canon(l.url) ?? "";
        if (!brokenExt.has(k)) continue;
        const e = brokenMap.get(k) ?? {
          url: l.url,
          status: null,
          kind: "external" as const,
          count: 0,
          from: [],
        };
        e.count++;
        if (e.from.length < 5 && !e.from.includes(p.url)) e.from.push(p.url);
        brokenMap.set(k, e);
      }
    }
    const brokenLinks = [...brokenMap.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, 200);

    // totals for the links and images tabs, content terms
    const sum = (k: keyof LinkStats) =>
      pages.reduce((s, p) => s + p.linkStats[k], 0);
    const links = {
      internal: sum("internal"),
      external: sum("external"),
      nofollow: sum("nofollow"),
      dofollow: sum("dofollow"),
      noreferrer: sum("noreferrer"),
      noopener: sum("noopener"),
      anchors: sum("anchors"),
      external_list: pages
        .flatMap((p) =>
          p.externalLinks.map((l) => ({
            ...l,
            domain: hostOf(l.url),
            from: p.url,
          })),
        )
        .slice(0, 100),
    };
    const images = {
      total: pages.reduce((s, p) => s + p.images.total, 0),
      noAlt: pages.reduce((s, p) => s + p.images.noAlt, 0),
      noSize: pages.reduce((s, p) => s + p.images.noSize, 0),
      notLazy: pages.reduce((s, p) => s + p.images.notLazy, 0),
      worst: pages
        .flatMap((p) => p.images.badAlt.map((src) => ({ src, page: p.url })))
        .slice(0, 30),
    };
    const freq = new Map<string, number>();
    for (const p of okPages)
      for (const w of p.text.toLowerCase().match(/[a-z]{4,}/g) ?? [])
        if (!STOP.has(w)) freq.set(w, (freq.get(w) ?? 0) + 1);
    const terms = [...freq.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 25)
      .map(([word, count]) => ({ word, count }));

    // understand + rank
    let profile: Awaited<ReturnType<typeof understand>> | null = null;
    let ranks: Awaited<ReturnType<typeof checkRanks>> | null = null;
    let aiOk = true;
    // SITE-GROUNDED KEYWORDS: every keyword must be written on the crawled pages. Phrases are extracted from titles, headings,
    // descriptions, link text and body text, and anything the AI (or an old run, or Google) adds is checked against that text.
    // keywordMode "strict" (default) = the words must be written in a row on the site; "relaxed" also accepts search words
    // such as buy / price / best / near me added to a phrase the site does write.
    const kwMode: Mode = body.keywordMode === "relaxed" ? "relaxed" : "strict";
    const siteBrand = brandName(homeHtml, finalHost);
    // The link lists (up to 300 + 100 per page) were only needed for the broken-link and link totals above: free them now,
    // so a 300-page site does not keep tens of MB in memory while the keyword work and the AI calls run (status 546).
    // (the home page keeps its lists: the checklist reads its links)
    for (let i = 1; i < pages.length; i++) {
      pages[i].internalUrls = [];
      pages[i].externalLinks = [];
    }
    // On big sites the keyword extraction is the CPU-heavy part, so after the first 120 pages (home, menu and top pages come
    // first) each page only contributes a shorter body text and fewer link texts. Titles and headings are always kept in full.
    const corpusPages: Page[] =
      pages.length > 120
        ? pages.map((p, i) =>
            i < 120
              ? p
              : { ...p, text: p.text.slice(0, 1200), anchors: (p.anchors ?? []).slice(0, 40) },
          )
        : pages;
    const corpus: Corpus = buildCorpus(corpusPages, {
      brand: [siteBrand, finalHost.split(".")[0]],
      skipUrl: isUtilityUrl,
    });
    const siteKw: SiteKeyword[] = extractSiteKeywords(corpus, { limit: 120 });
    const siteForms = surfaceForms(
      pages,
      siteKw.map((k) => k.keyword),
    );
    const siteList = siteKw.map((k) => siteForms.get(k.keyword) ?? k.keyword);
    const keywordEvidence: Record<string, Evidence> = {};
    // phrases taken from the site are on the site by definition: no need to check them again
    siteKw.forEach((k, i) => {
      keywordEvidence[siteList[i]] = {
        mode: "exact",
        fields: k.fields,
        pages: k.pages,
        url: k.url,
      };
    });
    const notOnSite: string[] = [];
    const onlyOnSite = (list: string[]) => {
      const g = groundSeeds(list, corpus, siteKw, kwMode);
      notOnSite.push(...g.removed);
      const forms = surfaceForms(pages, g.kept);
      return g.kept.map((k) => {
        const shown = forms.get(k) ?? k;
        keywordEvidence[shown] = g.evidence[k];
        return shown;
      });
    };
    try {
      profile = await understand(
        finalUrl,
        pages,
        Math.min(50, kwLimit),
        siteList,
      );
      // phrases taken straight from the site come first, then the AI's choices that really are on the site
      profile.seeds = mixSeeds(
        siteList,
        onlyOnSite(profile.seeds),
        kwLimit + 15,
      );
      if (notOnSite.length)
        notes.push(
          `${notOnSite.length} AI keyword(s) were removed because they are not written on the site (for example: ${notOnSite.slice(0, 5).join(", ")}).`,
        );
      if (!profile.seeds.length) throw new Error("no keywords found on the site");
    } catch (e) {
      aiOk = false;
      notes.push((e as Error).message);
      const seeds = mixSeeds(
        siteList,
        onlyOnSite(fallbackSeeds(pages, finalHost)),
        kwLimit + 15,
      );
      if (seeds.length) {
        profile = {
          topic: "",
          audience: "",
          language: "",
          offerings: [],
          seeds,
        };
        notes.push(
          "Because the AI step failed, ranking keywords were taken from page titles and headings instead.",
        );
      }
    }
    // SAME KEYWORDS EVERY RUN: the AI writes a slightly different keyword list each time, which made rankings and traffic jump between runs.
    // So the keywords checked last time for this site are reused first (new ones only fill the empty slots).
    // Send newKeywords: true in the request to let the AI choose again.
    if (!body.newKeywords) {
      try {
        const { data: prevRun } = await admin()
          .from("research_runs")
          .select("rankings:result->rankings")
          .eq("user_id", user.id)
          .eq("host", host)
          .eq("country", gl)
          .order("created_at", { ascending: false })
          .limit(1);
        const prevList = (
          (
            prevRun?.[0] as
              { rankings?: { keyword?: string; error?: string }[] } | undefined
          )?.rankings ?? []
        )
          .filter((r) => r?.keyword && !r.error)
          .map((r) => String(r.keyword).toLowerCase());
        const stillOnSite = [...new Set(prevList)].filter(
          (k) => isRealKeyword(k) && groundPhrase(k, corpus, kwMode).mode !== "none",
        );
        const goneCount = new Set(prevList).size - stillOnSite.length;
        if (goneCount > 0)
          notes.push(
            `${goneCount} keyword(s) from the last run were dropped because they are not written on the site.`,
          );
        if (stillOnSite.length >= 3) {
          const keep = stillOnSite.slice(0, kwLimit);
          const extra = (profile?.seeds ?? []).filter((k) => !keep.includes(k));
          const seeds = [...keep, ...extra].slice(0, kwLimit + 15);
          profile = profile
            ? { ...profile, seeds }
            : { topic: "", audience: "", language: "", offerings: [], seeds };
          notes.push(
            `Same ${keep.length} keywords as the last run were checked, so results can be compared fairly.`,
          );
        }
      } catch {
        /* no earlier run: keep the new keywords */
      }
    }
    const hl = /^[a-z]{2}$/.test(profile?.language ?? "")
      ? profile!.language
      : (LANG_BY_COUNTRY[gl] ?? "en");
    // TOP-UP: when the AI and the page titles gave fewer phrases than asked for, real Google autocomplete phrases of the site's own seeds fill the rest
    // (ordered by how often Google suggests them). They are phrases real people type, so they are checked exactly like the AI ones.
    if (profile && serperKey && profile.seeds.length < kwLimit) {
      try {
        const own = new Set(profile.seeds);
        const need = kwLimit - profile.seeds.length;
        const more = await expandIdeas(
          profile.seeds,
          gl,
          hl,
          own,
          7000,
          4,
          Math.min(100, need * 2),
        );
        const add = more
          .filter(
            (x) =>
              x.keyword.split(" ").length >= 2 &&
              !isJunkPhrase(x.keyword) &&
              groundPhrase(x.keyword, corpus, kwMode).mode === "exact", // top-up phrases must be written word for word on the site
          )
          .slice(0, need)
          .map((x) => x.keyword);
        if (add.length) {
          profile = { ...profile, seeds: [...profile.seeds, ...add] };
          notes.push(
            `${add.length} more keywords were added from Google autocomplete to reach ${kwLimit}.`,
          );
        }
      } catch {
        /* top-up is optional */
      }
    }
    // AI EDITOR: the phrases above are all written on the site, but some are still not keywords (part-number soup, spec lists,
    // sentence fragments). The AI may only REMOVE such phrases from this list (it cannot add or change any), and the rest of the
    // site's own phrases fill the freed places. If the AI is busy the list stays as it is (the rule-based filter already ran).
    if (profile && aiOk && elapsed() < 70_000) {
      try {
        const have = new Set(profile.seeds.map((k) => k.toLowerCase()));
        const spare = siteList.filter((k) => !have.has(k.toLowerCase()));
        const j = await judgeKeywords(
          [...profile.seeds, ...spare],
          {
            site: finalHost,
            topic: profile.topic,
            offerings: profile.offerings,
            titles: pages.slice(0, 8).map((p) => p.title).filter(Boolean),
          },
          { max: 120 },
        );
        if (j.used) await learnFromRun({ good: j.kept.slice(0, 120), bad: j.dropped, source: "ai" });
        if (j.used || j.dropped.length) {
          const seeds = j.kept.slice(0, kwLimit + 15);
          if (seeds.length >= 3) {
            const gone = profile.seeds.filter((k) => !seeds.includes(k.toLowerCase()) && !seeds.includes(k));
            profile = { ...profile, seeds };
            if (gone.length)
              notes.push(
                `${gone.length} keyword(s) were removed because they are product codes, spec lists or phrases nobody searches (for example: ${gone.slice(0, 4).join(", ")}).`,
              );
          }
        }
        if (j.note) notes.push(`Keyword editor: ${j.note}.`);
      } catch {
        /* the editor is optional */
      }
    }
    // LEARNED SCORES: phrases the database already knows are bad (or that score badly by rules + learned words) are removed before any Google check is paid for
    if (profile) {
      try {
        const sc = await screenKeywords(profile.seeds);
        if (sc.dropped.length && sc.kept.length >= 3) {
          profile = { ...profile, seeds: sc.kept };
          notes.push(
            `${sc.dropped.length} keyword(s) were removed by the keyword score memory (for example: ${sc.dropped.slice(0, 3).map((d) => d.keyword).join(", ")}).`,
          );
        }
      } catch {
        /* the score memory is optional */
      }
    }
    // search volumes are asked now, in parallel with the Google checks, so they cannot run out of time later
    const brand = brandName(homeHtml, finalHost);
    // every keyword found on this site is kept forever in the keyword universe (migration 010)
    if (profile)
      await recordUniverse(
        profile.seeds.map((k) => ({
          keyword: k,
          country: gl,
          source: "site" as const,
          seed: finalHost,
        })),
      );
    const volP = profile
      ? keywordVolumes(
          [...new Set([...profile.seeds.slice(0, kwLimit), brand])],
          scopeCountries(scope, gl),
        ).catch(() => null)
      : null;
    if (profile && serperKey) {
      ranks = await checkRanks(
        profile.seeds.slice(0, kwLimit),
        finalHost,
        siteRoot,
        shared,
        gl,
        hl,
        num,
        useCache,
        t0 + 95_000,
      );
      if (ranks.fatal) notes.push(ranks.fatal);
    } else if (profile && !serperKey) {
      notes.push(
        "Ranking check skipped: SERPER_API_KEY is not set in Supabase secrets.",
      );
    }

    // how strong are the domains that rank? (Tranco, cached) -> Keyword Difficulty. Starts now, awaited later.
    const rk = ranks;
    const strengthP =
      rk && !rk.fatal
        ? (() => {
            const freq = new Map<string, number>();
            for (const r of rk.rankings)
              for (const h of r.serp?.domains ?? [])
                freq.set(h.d, (freq.get(h.d) ?? 0) + 1);
            const list = [...freq.entries()]
              .sort((a, b) => b[1] - a[1])
              .map(([d]) => d)
              .slice(0, 60);
            return domainStrengths(list, isPlatform).catch(
              () => ({}) as Awaited<ReturnType<typeof domainStrengths>>,
            );
          })()
        : null;

    // site facts
    const [speedR, fieldR, rankR, ageR, domR, oprR, speedDR] = await factsP;
    const val = <T>(r: PromiseSettledResult<T>, label: string): T | null => {
      if (r.status === "fulfilled") return r.value;
      const msg = (r.reason as Error)?.message ?? "failed";
      if (msg === "CRUX_BLOCKED") return null; // not an error for the user: PageSpeed field data is used instead
      notes.push(`${label}: ${msg}`);
      return null;
    };
    let speed = val(speedR, "Speed test");
    let speedDesktop = val(speedDR, "Desktop speed test");
    // Google sometimes cannot finish a heavy site in time. Then the last successful speed test of this site is shown instead of an empty box
    // (and a note says so), so the screen is never blank just because one run timed out.
    if (!speed || !speedDesktop) {
      try {
        const { data: old } = await admin()
          .from("research_runs")
          .select("created_at, site:result->site")
          .eq("user_id", user.id)
          .eq("host", host)
          .order("created_at", { ascending: false })
          .limit(6);
        for (const row of (old ?? []) as {
          created_at: string;
          site?: { speed?: any; speedDesktop?: any };
        }[]) {
          if (!speed && row.site?.speed) {
            speed = row.site.speed;
            notes.push(
              `Mobile speed scores are from the last successful test (${row.created_at.slice(0, 10)}) because Google timed out this time.`,
            );
          }
          if (!speedDesktop && row.site?.speedDesktop) {
            speedDesktop = row.site.speedDesktop;
            notes.push(
              `Desktop speed scores are from the last successful test (${row.created_at.slice(0, 10)}) because Google timed out this time.`,
            );
          }
          if (speed && speedDesktop) break;
        }
      } catch {
        /* no earlier run: the normal "press Re-run" message stays */
      }
    }
    // The desktop test only asks Google for the performance category (it is much faster). SEO, accessibility and best practices
    // are almost the same on desktop and mobile, so the empty rings of the desktop view show the mobile numbers.
    if (speed && speedDesktop?.scores) {
      for (const k of ["seo", "accessibility", "bestPractices"] as const)
        if (speedDesktop.scores[k] == null && speed.scores?.[k] != null)
          speedDesktop.scores[k] = speed.scores[k];
    }
    const field = val(fieldR, "Real-user speed") ?? speed?.field ?? null;
    const trancoRank = val(rankR, "Tranco rank");
    const age = val(ageR, "Domain age");
    const domain = val(domR, "Domain record");
    const opr = val(oprR, "OpenPageRank");

    // traffic: real numbers for your own connected sites, a rough guess for others
    let traffic: unknown = null;
    let extraRequests = 0;
    let extraCached = 0;
    let keywordTable: Record<string, unknown>[] = [];
    let bankAttach: BankAttach | null = null; // keywords the data bank already knew for this site (attached to the table below)
    let bankAttached = 0;
    let topics: ReturnType<typeof groupTopics> = [];
    let sov: ReturnType<typeof shareOfVoice> = [];
    let ideaTable: Record<string, unknown>[] = [];
    let kdCoverage: number | null = null;
    try {
      // SEO estimate: real Google positions x estimated searches x click rate
      let seo: ReturnType<typeof seoEstimate> | null = null;
      const checkedKw = ranks ? ranks.rankings.filter((r) => !r.error) : [];
      if (ranks && !ranks.fatal && checkedKw.length) {
        const extras =
          serperKey &&
          elapsed() < 90_000 &&
          checkedKw.some((r) => r.position !== null)
            ? scopeCountries(scope, gl).slice(1)
            : [];
        const countries = [gl, ...extras];
        const { volumes, source, truth, calibration } =
          (await volP) ??
          (await keywordVolumes(
            checkedKw.map((r) => r.keyword),
            countries,
          ));
        const k5 = [...checkedKw]
          .sort(
            (a, b) =>
              (volumes[b.keyword]?.[gl] ?? 0) - (volumes[a.keyword]?.[gl] ?? 0),
          )
          .slice(0, 5)
          .map((r) => r.keyword);
        const countryPositions: Record<
          string,
          Record<string, number | null>
        > = {};
        for (const c of extras) {
          const lang = LANG_BY_COUNTRY[c] ?? "en";
          const res: Record<string, number | null> = {};
          let failed = false;
          await pool(k5, 4, async (kw) => {
            if (failed) return;
            try {
              const j = await serperSearch(kw, c, lang, num, useCache);
              if (j._cached) extraCached++;
              else extraRequests++;
              const organic: { link?: string; position?: number }[] =
                Array.isArray(j.organic) ? j.organic.slice(0, num) : [];
              let pos: number | null = null;
              organic.forEach((o, idx) => {
                const h = hostOf(o.link ?? "");
                if (!h || pos !== null) return;
                if (shared ? h === finalHost : rootDomain(h) === siteRoot)
                  pos = typeof o.position === "number" ? o.position : idx + 1;
              });
              res[kw] = pos;
            } catch {
              failed = true;
            }
          });
          if (!failed) countryPositions[c] = res; // a country that failed is left out instead of counted as zero
        }
        // free sanity signals for the volumes: Google autocomplete + ads on the result page
        const evidence: Record<string, KeywordEvidence> = {};
        for (const r of checkedKw)
          evidence[r.keyword] = {
            ac: null,
            acRank: null,
            commercial: !!r.commercial,
            ads: r.features?.ads ?? 0,
          };
        const evKeys = [...checkedKw.map((r) => r.keyword), brand];
        if (elapsed() < 100_000) {
          const savedEv = useCache
            ? await bankEvidence(evKeys, gl)
            : new Map<string, { ac: number | null; acRank: number | null }>();
          const freshEv: {
            keyword: string;
            ac: number | null;
            acRank: number | null;
          }[] = [];
          await pool(evKeys, 5, async (kw) => {
            const hit = savedEv.get(normKw(kw));
            const { ac, acRank } = hit ?? (await autocompleteInfo(kw, gl, hl));
            if (!hit) freshEv.push({ keyword: kw, ac, acRank });
            const prev = evidence[kw];
            evidence[kw] = {
              ac,
              acRank,
              commercial: prev?.commercial ?? false,
              ads: prev?.ads ?? 0,
            };
          });
          await saveEvidence(freshEv, gl);
        }
        // brand search: where does the site rank for its own name?
        let brandRank: { keyword: string; position: number | null } | null =
          null;
        if (serperKey && elapsed() < 100_000 && brand.length >= 3) {
          try {
            const j = await serperSearch(brand, gl, hl, num, useCache);
            if (j._cached) extraCached++;
            else extraRequests++;
            const organic: { link?: string; position?: number }[] =
              Array.isArray(j.organic) ? j.organic.slice(0, num) : [];
            let pos: number | null = null;
            organic.forEach((o, idx) => {
              const h = hostOf(o.link ?? "");
              if (!h || pos !== null) return;
              if (shared ? h === finalHost : rootDomain(h) === siteRoot)
                pos = typeof o.position === "number" ? o.position : idx + 1;
            });
            brandRank = { keyword: brand, position: pos };
          } catch {
            /* brand check is optional */
          }
        }
        // every other keyword the data bank has seen this site rank for (saved Google results of earlier searches by anyone)
        // the missing volumes of those keywords are created now (max 60, only while there is time) and saved, so the bank grows with every search
        bankAttach = await loadBankForDomain(shared ? finalHost : siteRoot, gl, {
          fill: elapsed() < 70_000,
          fillLimit: 60,
        });
        const bank = bankAttach;
        seo = seoEstimate({
          gl,
          scope,
          rankings: ranks.rankings,
          volumes,
          volumeSource: source,
          evidence,
          brand: brandRank,
          urls: Math.max(urlsDiscovered, pages.length),
          countryPositions,
          trancoRank,
          depth: num,
          truth,
          bank,
          calibration,
        });
      }
      // keyword table: volume range, difficulty, intent, opportunity (the Ahrefs / Semrush "organic keywords" view, from free data)
      if (seo && ranks) {
        const strengths = (await strengthP) ?? {};
        const strengthMap: Record<string, number | undefined> = {};
        for (const [d, v] of Object.entries(strengths))
          strengthMap[d] = v.strength;
        const ownKey = shared ? finalHost : siteRoot;
        const rowBy = new Map(seo.keywords.map((r) => [r.keyword, r]));
        let knownSum = 0,
          knownN = 0;
        keywordTable = ranks.rankings
          .filter((r) => !r.error)
          .map((r) => {
            const row = rowBy.get(r.keyword);
            const volume = row?.volume ?? 0;
            const kd = r.serp
              ? keywordDifficulty(r.serp, strengthMap, r.features)
              : { kd: null, label: "Unknown", known: 0 };
            if (r.serp) {
              knownSum += kd.known;
              knownN++;
            }
            const opp = opportunity({
              volume,
              kd: kd.kd,
              position: r.position,
              features: r.features,
            });
            return {
              keyword: r.keyword,
              position: r.position,
              url: r.url,
              volume,
              volumeLow: row?.volumeLow ?? volume,
              volumeHigh: row?.volumeHigh ?? volume,
              volumeAll: row?.volumeAll ?? volume,
              visits: row?.visits ?? 0,
              kd: kd.kd,
              kdLabel: kd.label,
              intent: classifyIntent(r.keyword, brand, !!r.commercial),
              commercial: !!r.commercial,
              features: r.features ?? null,
              opportunity: opp.score,
              action: opp.action,
              gain: opp.gain,
              potential: opp.potential,
            };
          })
          .sort(
            (a, b) => (b.opportunity as number) - (a.opportunity as number),
          );
        kdCoverage = knownN ? Math.round((knownSum / knownN) * 100) : null;
        // earlier positions of every keyword from the rank history table: a real trend line per keyword
        const trends = await rankTrends(
          user.id,
          host,
          gl,
          keywordTable.map((k) => String(k.keyword)),
        );
        keywordTable = keywordTable.map((k) => {
          const t = trends.get(normKw(String(k.keyword)));
          return {
            ...k,
            trend: t
              ? { prev: t.prev, series: t.series, firstSeen: t.firstSeen }
              : null,
          };
        });
        // ATTACH: every other keyword the data bank knows this site ranks for joins the table (marked source "bank"), so the table
        // shows the checked keywords AND what earlier searches of anyone already found, like the "organic keywords" of the paid tools
        if (bankAttach?.rows.length) {
          const checkedKeys = new Set(
            keywordTable.map((k) => normKw(String(k.keyword))),
          );
          const extra = bankTableRows(bankAttach.rows, {
            exclude: checkedKeys,
            brand,
            limit: 400,
          });
          bankAttached = extra.length;
          keywordTable = [...keywordTable, ...extra].sort(
            (a, b) => (b.opportunity as number) - (a.opportunity as number),
          );
        }
        topics = groupTopics(
          keywordTable.map((k) => ({
            keyword: String(k.keyword),
            volume: Number(k.volume),
            visits: Number(k.visits),
            position: k.position as number | null,
            kd: k.kd as number | null,
          })),
        );
        sov = shareOfVoice(
          ranks.rankings
            .filter((r) => !r.error && r.serp)
            .map((r) => ({
              volume: rowBy.get(r.keyword)?.volume ?? 0,
              ff: featureFactor(r.features),
              ownPosition: r.position,
              domains: r.serp!.domains,
            })),
          ownKey,
          isPlatform,
        );
      }
      traffic = await trafficFor(user.id, finalHost, trancoRank, shared, seo);
    } catch (e) {
      notes.push(`Traffic: ${(e as Error).message}`);
    }

    // free keyword ideas from Google autocomplete, with estimated volume and intent
    if (profile && serperKey && ranks && !ranks.fatal && elapsed() < 85_000) {
      try {
        const own = new Set([
          ...profile.seeds,
          ...ranks.rankings.map((r) => r.keyword.toLowerCase()),
        ]);
        const raw = (
          await expandIdeas(profile.seeds, gl, hl, own, 12_000)
        ).slice(0, 30);
        if (raw.length && elapsed() < 100_000) {
          const { volumes: iv, truth: ivTruth } = await keywordVolumes(
            raw.map((x) => x.keyword),
            [gl],
          );
          ideaTable = raw
            .map((x) => {
              const ev: KeywordEvidence = {
                ac: null,
                acRank: x.hits >= 3 ? 0 : x.hits === 2 ? 2 : null,
                commercial: false,
              };
              const volume = ivTruth.has(`${x.keyword}|${gl}`)
                ? (iv[x.keyword]?.[gl] ?? 0)
                : adjustVolume(iv[x.keyword]?.[gl] ?? 0, ev);
              const rg = volumeRange(volume, ev);
              return {
                keyword: x.keyword,
                volume,
                volumeLow: rg.low,
                volumeHigh: rg.high,
                intent: classifyIntent(x.keyword, brand),
                popularity: x.hits,
              };
            })
            .sort((a, b) => b.volume - a.volume || b.popularity - a.popularity);
        }
      } catch {
        /* ideas are optional */
      }
    }

    // compare with the previous saved run of the same site and country: what grew, what fell
    let changes: ReturnType<typeof compareRuns> = null;
    try {
      const { data: prevRows } = await admin()
        .from("research_runs")
        .select(
          "created_at, health, rankings:result->rankings, visits:result->traffic->seo->organic->mid",
        )
        .eq("user_id", user.id)
        .eq("host", host)
        .eq("country", gl)
        .order("created_at", { ascending: false })
        .limit(1);
      const pr = prevRows?.[0] as
        | {
            created_at: string;
            health: number | null;
            rankings: unknown;
            visits: number | null;
          }
        | undefined;
      if (pr?.rankings) {
        const seoMid =
          (traffic as { seo?: { organic?: { mid?: number } } } | null)?.seo
            ?.organic?.mid ?? null;
        changes = compareRuns(
          {
            created_at: pr.created_at,
            result: {
              rankings: pr.rankings,
              meta: { health: pr.health },
              traffic: { seo: { organic: { mid: pr.visits } } },
            },
          },
          { rankings: ranks?.rankings ?? [], visitsMid: seoMid, health },
        );
      }
    } catch {
      /* first run, or history not available */
    }

    // action plan
    const plan =
      profile && aiOk
        ? await makePlan({
            site: finalHost,
            topic: profile.topic,
            pagesChecked: pages.length,
            healthScore: health,
            issueCounts: severity,
            speedMobile: speed?.scores ?? null,
            speedFixes: speed?.opportunities.map((o) => o.title) ?? [],
            issues: issues.map((i) => ({
              issue: i.label,
              pages: i.count,
              severity: i.severity,
              examples: i.examples.slice(0, 2),
            })),
            rankingsChecked: ranks
              ? {
                  country: gl,
                  depth: `top ${num}`,
                  keywords: ranks.rankings
                    .filter((r) => !r.error)
                    .map((r) => ({ keyword: r.keyword, position: r.position })),
                }
              : null,
            contentGaps:
              ranks?.gaps.map((g) => ({
                keyword: g.keyword,
                whoRanks: g.top.map((t) => `${t.domain}: ${t.title}`),
              })) ?? [],
            competitors: ranks?.competitors.slice(0, 5) ?? [],
            opportunities: keywordTable.slice(0, 8).map((k) => ({
              keyword: k.keyword,
              position: k.position,
              estimatedKeywordDifficulty: k.kd,
              action: k.action,
            })),
            shareOfVoice: sov.slice(0, 5).map((x) => ({
              domain: x.domain,
              sharePercent: x.share,
              own: x.own,
            })),
            changesSinceLastRun: changes
              ? {
                  up: changes.up,
                  down: changes.down,
                  gained: changes.gained,
                  lost: changes.lost,
                }
              : null,
          })
        : [];

    const keywordsChecked = ranks
      ? ranks.rankings.filter((r) => !r.error).length
      : 0;
    const rankedCount = ranks
      ? ranks.rankings.filter((r) => r.position !== null).length
      : 0;
    // SEO checklist (Technical / Content / Authority): every item is checked from the crawl or a real API, never guessed.
    // It runs last so it can reuse the crawl, the speed test and the competitors found above. A failure here never breaks the report.
    let checklist: CheckItem[] = [];
    if (elapsed() < 105_000) {
      try {
        const serperPost = async (path: string, extra: Record<string, unknown>) => {
          const r = await serperFetch(path, { gl, hl, ...extra });
          if (!r.ok) throw new Error(`Serper error ${r.status}`);
          return await r.json();
        };
        const cl = await Promise.race([
          buildChecklist({
            pages: pages.map((p) => ({ ...p, flags: p.flags ?? emptyFlags() })),
            homeHtml,
            finalUrl,
            origin: finalOrigin,
            host: finalHost,
            siteRoot,
            shared,
            speed,
            seeds: profile?.seeds ?? [],
            competitors: (ranks?.competitors ?? [])
              .map((x: { domain: string }) => x.domain)
              .slice(0, 5),
            brand,
            serperSearch: serperKey
              ? (q: string) => serperSearch(q, gl, hl, 10, useCache)
              : null,
            serperPlaces: serperKey
              ? (q: string) => serperPost("places", { q })
              : null,
            serperRecent: serperKey
              ? (q: string) => serperPost("search", { q, num: 10, tbs: "qdr:w" })
              : null,
          }),
          new Promise<never>((_, rej) =>
            setTimeout(() => rej(new Error("checklist timed out")), 30_000),
          ),
        ]);
        checklist = cl.items;
        extraRequests += cl.extraRequests;
      } catch (e) {
        notes.push(`SEO checklist could not be built: ${(e as Error).message}`);
      }
    }

    // Authority score: every free signal together (links, referring sites, traffic, keywords, rank, real users, age)
    let authority: ReturnType<typeof computeAuthority> = null;
    try {
      const sig = shared
        ? { referringDomains: null, top10Appearances: null, spam: null }
        : await bankSignals(siteRoot);
      const regYear = (domain as { registered?: string } | null)?.registered ??
        (age as { since?: string } | null)?.since ?? null;
      const ageYears = regYear
        ? Math.max(0, (Date.now() - new Date(regYear).getTime()) / (365.25 * 864e5))
        : null;
      // real Search Console / Analytics numbers when this user connected Google (never blocks the run: max 9 s)
      const verified = shared
        ? null
        : await Promise.race([
            verifiedSignals(user.id, siteRoot),
            new Promise<null>((r) => setTimeout(() => r(null), 9000)),
          ]).catch(() => null);
      authority = computeAuthority({
        verified,
        oprScore: (opr as { score?: number } | null)?.score ?? null,
        trancoRank: trancoRank ?? null,
        organicTraffic:
          (traffic as { seo?: { organic?: { mid?: number } } } | null)?.seo
            ?.organic?.mid ?? null,
        rankedKeywords: rankedCount ?? null,
        referringDomains: sig.referringDomains,
        top10Appearances: sig.top10Appearances,
        spam: sig.spam,
        realUsers: !!field,
        ageYears,
        pages: urlsDiscovered ?? null,
      });
    } catch (e) {
      notes.push(`Authority could not be built: ${(e as Error).message}`);
    }

    // PAGE FOR EVERY KEYWORD: the page that ranks in Google for it, or else the page of this site where the keyword is written.
    // The screen turns the keyword into a link to that page.
    const pageFor = (kw: string) => {
      const ev = keywordEvidence[kw] ?? groundPhrase(kw, corpus, kwMode);
      return ev.mode === "none"
        ? null
        : { url: ev.url, foundIn: ev.fields.slice(0, 3), pages: ev.pages };
    };
    try {
      const sc = await screenKeywords(keywordTable.map((k) => String(k.keyword)));
      if (sc.dropped.length) {
        const bad = new Set(sc.dropped.map((d) => d.keyword.toLowerCase()));
        keywordTable = keywordTable.filter((k) => !bad.has(String(k.keyword).toLowerCase()));
      }
    } catch {
      /* the score memory is optional */
    }
    for (const row of keywordTable as Record<string, unknown>[]) {
      const f = pageFor(String(row.keyword));
      row.sitePage = f?.url ?? null;
      row.foundIn = f?.foundIn ?? [];
      row.sitePages = f?.pages ?? 0;
    }
    for (const r of (ranks?.rankings ?? []) as any[]) {
      const f = pageFor(String(r.keyword));
      r.sitePage = f?.url ?? null;
      r.foundIn = f?.foundIn ?? [];
      r.sitePages = f?.pages ?? 0;
    }

    const result = {
      meta: {
        v: 3,
        kwLimit,
        url: finalUrl,
        host: finalHost,
        country: gl,
        scope,
        countries: scopeCountries(scope, gl),
        language: hl,
        depth: num,
        checkedAt: new Date().toISOString(),
        pagesCrawled: pages.length,
        urlsDiscovered,
        crawl: crawlInfo,
        keywordsChecked,
        rankedCount,
        serperRequests: (ranks?.requests ?? 0) + extraRequests,
        serperCached: (ranks?.cached ?? 0) + extraCached,
        serperUsed: !!ranks && !ranks.fatal, // a run where Serper failed (no credits, bad key) must not be saved as a good result
        health,
        kdCoverage,
        bankAttached, // keywords added to the table from the data bank (no new Google call)
        bankFilled: bankAttach?.filled ?? 0, // of the bank keywords, how many got their volume created by this run
        bankUnvolumed: bankAttach?.unvolumed ?? 0,
      },
      site: {
        status: homeRes.status,
        responseMs: homeMs,
        shared,
        tech: detectTech(homeHtml, homeRes.headers),
        tranco: trancoRank,
        age,
        domain,
        opr,
        authority,
        root: siteRoot,
        speed,
        speedDesktop,
        field,
      },
      profile,
      traffic,
      pages: pageOut,
      issues,
      severity,
      links,
      brokenLinks,
      images,
      terms,
      siteKeywords: siteKw.slice(0, 60).map((k) => ({
        keyword: siteForms.get(k.keyword) ?? k.keyword,
        score: k.score,
        pages: k.pages,
        foundIn: k.fields,
        url: k.url,
      })),
      keywordEvidence,
      keywordMode: kwMode,
      rankings: ranks?.rankings ?? [],
      competitors: ranks?.competitors ?? [],
      platforms: ranks?.platforms ?? [],
      gaps: ranks?.gaps ?? [],
      ideas: ranks?.ideas ?? [],
      keywordTable,
      topics,
      shareOfVoice: sov,
      ideaTable,
      changes,
      plan,
      checklist,
      notes,
    };

    const { data: saved, error } = await admin()
      .from("research_runs")
      .insert({
        user_id: user.id,
        url: finalUrl,
        host,
        country: gl,
        depth: num,
        result,
        health,
        ranked: rankedCount,
        keywords_checked: keywordsChecked,
        response_ms: homeMs,
        http_status: homeRes.status,
      })
      .select("id, created_at")
      .single();
    if (error)
      result.notes.push(
        "Result was not saved. Run the 002_research.sql migration to enable saved reports and history.",
      );

    // save everything this run learned in the data bank: rank history, keyword numbers, daily snapshot (all best effort)
    try {
      // bank keywords are older positions from other searches: they must not be saved as today's rank history of this user
      const ownTable = keywordTable.filter((k) => k.source !== "bank");
      const rows = ownTable.length
        ? ownTable.map((k) => ({
            keyword: String(k.keyword),
            position: (k.position as number | null) ?? null,
            url: (k.url as string | null) ?? null,
            volume: Number(k.volume) || 0,
            kd: (k.kd as number | null) ?? null,
          }))
        : (ranks?.rankings ?? [])
            .filter((r) => !r.error)
            .map((r) => ({
              keyword: r.keyword,
              position: r.position,
              url: r.url,
              volume: null,
              kd: null,
            }));
      const ranked = rows.filter((r) => r.position != null) as {
        position: number;
      }[];
      const tSeo = (
        traffic as {
          seo?: { organic?: { low?: number; mid?: number; high?: number } };
        } | null
      )?.seo?.organic;
      const ownSov = sov.find((x) => x.own);
      await Promise.allSettled([
        recordRanks(user.id, host, gl, rows),
        learnFromRun({
          good: rows.filter((r) => r.position != null && !r.keyword.endsWith("(brand)")).map((r) => r.keyword),
          source: "ranked",
        }),
        saveKeywordDetails(
          ownTable
            .filter((k) => !String(k.keyword).endsWith("(brand)"))
            .map((k) => ({
              keyword: String(k.keyword),
              volume: Number(k.volume) || 0,
              volumeLow: Number(k.volumeLow) || 0,
              volumeHigh: Number(k.volumeHigh) || 0,
              kd: (k.kd as number | null) ?? null,
              intent: String(k.intent ?? ""),
              commercial: !!k.commercial,
              features: k.features ?? null,
            })),
          gl,
        ),
        noteLookups(
          user.id,
          rows.map((r) => r.keyword).filter((k) => !k.endsWith("(brand)")),
          gl,
          host,
        ),
        saveSnapshot(user.id, host, gl, {
          health,
          keywords_checked: keywordsChecked,
          keywords_ranking: rankedCount,
          top3: ranked.filter((r) => r.position <= 3).length,
          top10: ranked.filter((r) => r.position <= 10).length,
          avg_position: ranked.length
            ? Math.round(
                (ranked.reduce((a, r) => a + r.position, 0) / ranked.length) *
                  10,
              ) / 10
            : null,
          visits_low: tSeo?.low ?? null,
          visits_mid: tSeo?.mid ?? null,
          visits_high: tSeo?.high ?? null,
          share_of_voice: ownSov?.share ?? null,
        }),
      ]);
    } catch {
      /* the data bank is optional: run 006_data_bank.sql to turn it on */
    }
    return json({
      ...result,
      id: saved?.id ?? null,
      cached: false,
      createdAt: saved?.created_at ?? result.meta.checkedAt,
    });
  }),
);