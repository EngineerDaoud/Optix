// SEO Health: five checks built from data the app has already saved (no Serper credits used, except the free redirect test).
//   1. rank movement  (drops and gains, plus alerts for big drops)      <- keyword_rank_history
//   2. keyword cannibalization (one keyword, several of your pages)      <- keyword_rank_history + latest crawl
//   3. content decay  (pages whose keywords keep losing positions)       <- keyword_rank_history
//   4. duplicate / missing titles and meta descriptions                  <- latest finished crawl
//   5. redirect chains and loops                                         <- live test of the crawled URLs
import { admin, handle, json, requireUser } from "../_shared/utils.ts";

type H = {
  keyword: string;
  position: number | null;
  url: string | null;
  volume: number | null;
  checked_on: string;
};

const pathOf = (u: string) => {
  try {
    const x = new URL(u);
    return (x.pathname.replace(/\/$/, "") || "/") + x.search;
  } catch {
    return u;
  }
};
const pos = (p: number | null) => (p === null ? 101 : p); // not found = worse than 100

// ---------- 1-3. from the rank history ----------
function fromHistory(rows: H[]) {
  const by = new Map<string, H[]>();
  for (const r of rows) {
    const a = by.get(r.keyword) ?? [];
    a.push(r);
    by.set(r.keyword, a);
  }
  for (const a of by.values()) a.sort((x, y) => y.checked_on.localeCompare(x.checked_on)); // newest first

  const drops: any[] = [];
  const gains: any[] = [];
  const cannibal: any[] = [];
  const pageMoves = new Map<
    string,
    { url: string; keywords: number; before: number; after: number; lost: number; volume: number }
  >();

  for (const [keyword, a] of by) {
    const now = a[0];
    const prev = a.find((r) => r.checked_on < now.checked_on);
    const vol = now.volume ?? prev?.volume ?? 0;

    // 1. movement between the last two checks
    if (prev) {
      const delta = pos(prev.position) - pos(now.position); // positive = improved
      const lost = prev.position !== null && prev.position <= 20 && now.position === null;
      const row = {
        keyword,
        from: prev.position,
        to: now.position,
        change: lost ? null : delta,
        volume: vol,
        url: now.url ?? prev.url,
        since: prev.checked_on,
      };
      if (lost || delta <= -3) drops.push({ ...row, alert: prev.position !== null && prev.position <= 10 && (lost || delta <= -5) });
      else if (delta >= 3 && now.position !== null) gains.push(row);
    }

    // 2. cannibalization: the ranking page for this keyword changed between checks (last 90 days)
    const urls = new Map<string, { url: string; best: number; lastSeen: string; checks: number }>();
    for (const r of a) {
      if (!r.url) continue;
      const k = pathOf(r.url);
      const u = urls.get(k) ?? { url: r.url, best: 101, lastSeen: r.checked_on, checks: 0 };
      u.best = Math.min(u.best, pos(r.position));
      if (r.checked_on > u.lastSeen) u.lastSeen = r.checked_on;
      u.checks++;
      urls.set(k, u);
    }
    if (urls.size >= 2) {
      const list = [...urls.values()].sort((x, y) => y.lastSeen.localeCompare(x.lastSeen));
      const bestEver = Math.min(...list.map((u) => u.best));
      cannibal.push({
        keyword,
        volume: vol,
        currentPos: now.position,
        bestPos: bestEver === 101 ? null : bestEver,
        pages: list.slice(0, 4).map((u) => ({ url: u.url, best: u.best === 101 ? null : u.best, checks: u.checks })),
      });
    }

    // 3. content decay: compare the newest check with the oldest check that is at least 21 days older
    const oldest = [...a].reverse().find((r) => (Date.parse(now.checked_on) - Date.parse(r.checked_on)) / 86400000 >= 21);
    if (oldest && now.url) {
      const k = pathOf(now.url);
      const m = pageMoves.get(k) ?? { url: now.url, keywords: 0, before: 0, after: 0, lost: 0, volume: 0 };
      m.keywords++;
      m.before += pos(oldest.position);
      m.after += pos(now.position);
      if (oldest.position !== null && now.position === null) m.lost++;
      m.volume += vol;
      pageMoves.set(k, m);
    }
  }

  const byVol = (a: any, b: any) => (b.volume ?? 0) - (a.volume ?? 0);
  drops.sort((a, b) => Number(b.alert) - Number(a.alert) || byVol(a, b));
  gains.sort(byVol);
  cannibal.sort(byVol);

  const decay = [...pageMoves.values()]
    .map((m) => ({
      url: m.url,
      keywords: m.keywords,
      avgBefore: Math.round((m.before / m.keywords) * 10) / 10,
      avgAfter: Math.round((m.after / m.keywords) * 10) / 10,
      lostKeywords: m.lost,
      volume: m.volume,
    }))
    .filter((m) => m.keywords >= 2 && m.avgAfter - m.avgBefore >= 3)
    .sort((a, b) => b.avgAfter - b.avgBefore - (a.avgAfter - a.avgBefore))
    .slice(0, 12);

  return {
    keywordsTracked: by.size,
    drops: drops.slice(0, 20),
    gains: gains.slice(0, 12),
    cannibal: cannibal.slice(0, 20),
    decay,
  };
}

// ---------- 4. duplicate / missing titles and descriptions ----------
function dupMeta(pages: any[]) {
  const live = pages.filter(
    (p) => p && p.status === 200 && !p.nonHtml && !p.noindex && p.url,
  );
  const group = (field: "title" | "description") => {
    const m = new Map<string, string[]>();
    for (const p of live) {
      const v = String(p[field] ?? "").trim().toLowerCase().replace(/\s+/g, " ");
      if (!v) continue;
      m.set(v, [...(m.get(v) ?? []), p.url]);
    }
    return [...m.entries()]
      .filter(([, u]) => u.length >= 2)
      .map(([text, urls]) => ({ text: text.slice(0, 140), count: urls.length, urls: urls.slice(0, 6) }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);
  };
  const missing = (field: "title" | "description") =>
    live.filter((p) => !String(p[field] ?? "").trim()).map((p) => p.url);
  const tooLong = live
    .filter((p) => String(p.title ?? "").length > 60)
    .map((p) => p.url);
  const longDesc = live
    .filter((p) => String(p.description ?? "").length > 160)
    .map((p) => p.url);
  // two pages with the same H1 compete for the same search
  const h1 = new Map<string, string[]>();
  for (const p of live) {
    const t = String((p.h1s ?? [])[0] ?? "").trim().toLowerCase();
    if (t) h1.set(t, [...(h1.get(t) ?? []), p.url]);
  }
  const dupH1 = [...h1.entries()]
    .filter(([, u]) => u.length >= 2)
    .map(([text, urls]) => ({ text: text.slice(0, 140), count: urls.length, urls: urls.slice(0, 6) }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 10);
  return {
    pagesChecked: live.length,
    dupTitles: group("title"),
    dupDescriptions: group("description"),
    dupH1,
    missingTitle: missing("title").slice(0, 15),
    missingDescription: missing("description").slice(0, 15),
    longTitles: tooLong.length,
    longDescriptions: longDesc.length,
  };
}

// ---------- 5. redirect chains ----------
async function followChain(start: string) {
  const hops: { url: string; status: number }[] = [];
  const seen = new Set<string>();
  let cur = start;
  for (let i = 0; i < 8; i++) {
    if (seen.has(cur)) return { start, hops, loop: true, final: cur };
    seen.add(cur);
    let r: Response;
    try {
      r = await fetch(cur, {
        redirect: "manual",
        signal: AbortSignal.timeout(6000),
        headers: { "User-Agent": "Mozilla/5.0 (compatible; OptixBot/1.0)" },
      });
    } catch {
      return { start, hops, loop: false, final: cur, error: true };
    }
    try {
      await r.body?.cancel();
    } catch {
      /* ignore */
    }
    const loc = r.headers.get("location");
    if (r.status >= 300 && r.status < 400 && loc) {
      hops.push({ url: cur, status: r.status });
      try {
        cur = new URL(loc, cur).href;
      } catch {
        return { start, hops, loop: false, final: cur, error: true };
      }
      continue;
    }
    return { start, hops, loop: false, final: cur };
  }
  return { start, hops, loop: true, final: cur }; // more than 8 hops: treat as a loop
}

async function redirectTest(host: string, urls: string[]) {
  const variants = [`http://${host}/`, `http://www.${host}/`, `https://www.${host}/`, `https://${host}/`];
  const list = [...new Set([...variants, ...urls])].slice(0, 60);
  const out: Awaited<ReturnType<typeof followChain>>[] = [];
  let i = 0;
  await Promise.all(
    Array.from({ length: 8 }, async () => {
      while (i < list.length) {
        const u = list[i++];
        out.push(await followChain(u));
      }
    }),
  );
  const redirected = out.filter((c) => c.hops.length > 0);
  return {
    tested: out.length,
    redirected: redirected.length,
    chains: redirected
      .filter((c) => c.hops.length >= 2 || c.loop)
      .sort((a, b) => Number(b.loop) - Number(a.loop) || b.hops.length - a.hops.length)
      .slice(0, 15)
      .map((c) => ({
        start: c.start,
        final: c.final,
        hops: c.hops.length,
        loop: c.loop,
        steps: c.hops.map((h) => h.status),
      })),
    temporary: redirected
      .filter((c) => c.hops.some((h) => h.status === 302 || h.status === 307))
      .slice(0, 10)
      .map((c) => ({ start: c.start, final: c.final, steps: c.hops.map((h) => h.status) })),
  };
}

Deno.serve(
  handle(async (req) => {
    const user = await requireUser(req);
    const body = await req.json().catch(() => ({}));
    const host = String(body.host ?? "")
      .toLowerCase()
      .replace(/^https?:\/\//, "")
      .replace(/^www\./, "")
      .split("/")[0];
    const country = String(body.country ?? "").toLowerCase();
    if (!host) return json({ error: "Missing host" }, 400);

    const db = admin();
    const since = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
    let q = db
      .from("keyword_rank_history")
      .select("keyword, position, url, volume, checked_on")
      .eq("user_id", user.id)
      .eq("host", host)
      .gte("checked_on", since)
      .order("checked_on", { ascending: false })
      .limit(8000);
    if (/^[a-z]{2}$/.test(country)) q = q.eq("country", country);
    const { data: hist } = await q;

    // latest finished crawl of this site
    const { data: job } = await db
      .from("crawl_jobs")
      .select("id, created_at")
      .eq("user_id", user.id)
      .eq("host", host)
      .eq("status", "done")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    let pages: any[] = [];
    let linkUrls: string[] = [];
    if (job) {
      const { data: rows } = await db
        .from("crawl_pages")
        .select("url, kind, page")
        .eq("job_id", job.id)
        .in("kind", ["page", "link"])
        .limit(600);
      pages = (rows ?? []).filter((r) => r.kind === "page" && r.page).map((r) => ({ ...r.page, url: r.page.url ?? r.url }));
      linkUrls = (rows ?? []).map((r) => r.url);
    }

    const history = fromHistory((hist ?? []) as H[]);
    const meta = dupMeta(pages);
    const redirects = await redirectTest(host, linkUrls);

    return json({
      host,
      checkedAt: new Date().toISOString(),
      hasHistory: (hist ?? []).length > 0,
      hasCrawl: !!job,
      crawlDate: job?.created_at ?? null,
      ...history,
      meta,
      redirects,
    });
  }),
);