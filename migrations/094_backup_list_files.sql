-- Migration 094: file listing for the off-site backup (api/_lib/backup.js).
--
-- The storage schema is not reachable through the API, so the backup asks
-- this function for "the next N files uploaded after <cursor>", in upload
-- order. Read-only. Only the server (service_role) may call it.
--
-- Safe to re-run.

create or replace function public.backup_list_files(after_created timestamptz, after_id uuid, lim int)
returns table (id uuid, bucket_id text, name text, created_at timestamptz, size bigint, mimetype text)
language sql
security definer
set search_path = ''
as $$
  select o.id, o.bucket_id, o.name, o.created_at,
         coalesce((o.metadata->>'size')::bigint, 0), o.metadata->>'mimetype'
    from storage.objects o
   where (o.created_at, o.id) > (after_created, after_id)
     and o.name not like '\_selftest/%'
   order by o.created_at, o.id
   limit least(greatest(lim, 1), 500);
$$;

revoke all on function public.backup_list_files(timestamptz, uuid, int) from public, anon, authenticated;
grant execute on function public.backup_list_files(timestamptz, uuid, int) to service_role;

-- ROLLBACK:
-- drop function if exists public.backup_list_files(timestamptz, uuid, int);
