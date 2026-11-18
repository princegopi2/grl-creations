-- Server-only context, credential, lease, and status RPCs for the Node worker.
-- Track the last provider status check so the worker can poll without repeating
-- the same YouTube status request on every Cron tick.
alter table public.post_deliveries
  add column if not exists status_checked_at timestamptz;

create or replace function public.worker_get_publish_context(p_job_id uuid, p_lease_token uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  result jsonb;
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Worker access required.' using errcode = '42501';
  end if;

  select jsonb_build_object(
    'job', jsonb_build_object('id', j.id, 'workspace_id', j.workspace_id, 'delivery_id', j.delivery_id,
      'lease_token', j.lease_token, 'attempt_count', j.attempt_count),
    'delivery', jsonb_build_object('id', d.id, 'status', d.status),
    'post', jsonb_build_object('id', p.id, 'title', p.title, 'caption', p.caption,
      'scheduled_at', p.scheduled_at, 'platform', p.platform),
    'account', jsonb_build_object('id', a.id, 'platform', a.platform, 'status', a.status,
      'provider_account_id', a.provider_account_id),
    'video', jsonb_build_object('id', v.id, 'object_key', v.object_key, 'mime_type', v.mime_type,
      'size_bytes', v.size_bytes, 'status', v.status),
    'encrypted_credentials', convert_from(s.encrypted_credentials, 'UTF8'),
    'key_version', s.key_version
  ) into result
  from private.publish_jobs j
  join public.post_deliveries d on d.workspace_id = j.workspace_id and d.id = j.delivery_id
  join public.posts p on p.workspace_id = d.workspace_id and p.id = d.post_id
  join public.social_accounts a on a.workspace_id = d.workspace_id and a.id = d.account_id
  join private.social_account_secrets s on s.workspace_id = a.workspace_id and s.account_id = a.id
  join public.videos v on v.workspace_id = p.workspace_id and v.id = p.video_id
  where j.id = p_job_id and j.status = 'Leased' and j.lease_token = p_lease_token
    and j.lease_until > now() and d.status = 'Queued' and a.status = 'Connected' and v.status = 'ready';

  if result is null then
    raise exception 'The publishing job is no longer leased or its connected account or video is unavailable.' using errcode = '55000';
  end if;
  return result;
end;
$$;

create or replace function public.worker_save_youtube_credentials(
  p_workspace_id uuid,
  p_account_id uuid,
  p_provider_account_id text,
  p_encrypted_credentials text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Worker access required.' using errcode = '42501';
  end if;
  if nullif(p_provider_account_id, '') is null or nullif(p_encrypted_credentials, '') is null then
    raise exception 'Provider account and encrypted credentials are required.' using errcode = '22023';
  end if;

  update public.social_accounts
  set status = 'Connected', provider_account_id = p_provider_account_id
  where workspace_id = p_workspace_id and id = p_account_id and platform = 'YouTube';
  if not found then raise exception 'YouTube account profile not found.' using errcode = 'P0002'; end if;

  insert into private.social_account_secrets (workspace_id, account_id, encrypted_credentials, key_version, updated_at)
  values (p_workspace_id, p_account_id, convert_to(p_encrypted_credentials, 'UTF8'), 'v1', now())
  on conflict (workspace_id, account_id) do update
    set encrypted_credentials = excluded.encrypted_credentials, key_version = excluded.key_version, updated_at = now();
end;
$$;

create or replace function public.worker_mark_youtube_reconnect(p_workspace_id uuid, p_account_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Worker access required.' using errcode = '42501';
  end if;
  update public.social_accounts set status = 'Reconnect required'
  where workspace_id = p_workspace_id and id = p_account_id and platform = 'YouTube';
end;
$$;

create or replace function private.renew_publish_job_lease(p_job_id uuid, p_lease_token uuid, p_lease_seconds integer default 300)
returns boolean
language sql
security definer
set search_path = ''
as $$
  update private.publish_jobs
  set lease_until = now() + make_interval(secs => greatest(30, least(coalesce(p_lease_seconds, 300), 3600))), updated_at = now()
  where id = p_job_id and status = 'Leased' and lease_token = p_lease_token and lease_until > now()
  returning true;
$$;
revoke all on function private.renew_publish_job_lease(uuid, uuid, integer) from public, anon, authenticated;
grant execute on function private.renew_publish_job_lease(uuid, uuid, integer) to service_role;

create or replace function public.worker_renew_publish_job_lease(p_job_id uuid, p_lease_token uuid, p_lease_seconds integer default 300)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Worker access required.' using errcode = '42501';
  end if;
  return coalesce(private.renew_publish_job_lease(p_job_id, p_lease_token, p_lease_seconds), false);
end;
$$;

create or replace function public.worker_list_queued_youtube_status(p_limit integer default 20)
returns table (
  workspace_id uuid,
  delivery_id uuid,
  account_id uuid,
  provider_account_id text,
  provider_post_id text,
  encrypted_credentials text,
  key_version text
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
  select d.workspace_id, d.id, a.id, a.provider_account_id, d.provider_post_id,
    convert_from(s.encrypted_credentials, 'UTF8'), s.key_version
  from public.post_deliveries d
  join public.social_accounts a on a.workspace_id = d.workspace_id and a.id = d.account_id
  join private.social_account_secrets s on s.workspace_id = a.workspace_id and s.account_id = a.id
  where d.status = 'Queued' and d.provider_post_id is not null
    and a.platform = 'YouTube' and a.status = 'Connected'
    and (d.status_checked_at is null or d.status_checked_at < now() - interval '1 minute')
  order by coalesce(d.published_at, d.created_at), d.created_at
  limit greatest(1, least(coalesce(p_limit, 20), 100));
end;
$$;

create or replace function public.worker_update_youtube_status(
  p_workspace_id uuid,
  p_delivery_id uuid,
  p_provider_post_id text,
  p_status text,
  p_error text default null
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  updated_count integer;
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Worker access required.' using errcode = '42501';
  end if;
  if p_status not in ('Queued', 'Published', 'Failed') then
    raise exception 'Unsupported provider status.' using errcode = '22023';
  end if;
  update public.post_deliveries
  set status = p_status,
      published_at = case when p_status = 'Published' then now() else null end,
      last_error = case when p_status = 'Failed' then left(coalesce(p_error, 'YouTube processing failed.'), 500) else null end,
      review_required = (p_status = 'Failed'), status_checked_at = now(), updated_at = now()
  where workspace_id = p_workspace_id and id = p_delivery_id
    and provider_post_id = p_provider_post_id and status = 'Queued';
  get diagnostics updated_count = row_count;
  return updated_count = 1;
end;
$$;

revoke all on function public.worker_get_publish_context(uuid, uuid) from public, anon, authenticated;
revoke all on function public.worker_save_youtube_credentials(uuid, uuid, text, text) from public, anon, authenticated;
revoke all on function public.worker_mark_youtube_reconnect(uuid, uuid) from public, anon, authenticated;
revoke all on function public.worker_renew_publish_job_lease(uuid, uuid, integer) from public, anon, authenticated;
revoke all on function public.worker_list_queued_youtube_status(integer) from public, anon, authenticated;
revoke all on function public.worker_update_youtube_status(uuid, uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.worker_get_publish_context(uuid, uuid) to service_role;
grant execute on function public.worker_save_youtube_credentials(uuid, uuid, text, text) to service_role;
grant execute on function public.worker_mark_youtube_reconnect(uuid, uuid) to service_role;
grant execute on function public.worker_renew_publish_job_lease(uuid, uuid, integer) to service_role;
grant execute on function public.worker_list_queued_youtube_status(integer) to service_role;
grant execute on function public.worker_update_youtube_status(uuid, uuid, text, text, text) to service_role;
