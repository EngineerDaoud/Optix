-- SEOPilot 020: strong keyword filter + self-learning keyword scores.
-- Run once in the Supabase SQL editor (or: npx supabase db push). Safe to run again.
--
-- What it does:
--   1. kw_is_bad()          one database rule for "this is not a keyword" (search operators, quotes, urls, symbols, glued words).
--   2. Triggers             every keyword table silently refuses such rows from now on, whoever writes them.
--   3. Clean-up             removes the bad rows that are already saved, INCLUDING the ones hidden inside saved checks
--                           (research_runs.result), which migration 019 did not touch. That is why an old bad keyword kept showing.
--   4. keyword_scores       every keyword gets a score 0-100 that is remembered (good / bad, why, where the verdict came from).
--   5. keyword_token_stats  the database counts how often each word appears in good and in bad keywords and uses it
--                           to judge new phrases. It is trained now from your existing data and keeps learning on every run.

-- ---------------------------------------------------------------------------------------------------------
-- 1. The rule
-- ---------------------------------------------------------------------------------------------------------
create or replace function public.kw_is_bad(k text) returns boolean
language sql immutable as $$
  select k is not null and (
       btrim(regexp_replace(k, '\s*\(brand\)\s*$', '', 'i')) = ''
    or k ~* '(^|[\s"“”''-])-?(site|intext|inurl|intitle|allintext|allinurl|allintitle|filetype|ext|related|cache|link|info|define):'
    or k ~* '(^|\s)[-−–—][a-z0-9]'
    or k ~ '["“”„‟«»]'
    or k ~ '\s(OR|AND)\s'
    or translate(k, '[]\^|*~=<>{}', '') <> k
    or k ~* 'https?:|www\.|@'
    or length(k) > 90
    or k ~* '[[:alpha:]]{25,}'
  );
$$;

-- ---------------------------------------------------------------------------------------------------------
-- 2. Score tables
-- ---------------------------------------------------------------------------------------------------------
create table if not exists public.keyword_scores (
  keyword text primary key,
  score int not null check (score between 0 and 100),
  verdict text not null check (verdict in ('good','bad','unsure')),
  reasons text[] not null default '{}',
  source text not null default 'rules',      -- rules | ai | ranked | learned | user
  locked boolean not null default false,     -- true = set by hand, learning never changes it
  seen int not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists keyword_scores_verdict on public.keyword_scores (verdict);
alter table public.keyword_scores enable row level security;

create table if not exists public.keyword_token_stats (
  token text primary key,
  good int not null default 0,
  bad int not null default 0
);
alter table public.keyword_token_stats enable row level security;

-- split a keyword into its words (3+ letters)
create or replace function public.kw_tokens(k text) returns text[]
language sql immutable as $$
  select coalesce(array_agg(distinct t), '{}')
    from unnest(string_to_array(regexp_replace(lower(coalesce(k, '')), '[^[:alnum:]]+', ' ', 'g'), ' ')) as t
   where length(t) >= 3;
$$;

-- remember a batch of verdicts and keep the word statistics in step
create or replace function public.learn_keywords(p_items jsonb) returns int
language plpgsql security definer set search_path = public as $$
declare
  r record;
  prev record;
  t text;
  had boolean;
  n int := 0;
  why text[];
begin
  for r in
    select x.keyword, x.score, x.verdict, x.source, x.reasons
      from jsonb_to_recordset(p_items) as x(keyword text, score int, verdict text, source text, reasons jsonb)
  loop
    continue when r.keyword is null or btrim(r.keyword) = '' or r.verdict not in ('good','bad','unsure');
    select * into prev from public.keyword_scores where keyword = r.keyword;
    had := found;
    if had and prev.locked then continue; end if;
    -- a keyword that broke a hard rule can never be turned good by learning
    if had and prev.verdict = 'bad' and prev.source = 'rules' and prev.score <= 10 and r.verdict = 'good' then continue; end if;

    why := coalesce(array(select jsonb_array_elements_text(coalesce(r.reasons, '[]'::jsonb))), '{}');
    insert into public.keyword_scores (keyword, score, verdict, reasons, source)
    values (r.keyword, greatest(0, least(100, r.score)), r.verdict, why, coalesce(r.source, 'rules'))
    on conflict (keyword) do update
      set score = excluded.score, verdict = excluded.verdict, reasons = excluded.reasons, source = excluded.source,
          seen = public.keyword_scores.seen + 1, updated_at = now();

    if not had or prev.verdict is distinct from r.verdict then
      if had and prev.verdict in ('good','bad') then
        foreach t in array public.kw_tokens(r.keyword) loop
          update public.keyword_token_stats
             set good = greatest(0, good - (prev.verdict = 'good')::int),
                 bad  = greatest(0, bad  - (prev.verdict = 'bad')::int)
           where token = t;
        end loop;
      end if;
      if r.verdict in ('good','bad') then
        foreach t in array public.kw_tokens(r.keyword) loop
          insert into public.keyword_token_stats (token, good, bad)
          values (t, (r.verdict = 'good')::int, (r.verdict = 'bad')::int)
          on conflict (token) do update
            set good = public.keyword_token_stats.good + (r.verdict = 'good')::int,
                bad  = public.keyword_token_stats.bad  + (r.verdict = 'bad')::int;
        end loop;
      end if;
    end if;
    n := n + 1;
  end loop;
  return n;
end $$;

-- recount all word statistics from keyword_scores (used once below, and any time you want a clean recount)
create or replace function public.rebuild_keyword_token_stats() returns void
language plpgsql security definer set search_path = public as $$
begin
  truncate public.keyword_token_stats;
  insert into public.keyword_token_stats (token, good, bad)
  select q.t,
         count(*) filter (where q.verdict = 'good'),
         count(*) filter (where q.verdict = 'bad')
    from (
      select s.keyword, s.verdict, unnest(public.kw_tokens(s.keyword)) as t
        from public.keyword_scores s
       where s.verdict in ('good','bad')
    ) q
   group by q.t;
end $$;

-- set a verdict by hand: select public.lock_keyword('some phrase', 'bad');   (or 'good'). Learning never changes it.
create or replace function public.lock_keyword(p_keyword text, p_verdict text) returns void
language plpgsql security definer set search_path = public as $$
begin
  insert into public.keyword_scores (keyword, score, verdict, reasons, source, locked)
  values (lower(btrim(p_keyword)), case when p_verdict = 'good' then 100 else 0 end, p_verdict, array['set by hand'], 'user', true)
  on conflict (keyword) do update
    set score = excluded.score, verdict = excluded.verdict, reasons = excluded.reasons, source = 'user', locked = true, updated_at = now();
end $$;

-- ---------------------------------------------------------------------------------------------------------
-- 3. Triggers: keyword tables refuse bad phrases from now on
-- ---------------------------------------------------------------------------------------------------------
create or replace function public.kw_guard() returns trigger
language plpgsql as $$
begin
  if public.kw_is_bad(new.keyword) then return null; end if;
  return new;
end $$;

do $$
declare tbl text;
begin
  foreach tbl in array array['serp_positions','keyword_universe','keyword_bank','keyword_rank_history','keyword_lookups'] loop
    if to_regclass('public.' || tbl) is not null then
      execute format('drop trigger if exists kw_guard on public.%I', tbl);
      execute format('create trigger kw_guard before insert on public.%I for each row execute function public.kw_guard()', tbl);
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------------------------------------------
-- 4. Clean-up of what is already saved (the bad keywords are remembered as "bad" first, so they are never trusted again)
-- ---------------------------------------------------------------------------------------------------------
do $$
declare tbl text;
begin
  foreach tbl in array array['serp_positions','keyword_universe','keyword_bank','keyword_rank_history','keyword_lookups'] loop
    if to_regclass('public.' || tbl) is not null then
      execute format($f$
        insert into public.keyword_scores (keyword, score, verdict, reasons, source)
        select distinct lower(btrim(keyword)), 5, 'bad', array['cleaned from the database'], 'rules'
          from public.%I where public.kw_is_bad(keyword) and btrim(keyword) <> '' and length(keyword) <= 200
        on conflict (keyword) do nothing$f$, tbl);
      execute format('delete from public.%I where public.kw_is_bad(keyword)', tbl);
    end if;
  end loop;
end $$;

-- saved checks: remove bad keywords from the lists inside every saved result
create or replace function public.kw_clean_list(arr jsonb) returns jsonb
language sql immutable as $$
  select coalesce(jsonb_agg(e), '[]'::jsonb)
    from jsonb_array_elements(arr) e
   where not public.kw_is_bad(
     case jsonb_typeof(e) when 'string' then e #>> '{}' when 'object' then e ->> 'keyword' else null end
   );
$$;

create or replace function public.kw_clean_result(r jsonb) returns jsonb
language plpgsql immutable as $$
declare
  k text;
  o jsonb := r;
begin
  foreach k in array array['keywordTable','rankings','ideaTable','ideas','gaps','siteKeywords'] loop
    if jsonb_typeof(o -> k) = 'array' then
      o := jsonb_set(o, array[k], public.kw_clean_list(o -> k));
    end if;
  end loop;
  return o;
end $$;

do $$
begin
  if to_regclass('public.research_runs') is not null then
    update public.research_runs
       set result = public.kw_clean_result(result)
     where public.kw_clean_result(result) is distinct from result;
  end if;
end $$;

-- ---------------------------------------------------------------------------------------------------------
-- 5. Train on the existing data: a keyword that really ranked on Google in your saved history is a good keyword
-- ---------------------------------------------------------------------------------------------------------
do $$
begin
  if to_regclass('public.keyword_rank_history') is not null then
    insert into public.keyword_scores (keyword, score, verdict, reasons, source)
    select distinct lower(btrim(keyword)), 90, 'good', array['ranked on Google'], 'ranked'
      from public.keyword_rank_history
     where position is not null and position <= 30 and not public.kw_is_bad(keyword) and btrim(keyword) <> ''
    on conflict (keyword) do nothing;
  end if;
end $$;

select public.rebuild_keyword_token_stats();