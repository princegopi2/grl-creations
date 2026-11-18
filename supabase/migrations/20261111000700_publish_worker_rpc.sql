-- Expose only the worker operations through PostgREST's public schema.
-- Every wrapper is executable only by service_role and still delegates the
-- lease-token checks to the private queue implementation.

create or replace function public.worker_claim_publish_jobs(
  p_limit integer default 5,
  p_lease_seconds integer default 300
)
returns table (
  id uuid,
  workspace_id uuid,
  delivery_id uuid,
  run_at timestamptz,
  status text,
  attempt_count integer,
  lease_until timestamptz,
  lease_token uuid,
  last_error text,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Worker access required.' using errcode = '42501';
  end if;

  return query
  select j.id, j.workspace_id, j.delivery_id, j.run_at, j.status,
    j.attempt_count, j.lease_until, j.lease_token, j.last_error,
    j.created_at, j.updated_at
  from private.claim_publish_jobs(p_limit, p_lease_seconds) j;
end;
$$;

create or replace function public.worker_complete_publish_job(
  p_job_id uuid,
  p_lease_token uuid,
  p_provider_post_id text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Worker access required.' using errcode = '42501';
  end if;
  return private.complete_publish_job(p_job_id, p_lease_token, p_provider_post_id);
end;
$$;

create or replace function public.worker_fail_publish_job(
  p_job_id uuid,
  p_lease_token uuid,
  p_error text,
  p_retry_at timestamptz default null,
  p_review_required boolean default false
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Worker access required.' using errcode = '42501';
  end if;
  return private.fail_publish_job(p_job_id, p_lease_token, p_error, p_retry_at, p_review_required);
end;
$$;

revoke all on function public.worker_claim_publish_jobs(integer, integer) from public, anon, authenticated;
revoke all on function public.worker_complete_publish_job(uuid, uuid, text) from public, anon, authenticated;
revoke all on function public.worker_fail_publish_job(uuid, uuid, text, timestamptz, boolean) from public, anon, authenticated;
grant execute on function public.worker_claim_publish_jobs(integer, integer) to service_role;
grant execute on function public.worker_complete_publish_job(uuid, uuid, text) to service_role;
grant execute on function public.worker_fail_publish_job(uuid, uuid, text, timestamptz, boolean) to service_role;
