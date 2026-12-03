import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  ChevronDown,
  Clock3,
  Copy,
  ExternalLink,
  FileText,
  Info,
  RefreshCw,
  Shuffle,
  TrendingDown,
  TrendingUp,
  type LucideIcon,
} from "lucide-react";
import { fn } from "../lib/supabase";
import { Badge, Spinner } from "./ui";
import { Panel } from "./dash";

type Move = { keyword: string; from: number | null; to: number | null; change: number | null; volume: number; url: string | null; since: string; alert?: boolean };
type Cannibal = { keyword: string; volume: number; currentPos: number | null; bestPos: number | null; pages: { url: string; best: number | null; checks: number }[] };
type Decay = { url: string; keywords: number; avgBefore: number; avgAfter: number; lostKeywords: number; volume: number };
type Group = { text: string; count: number; urls: string[] };
type Health = {
  host: string;
  hasHistory: boolean;
  hasCrawl: boolean;
  crawlDate: string | null;
  keywordsTracked: number;
  drops: Move[];
  gains: Move[];
  cannibal: Cannibal[];
  decay: Decay[];
  meta: {
    pagesChecked: number;
    dupTitles: Group[];
    dupDescriptions: Group[];
    dupH1: Group[];
    missingTitle: string[];
    missingDescription: string[];
    longTitles: number;
    longDescriptions: number;
  };
  redirects: {
    tested: number;
    redirected: number;
    chains: { start: string; final: string; hops: number; loop: boolean; steps: number[] }[];
    temporary: { start: string; final: string; steps: number[] }[];
  };
};

const TABS = ["moves", "cannibal", "decay", "meta", "redirects"] as const;
type Tab = (typeof TABS)[number];
type Tone = "good" | "warn" | "bad" | "idle";

const TAB_INFO: Record<Tab, { label: string; icon: LucideIcon; hint: string }> = {
  moves: {
    label: "Rank movement",
    icon: TrendingUp,
    hint: "Compares your latest saved rankings with the check before it. Only keywords that moved 3 or more places are shown.",
  },
  cannibal: {
    label: "Cannibalization",
    icon: Copy,
    hint: "Google switched between your pages for these keywords. Pick one page for each keyword, then point the others to it with a link or merge them.",
  },
  decay: {
    label: "Content decay",
    icon: Clock3,
    hint: "Pages whose keywords slipped over the last weeks. Refresh these first: update facts, add sections, improve the title.",
  },
  meta: {
    label: "Titles & meta",
    icon: FileText,
    hint: "Every page should have its own title, description and H1. Duplicates or missing ones make it harder for Google to tell pages apart.",
  },
  redirects: {
    label: "Redirects",
    icon: Shuffle,
    hint: "A redirect should go straight to the final page in one step. Long chains and loops waste ranking power and slow visitors down.",
  },
};

const TONE = {
  good: { text: "text-emerald-700 dark:text-emerald-300", icon: "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300", dot: "bg-emerald-500" },
  warn: { text: "text-amber-700 dark:text-amber-300", icon: "bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-300", dot: "bg-amber-500" },
  bad: { text: "text-red-700 dark:text-red-300", icon: "bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300", dot: "bg-red-500" },
  idle: { text: "text-slate-500 dark:text-slate-400", icon: "bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400", dot: "bg-slate-400" },
} as const;

const short = (u: string) => {
  try {
    const x = new URL(u);
    return (x.pathname === "/" ? "/" : x.pathname.replace(/\/$/, "")) + x.search;
  } catch {
    return u;
  }
};

const Link = ({ url }: { url: string }) => (
  <a href={url} target="_blank" rel="noreferrer" title={url} className="inline-flex max-w-full items-center gap-1 break-all text-brand-600 hover:underline dark:text-brand-300">
    {short(url)} <ExternalLink className="h-3 w-3 shrink-0" />
  </a>
);

/* ---------- small building blocks ---------- */

const None = ({ text }: { text: string }) => (
  <div className="flex items-center gap-2.5 rounded-xl bg-emerald-50 px-4 py-3 text-sm text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200">
    <CheckCircle2 className="h-4 w-4 shrink-0" />
    <span>{text}</span>
  </div>
);

const Need = ({ text }: { text: string }) => (
  <div className="flex items-center gap-2.5 rounded-xl bg-slate-50 px-4 py-3 text-sm text-slate-600 dark:bg-slate-800 dark:text-slate-300">
    <Info className="h-4 w-4 shrink-0" />
    <span>{text}</span>
  </div>
);

const Hint = ({ text }: { text: string }) => (
  <p className="mb-4 flex items-start gap-2 text-sm text-slate-500 dark:text-slate-400">
    <Info className="mt-0.5 h-4 w-4 shrink-0 text-brand-500" />
    <span>{text}</span>
  </p>
);

const SectionHead = ({ icon: Icon, title, count, tone }: { icon: LucideIcon; title: string; count: number; tone: Tone }) => (
  <div className="mb-2.5 flex items-center gap-2">
    <span className={`grid h-7 w-7 place-items-center rounded-lg ${TONE[tone].icon}`}>
      <Icon className="h-4 w-4" />
    </span>
    <h3 className="text-sm font-semibold">{title}</h3>
    <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-600 dark:bg-slate-800 dark:text-slate-300">{count}</span>
  </div>
);

const Stat = ({ label, value, tone = "idle" }: { label: string; value: ReactNode; tone?: Tone }) => (
  <div className="rounded-xl border border-line bg-white/50 px-4 py-3 dark:bg-slate-900/40">
    <div className="text-xs text-slate-500 dark:text-slate-400">{label}</div>
    <div className={`mt-0.5 font-display text-2xl leading-tight ${tone === "idle" ? "" : TONE[tone].text}`}>{value}</div>
  </div>
);

/** shows the first few items, then a "show more" button */
function Expand<T>({ items, limit, render }: { items: T[]; limit: number; render: (item: T) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const rows = open ? items : items.slice(0, limit);
  const hidden = items.length - limit;
  return (
    <>
      {rows.map(render)}
      {hidden > 0 && (
        <button onClick={() => setOpen(!open)} className="mt-1 inline-flex items-center gap-1 text-xs font-semibold text-brand-600 hover:underline dark:text-brand-300">
          {open ? "Show less" : `Show ${hidden} more`}
          <ChevronDown className={`h-3.5 w-3.5 transition ${open ? "rotate-180" : ""}`} />
        </button>
      )}
    </>
  );
}

/* ---------- main component ---------- */

export default function SeoHealth({ host, country }: { host: string; country: string }) {
  const [data, setData] = useState<Health | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("moves");

  const load = useCallback(async () => {
    setBusy(true);
    setErr(null);
    try {
      setData(await fn<Health>("seohealth", { host, country }));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [host, country]);

  useEffect(() => {
    setData(null);
    load();
  }, [load]);

  const alerts = data?.drops.filter((d) => d.alert).length ?? 0;
  const counts: Record<Tab, number> = {
    moves: data ? data.drops.length + data.gains.length : 0,
    cannibal: data?.cannibal.length ?? 0,
    decay: data?.decay.length ?? 0,
    meta: data
      ? data.meta.dupTitles.length + data.meta.dupDescriptions.length + data.meta.dupH1.length + data.meta.missingTitle.length + data.meta.missingDescription.length
      : 0,
    redirects: data ? data.redirects.chains.length + data.redirects.temporary.length : 0,
  };

  /** one line of status per check: colour + words, so the problem is clear before you click */
  const status = (t: Tab): { tone: Tone; text: string } => {
    if (!data) return { tone: "idle", text: "" };
    switch (t) {
      case "moves":
        if (!data.hasHistory) return { tone: "idle", text: "No data yet" };
        if (data.drops.length) return { tone: "bad", text: `${data.drops.length} dropped` };
        if (data.gains.length) return { tone: "good", text: `${data.gains.length} improved` };
        return { tone: "good", text: "No big changes" };
      case "cannibal":
      case "decay":
        if (!data.hasHistory) return { tone: "idle", text: "No data yet" };
        return counts[t] ? { tone: "warn", text: "Needs a look" } : { tone: "good", text: "All clear" };
      case "meta":
        if (!data.hasCrawl) return { tone: "idle", text: "No crawl yet" };
        return counts[t] ? { tone: "warn", text: "Needs a look" } : { tone: "good", text: "All clear" };
      case "redirects":
        return counts[t] ? { tone: "warn", text: "Needs a look" } : { tone: "good", text: "All clear" };
    }
  };

  return (
    <Panel
      title="SEO Health"
      sub="Built from your saved rankings and the last crawl. Uses no search credits."
      right={
        <button className="btn-ghost !py-1 text-xs" onClick={load} disabled={busy}>
          {busy ? <Spinner /> : <RefreshCw className="h-3.5 w-3.5" />} Refresh
        </button>
      }
    >
      {err && <p className="mb-3 text-sm text-red-600">{err}</p>}
      {!data && busy && (
        <div className="grid place-items-center py-10">
          <Spinner className="h-5 w-5" />
        </div>
      )}
      {data && (
        <>
          {alerts > 0 && (
            <div className="mb-4 flex items-start gap-2.5 rounded-xl bg-red-50 px-4 py-3 text-sm text-red-800 dark:bg-red-950 dark:text-red-200">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                <b>{alerts}</b> important keyword{alerts > 1 ? "s" : ""} dropped out of the top 10 (or fell 5+ places) since the last check.
              </span>
            </div>
          )}

          {/* five check cards: they work as the tabs */}
          <div className="mb-5 grid grid-cols-2 gap-2.5 md:grid-cols-3 xl:grid-cols-5">
            {TABS.map((t) => {
              const { icon: Icon, label } = TAB_INFO[t];
              const s = status(t);
              const active = tab === t;
              return (
                <button
                  key={t}
                  onClick={() => setTab(t)}
                  aria-pressed={active}
                  className={`group rounded-2xl border p-3.5 text-left transition ${
                    active
                      ? "border-brand-600 bg-brand-600 text-white shadow-lg shadow-brand-600/25"
                      : "border-line bg-white/50 hover:-translate-y-0.5 hover:border-brand-300 hover:bg-white/80 dark:bg-slate-900/40"
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className={`grid h-8 w-8 place-items-center rounded-lg ${active ? "bg-white/20 text-white" : TONE[s.tone].icon}`}>
                      <Icon className="h-4 w-4" />
                    </span>
                    <span className={`font-display text-2xl leading-none ${active ? "text-white" : ""}`}>{s.tone === "idle" ? "–" : counts[t]}</span>
                  </div>
                  <div className={`mt-2.5 text-[13px] font-semibold ${active ? "text-white" : ""}`}>{label}</div>
                  <div className={`mt-0.5 flex items-center gap-1.5 text-xs ${active ? "text-white/85" : TONE[s.tone].text}`}>
                    <span className={`h-1.5 w-1.5 rounded-full ${active ? "bg-white" : TONE[s.tone].dot}`} />
                    {s.text}
                  </div>
                </button>
              );
            })}
          </div>

          <Hint text={TAB_INFO[tab].hint} />

          {/* ---------------- Rank movement ---------------- */}
          {tab === "moves" &&
            (!data.hasHistory ? (
              <Need text="No saved rankings yet. Run the analysis on the dashboard at least twice (on different days) to see which keywords moved." />
            ) : (
              <div className="space-y-6">
                <div>
                  <SectionHead icon={TrendingDown} title="Dropped" count={data.drops.length} tone="bad" />
                  {data.drops.length === 0 ? <None text="No keyword lost 3 or more places since the last check." /> : <MoveTable rows={data.drops} />}
                </div>
                <div>
                  <SectionHead icon={TrendingUp} title="Improved" count={data.gains.length} tone="good" />
                  {data.gains.length === 0 ? <Need text="No big gains yet." /> : <MoveTable rows={data.gains} />}
                </div>
              </div>
            ))}

          {/* ---------------- Cannibalization ---------------- */}
          {tab === "cannibal" &&
            (!data.hasHistory ? (
              <Need text="Needs saved rankings. Run the analysis on the dashboard first." />
            ) : data.cannibal.length === 0 ? (
              <None text="No keyword switched between two of your pages. Good: each keyword has one clear page." />
            ) : (
              <div className="grid gap-3 lg:grid-cols-2">
                {data.cannibal.map((c) => (
                  <div key={c.keyword} className="rounded-2xl border border-line bg-white/50 p-4 dark:bg-slate-900/40">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[15px] font-semibold">{c.keyword}</span>
                      <Badge tone="amber">{c.pages.length} pages compete</Badge>
                      {c.volume > 0 && <Badge>{c.volume.toLocaleString()}/mo</Badge>}
                    </div>
                    <div className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                      Now <b className="text-slate-700 dark:text-slate-200">{c.currentPos ? `#${c.currentPos}` : "not ranking"}</b> · best ever{" "}
                      <b className="text-slate-700 dark:text-slate-200">{c.bestPos ? `#${c.bestPos}` : "–"}</b>
                    </div>
                    <ul className="mt-3 space-y-1.5">
                      {c.pages.map((p) => (
                        <li key={p.url} className="flex items-center justify-between gap-3 rounded-lg bg-slate-50 px-3 py-2 text-sm dark:bg-slate-800">
                          <Link url={p.url} />
                          <span className="shrink-0 text-xs text-slate-500 dark:text-slate-400">best #{p.best ?? "–"}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            ))}

          {/* ---------------- Content decay ---------------- */}
          {tab === "decay" &&
            (!data.hasHistory ? (
              <Need text="Needs saved rankings from at least 3 weeks apart. Run the analysis again in a few weeks." />
            ) : data.decay.length === 0 ? (
              <None text="No page is clearly losing positions. If your rankings are less than 3 weeks old this check cannot show anything yet." />
            ) : (
              <div className="overflow-x-auto">
                <div className="min-w-[560px] space-y-1.5">
                  <div className="grid grid-cols-[minmax(0,1fr)_80px_150px_70px] gap-3 px-3 text-xs font-medium text-slate-500 dark:text-slate-400">
                    <span>Page</span>
                    <span>Keywords</span>
                    <span>Avg position</span>
                    <span>Lost</span>
                  </div>
                  {data.decay.map((d) => (
                    <div key={d.url} className="grid grid-cols-[minmax(0,1fr)_80px_150px_70px] items-center gap-3 rounded-xl border border-line bg-white/50 px-3 py-2.5 text-sm dark:bg-slate-900/40">
                      <Link url={d.url} />
                      <span>{d.keywords}</span>
                      <span className="flex items-center gap-1.5">
                        <PosPill v={d.avgBefore} />
                        <ArrowRight className="h-3.5 w-3.5 text-slate-400" />
                        <span className="rounded-lg bg-red-100 px-2 py-0.5 text-xs font-bold text-red-700 dark:bg-red-950 dark:text-red-300">{d.avgAfter}</span>
                      </span>
                      <span>{d.lostKeywords > 0 ? <Badge tone="red">{d.lostKeywords}</Badge> : <span className="text-slate-400">–</span>}</span>
                    </div>
                  ))}
                </div>
              </div>
            ))}

          {/* ---------------- Titles & meta ---------------- */}
          {tab === "meta" &&
            (!data.hasCrawl ? (
              <Need text="Needs a finished site crawl. Run the analysis on the dashboard first." />
            ) : (
              <div className="space-y-6 text-sm">
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <Stat label="Pages checked" value={data.meta.pagesChecked.toLocaleString()} />
                  <Stat label="Titles over 60 characters" value={data.meta.longTitles} tone={data.meta.longTitles ? "warn" : "good"} />
                  <Stat label="Descriptions over 160" value={data.meta.longDescriptions} tone={data.meta.longDescriptions ? "warn" : "good"} />
                </div>
                <GroupList title="Same title on several pages" groups={data.meta.dupTitles} />
                <GroupList title="Same meta description on several pages" groups={data.meta.dupDescriptions} />
                <GroupList title="Same H1 on several pages" groups={data.meta.dupH1} />
                <UrlList title="Pages with no title" urls={data.meta.missingTitle} />
                <UrlList title="Pages with no meta description" urls={data.meta.missingDescription} />
                {counts.meta === 0 && <None text="No duplicate or missing titles and descriptions found." />}
              </div>
            ))}

          {/* ---------------- Redirects ---------------- */}
          {tab === "redirects" && (
            <div className="space-y-6 text-sm">
              <div className="grid grid-cols-2 gap-2.5">
                <Stat label="URLs tested (http/https, www, crawled links)" value={data.redirects.tested.toLocaleString()} />
                <Stat label="Redirect somewhere" value={data.redirects.redirected.toLocaleString()} />
              </div>

              {data.redirects.chains.length === 0 ? (
                <None text="No redirect chains or loops. Every redirect goes straight to its final page." />
              ) : (
                <div>
                  <SectionHead icon={Shuffle} title="Chains and loops" count={data.redirects.chains.length} tone="warn" />
                  <ul className="space-y-2">
                    {data.redirects.chains.map((c) => (
                      <li key={c.start} className="rounded-2xl border border-line bg-white/50 p-3.5 dark:bg-slate-900/40">
                        <div className="mb-2 flex flex-wrap items-center gap-2">
                          {c.loop ? <Badge tone="red">loop</Badge> : <Badge tone="amber">{c.hops} hops</Badge>}
                          <span className="text-xs text-slate-500 dark:text-slate-400">{c.steps.join(" → ")}</span>
                        </div>
                        <div className="break-all text-xs">{c.start}</div>
                        <div className="mt-0.5 flex items-start gap-1 break-all text-xs text-slate-500 dark:text-slate-400">
                          <ArrowRight className="mt-0.5 h-3 w-3 shrink-0" /> {c.final}
                        </div>
                      </li>
                    ))}
                  </ul>
                  <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">Fix: point the first URL straight to the final one with a single 301.</p>
                </div>
              )}

              {data.redirects.temporary.length > 0 && (
                <div>
                  <SectionHead icon={Clock3} title="Temporary redirects (302/307)" count={data.redirects.temporary.length} tone="warn" />
                  <ul className="space-y-1.5">
                    <Expand
                      items={data.redirects.temporary}
                      limit={5}
                      render={(c) => (
                        <li key={c.start} className="rounded-lg bg-slate-50 px-3 py-2 text-xs dark:bg-slate-800">
                          <span className="break-all">{c.start}</span> <ArrowRight className="mx-1 inline h-3 w-3 text-slate-400" /> <span className="break-all">{c.final}</span>
                        </li>
                      )}
                    />
                  </ul>
                  <p className="mt-2 text-xs text-slate-500 dark:text-slate-400">If the move is permanent, change these to 301 so Google passes the ranking.</p>
                </div>
              )}
            </div>
          )}
        </>
      )}
    </Panel>
  );
}

/* ---------- pieces used by the tabs ---------- */

/** rank number in a small coloured pill (top 3 green, top 10 purple, rest grey) */
function PosPill({ v }: { v: number | null }) {
  if (v === null) return <span className="rounded-lg bg-slate-100 px-2 py-0.5 text-xs text-slate-500 dark:bg-slate-800 dark:text-slate-400">not ranked</span>;
  const cls =
    v <= 3
      ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300"
      : v <= 10
        ? "bg-brand-100 text-brand-800 dark:bg-brand-900 dark:text-brand-200"
        : "bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300";
  return <span className={`inline-block min-w-[2rem] rounded-lg px-2 py-0.5 text-center text-xs font-bold ${cls}`}>{v}</span>;
}

function MoveTable({ rows }: { rows: Move[] }) {
  const cols = "grid-cols-[minmax(0,1fr)_96px_56px_84px_80px]";
  return (
    <div className="overflow-x-auto">
      <div className="min-w-[620px] space-y-1.5">
        <div className={`grid ${cols} items-center gap-3 px-3 text-xs font-medium text-slate-500 dark:text-slate-400`}>
          <span>Keyword</span>
          <span>Was</span>
          <span>Now</span>
          <span>Change</span>
          <span className="text-right">Volume</span>
        </div>
        {rows.map((r) => {
          const up = r.change !== null && r.change > 0;
          return (
            <div key={r.keyword} className={`grid ${cols} items-center gap-3 rounded-xl border border-line bg-white/50 px-3 py-2.5 text-sm transition hover:bg-white/80 dark:bg-slate-900/40`}>
              <span className="flex min-w-0 items-center gap-2">
                {r.alert && <Badge tone="red">alert</Badge>}
                <span className="truncate font-medium" title={r.keyword}>{r.keyword}</span>
              </span>
              <span>
                <PosPill v={r.from} />
              </span>
              <span>{r.to === null ? <span className="text-xs text-red-600">lost</span> : <PosPill v={r.to} />}</span>
              <span>
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-bold ${
                    up ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300" : "bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300"
                  }`}
                >
                  {up ? <TrendingUp className="h-3 w-3" /> : <TrendingDown className="h-3 w-3" />}
                  {r.change === null ? "lost" : r.change > 0 ? `+${r.change}` : r.change}
                </span>
              </span>
              <span className="text-right tabular-nums text-slate-600 dark:text-slate-300">{r.volume ? r.volume.toLocaleString() : "–"}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function GroupList({ title, groups }: { title: string; groups: Group[] }) {
  if (!groups.length) return null;
  return (
    <div>
      <SectionHead icon={Copy} title={title} count={groups.length} tone="warn" />
      <ul className="space-y-2">
        <Expand
          items={groups}
          limit={3}
          render={(g) => (
            <li key={g.text} className="rounded-2xl border border-line bg-white/50 p-3.5 dark:bg-slate-900/40">
              <div className="mb-2 flex items-start gap-2">
                <Badge tone="amber">{g.count} pages</Badge>
                <span className="break-words font-medium">{g.text}</span>
              </div>
              <ul className="space-y-1 text-xs">
                <Expand items={g.urls} limit={3} render={(u) => <li key={u}><Link url={u} /></li>} />
              </ul>
            </li>
          )}
        />
      </ul>
    </div>
  );
}

function UrlList({ title, urls }: { title: string; urls: string[] }) {
  if (!urls.length) return null;
  return (
    <div>
      <SectionHead icon={FileText} title={title} count={urls.length} tone="warn" />
      <ul className="space-y-1.5 text-xs">
        <Expand
          items={urls}
          limit={5}
          render={(u) => (
            <li key={u} className="rounded-lg bg-slate-50 px-3 py-2 dark:bg-slate-800">
              <Link url={u} />
            </li>
          )}
        />
      </ul>
    </div>
  );
}