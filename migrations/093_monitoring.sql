-- Migration 093: monitoring (2026-11-27).
--
-- 1. client_errors — every crash a person sees in the app (ErrorBoundary +
--    uncaught errors, src/shared/lib/errorReporter.js). The browser can only
--    INSERT; reading is server-side (service role).
-- 2. A reliable clock: pg_cron + pg_net call ?task=reminders every 10 minutes.
--    The GitHub Actions schedule that did this was being throttled to ~4 runs
--    a day, so team alerts arrived hours late and the 2h-before-visit window
--    was usually missed. The endpoint is open and idempotent (see
--    api/daily-owner-update.js), so no secret is stored here.
--
-- Safe to re-run.

create table if not exists public.client_errors (
  id              uuid primary key default gen_random_uuid(),
  created_at      timestamptz not null default now(),
  message         text not null,
  source          text,
  stack           text,
  component_stack text,
  url             text,
  user_name       text,
  user_role       text,
  user_agent      text
);
create index if not exists client_errors_created_at_idx on public.client_errors (created_at desc);

alter table public.client_errors enable row level security;
drop policy if exists client_errors_insert on public.client_errors;
create policy client_errors_insert on public.client_errors
  for insert to anon, authenticated with check (true);

create extension if not exists pg_net;
create extension if not exists pg_cron;

-- cron.schedule with the same name replaces the existing job.
select cron.schedule(
  'omega-tick',
  '*/10 * * * *',
  $$select net.http_get(
      url := 'https://omega-unified.vercel.app/api/daily-owner-update?task=reminders',
      timeout_milliseconds := 60000
    )$$
);

-- Keep the error log small: drop rows older than 90 days, once a day.
select cron.schedule(
  'omega-client-errors-cleanup',
  '17 8 * * *',
  $$delete from public.client_errors where created_at < now() - interval '90 days'$$
);

-- ROLLBACK:
-- select cron.unschedule('omega-tick');
-- select cron.unschedule('omega-client-errors-cleanup');
-- drop table if exists public.client_errors;
