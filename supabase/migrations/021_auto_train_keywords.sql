-- SEOPilot 021: automatic training of the keyword model (needs 020_keyword_scores.sql first).
-- Run once in the Supabase SQL editor. Safe to run again.
--
-- train_keyword_model() trains on ALL project data in one go:
--   1. removes bad keywords from every keyword table (and remembers them as "bad")
--   2. removes bad keywords from the lists inside saved checks of the last 30 days
--   3. learns "good" from real evidence: keywords that ranked on Google (top 30), Search Console queries with
--      impressions, keywords with real Search Console demand. This can correct an earlier wrong "bad" from the AI editor.
--      It never changes a keyword you locked, and never turns a hard-rule failure (operators, quotes, urls) into good.
--   4. recounts the word statistics and writes one line in keyword_training_log, so you can see it learning.
-- It runs by itself every night (03:30 UTC) through pg_cron, and also from the hourly `scheduled` function at 04:00 UTC.

create table if not exists public.keyword_training_log (
  id bigint generated always as identity primary key,
  run_at timestamptz not null default now(),
  cleaned_rows int not null default 0,
  cleaned_checks int not null default 0,
  good_learned int not null default 0,
  good_total int not null default 0,
  bad_total int not null default 0,
  words int not null default 0
);
alter table public.keyword_training_log enable row level security;

create or replace function public.train_keyword_model() returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  tbl text;
  c int;
  n_rows int := 0;
  n_checks int := 0;
  n_good int := 0;
  g_total int;
  b_total int;
  n_words int;
  upsert_tail constant text :=
    ' on conflict (keyword) do update set score = excluded.score, verdict = ''good'', reasons = excluded.reasons, source = excluded.source,'
    || ' seen = public.keyword_scores.seen + 1, updated_at = now()'
    || ' where public.keyword_scores.locked = false and public.keyword_scores.verdict <> ''good'''
    || ' and not (public.keyword_scores.source = ''rules'' and public.keyword_scores.verdict = ''bad'' and public.keyword_scores.score <= 10)';
begin
  -- 1. bad keywords out of every keyword table
  foreach tbl in array array['serp_positions','keyword_universe','keyword_bank','keyword_rank_history','keyword_lookups'] loop
    if to_regclass('public.' || tbl) is not null then
      execute format($f$
        insert into public.keyword_scores (keyword, score, verdict, reasons, source)
        select distinct lower(btrim(keyword)), 5, 'bad', array['cleaned from the database'], 'rules'
          from public.%I where public.kw_is_bad(keyword) and btrim(keyword) <> '' and length(keyword) <= 200
        on conflict (keyword) do nothing$f$, tbl);
      execute format('delete from public.%I where public.kw_is_bad(keyword)', tbl);
      get diagnostics c = row_count;
      n_rows := n_rows + c;
    end if;
  end loop;

  -- 2. saved checks of the last 30 days
  if to_regclass('public.research_runs') is not null then
    update public.research_runs
       set result = public.kw_clean_result(result)
     where created_at > now() - interval '30 days'
       and public.kw_clean_result(result) is distinct from result;
    get diagnostics n_checks = row_count;
  end if;

  -- 3. good keywords from real evidence
  if to_regclass('public.keyword_rank_history') is not null then
    execute $q$
      insert into public.keyword_scores (keyword, score, verdict, reasons, source)
      select distinct lower(btrim(k)), 90, 'good', array['ranked on Google'], 'ranked'
        from (select keyword as k from public.keyword_rank_history where position is not null and position <= 30) q
       where not public.kw_is_bad(k) and btrim(k) <> '' and length(k) <= 90 $q$ || upsert_tail;
    get diagnostics c = row_count; n_good := n_good + c;
  end if;
  if to_regclass('public.gsc_queries') is not null then
    execute $q$
      insert into public.keyword_scores (keyword, score, verdict, reasons, source)
      select distinct lower(btrim(k)), 92, 'good', array['real Search Console query'], 'gsc'
        from (select query as k from public.gsc_queries where impressions >= 5) q
       where not public.kw_is_bad(k) and btrim(k) <> '' and length(k) <= 90 $q$ || upsert_tail;
    get diagnostics c = row_count; n_good := n_good + c;
  end if;
  if to_regclass('public.keyword_bank') is not null then
    execute $q$
      insert into public.keyword_scores (keyword, score, verdict, reasons, source)
      select distinct lower(btrim(k)), 88, 'good', array['real search demand'], 'gsc'
        from (select keyword as k from public.keyword_bank where volume_gsc > 0) q
       where not public.kw_is_bad(k) and btrim(k) <> '' and length(k) <= 90 $q$ || upsert_tail;
    get diagnostics c = row_count; n_good := n_good + c;
  end if;

  -- 4. recount the words and write the log line
  perform public.rebuild_keyword_token_stats();
  select count(*) filter (where verdict = 'good'), count(*) filter (where verdict = 'bad') into g_total, b_total from public.keyword_scores;
  select count(*) into n_words from public.keyword_token_stats;
  insert into public.keyword_training_log (cleaned_rows, cleaned_checks, good_learned, good_total, bad_total, words)
  values (n_rows, n_checks, n_good, g_total, b_total, n_words);

  return jsonb_build_object('cleaned_rows', n_rows, 'cleaned_checks', n_checks, 'good_learned', n_good,
                            'good_total', g_total, 'bad_total', b_total, 'words', n_words);
end $$;

-- nightly schedule (pg_cron). If the extension cannot be enabled from here, enable it in
-- Dashboard > Database > Extensions (pg_cron) and run this file again.
do $$
begin
  begin
    create extension if not exists pg_cron;
  exception when others then
    raise notice 'pg_cron could not be enabled here: %', sqlerrm;
  end;
  if to_regnamespace('cron') is not null then
    begin
      perform cron.unschedule('seopilot-train-keywords');
    exception when others then null;
    end;
    perform cron.schedule('seopilot-train-keywords', '30 3 * * *', 'select public.train_keyword_model()');
    raise notice 'Nightly keyword training is scheduled (03:30 UTC).';
  else
    raise notice 'pg_cron is not available: training still runs from the hourly scheduled function, or run: select public.train_keyword_model();';
  end if;
end $$;

-- first training now
select public.train_keyword_model();