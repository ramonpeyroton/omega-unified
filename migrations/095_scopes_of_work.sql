-- Migration 095: Scope of Work (Ramon, 2026-12-16).
--
-- After the estimate, the job card gets a "Scope of Work" tab: one sheet per
-- subcontractor, in the order the work happens, with drawings made of movable
-- modules. The AI writes the first version from the estimates, questionnaire,
-- notes and photos; Attila (sales) or Inácio (owner) review, correct and
-- approve it.
--
--   scopes_of_work          one row per job: the current scope (data jsonb)
--   scope_of_work_history   one row per change: who, when, what, a copy of the
--                           scope at that moment and what the AI call cost.
--                           This is the "who edited / who approved" trail.
--
-- RLS permissive, like the rest of the app (PIN login). Idempotent.

create table if not exists public.scopes_of_work (
  id          uuid primary key default gen_random_uuid(),
  job_id      uuid not null references public.jobs(id) on delete cascade,
  status      text not null default 'draft' check (status in ('draft', 'approved')),
  version     integer not null default 1,
  data        jsonb not null default '{}'::jsonb,
  created_by  text,
  created_at  timestamptz not null default now(),
  updated_by  text,
  updated_at  timestamptz not null default now(),
  approved_by text,
  approved_at timestamptz
);

create unique index if not exists scopes_of_work_job_idx on public.scopes_of_work (job_id);

create table if not exists public.scope_of_work_history (
  id         uuid primary key default gen_random_uuid(),
  scope_id   uuid not null references public.scopes_of_work(id) on delete cascade,
  job_id     uuid not null,
  version    integer not null,
  action     text not null,   -- generated | answered | corrected | edited | redrawn | translated | approved | reopened
  summary    text,
  user_name  text,
  user_role  text,
  usage      jsonb,           -- AI requests of this action (tokens per request)
  snapshot   jsonb,           -- the scope as it was right after this change
  created_at timestamptz not null default now()
);

create index if not exists scope_of_work_history_scope_idx
  on public.scope_of_work_history (scope_id, created_at desc);

alter table public.scopes_of_work enable row level security;
alter table public.scope_of_work_history enable row level security;

do $$
begin
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'scopes_of_work' and policyname = 'allow all') then
    create policy "allow all" on public.scopes_of_work for all using (true) with check (true);
  end if;
  if not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'scope_of_work_history' and policyname = 'allow all') then
    create policy "allow all" on public.scope_of_work_history for all using (true) with check (true);
  end if;
end $$;

-- ROLLBACK:
-- drop table if exists public.scope_of_work_history;
-- drop table if exists public.scopes_of_work;
