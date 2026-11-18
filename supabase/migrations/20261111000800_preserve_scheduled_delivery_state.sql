-- Start provider-native scheduled uploads immediately so providers such as
-- YouTube receive the video before its future publishAt time. Keep the local
-- delivery in Queued until the provider actually publishes it.

create or replace function public.queue_post_delivery(target_workspace_id uuid, target_delivery_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  delivery_row record;
  job_id uuid := gen_random_uuid();
  worker_run_at timestamptz;
begin
  if not public.is_workspace_member(target_workspace_id) then
    raise exception 'Workspace access denied.' using errcode = '42501';
  end if;

  select d.status as delivery_status, d.review_required, d.provider_post_id,
    p.status as post_status, p.platform as post_platform, p.auto_publish, p.scheduled_at, p.video_id,
    v.status as video_status, a.status as account_status, a.platform as account_platform
  into delivery_row
  from public.post_deliveries d
  join public.posts p on p.workspace_id = d.workspace_id and p.id = d.post_id
  join public.social_accounts a on a.workspace_id = d.workspace_id and a.id = d.account_id
  left join public.videos v on v.workspace_id = p.workspace_id and v.id = p.video_id
  where d.workspace_id = target_workspace_id and d.id = target_delivery_id;

  if not found then
    raise exception 'Delivery not found.' using errcode = 'P0002';
  end if;
  if not delivery_row.auto_publish or delivery_row.post_status <> 'Scheduled' or delivery_row.scheduled_at <= now() then
    raise exception 'Enable automatic publishing and choose a future publish time first.' using errcode = '22023';
  end if;
  if delivery_row.video_id is null or delivery_row.video_status <> 'ready' then
    raise exception 'The selected video is not ready.' using errcode = '22023';
  end if;
  if delivery_row.account_status <> 'Connected' then
    raise exception 'Connect this social account before scheduling.' using errcode = '22023';
  end if;
  if delivery_row.review_required or delivery_row.provider_post_id is not null then
    raise exception 'This delivery needs review or already has a remote post.' using errcode = '55000';
  end if;
  if delivery_row.delivery_status not in ('Planned', 'Failed') then
    raise exception 'This delivery is already queued or being published.' using errcode = '55000';
  end if;

  update public.post_deliveries
  set status = 'Queued', last_error = null
  where workspace_id = target_workspace_id and id = target_delivery_id;

  -- Native scheduled providers must receive the upload before the user's
  -- publish time. Other providers are invoked at the scheduled time.
  worker_run_at := case when delivery_row.account_platform = 'YouTube' then now() else delivery_row.scheduled_at end;
  insert into private.publish_jobs (id, workspace_id, delivery_id, run_at, status)
  values (job_id, target_workspace_id, target_delivery_id, worker_run_at, 'Pending')
  on conflict (workspace_id, delivery_id) do update
    set run_at = excluded.run_at, status = 'Pending', attempt_count = 0,
      lease_until = null, lease_token = null, last_error = null, updated_at = now()
    where private.publish_jobs.status = 'Failed'
      and not delivery_row.review_required
      and delivery_row.provider_post_id is null
  returning id into job_id;

  if not found then
    raise exception 'A publishing job already exists for this delivery.' using errcode = '55000';
  end if;
  return job_id;
end;
$$;
revoke all on function public.queue_post_delivery(uuid, uuid) from public, anon;
grant execute on function public.queue_post_delivery(uuid, uuid) to authenticated;

-- A scheduled provider upload is not yet a public post. Record it as Queued;
-- immediate providers that actually publish during the call become Published.
drop function if exists public.worker_complete_publish_job(uuid, uuid, text);
drop function if exists private.complete_publish_job(uuid, uuid, text);

create or replace function private.complete_publish_job(
  p_job_id uuid,
  p_lease_token uuid,
  p_provider_post_id text,
  p_provider_scheduled boolean
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  job_row private.publish_jobs%rowtype;
  updated_count integer;
begin
  select * into job_row
  from private.publish_jobs
  where id = p_job_id and status = 'Leased' and lease_token = p_lease_token and lease_until > now()
  for update;
  if not found or nullif(p_provider_post_id, '') is null then return false; end if;

  update public.post_deliveries
  set status = case when p_provider_scheduled then 'Queued' else 'Published' end,
      provider_post_id = p_provider_post_id,
      published_at = case when p_provider_scheduled then null else now() end,
      last_error = null, review_required = false, updated_at = now()
  where workspace_id = job_row.workspace_id and id = job_row.delivery_id and status = 'Queued';
  get diagnostics updated_count = row_count;
  if updated_count <> 1 then return false; end if;

  update private.publish_jobs
  set status = 'Complete', lease_until = null, lease_token = null, last_error = null, updated_at = now()
  where id = p_job_id and lease_token = p_lease_token;
  return found;
end;
$$;
revoke all on function private.complete_publish_job(uuid, uuid, text, boolean) from public, anon, authenticated;
grant execute on function private.complete_publish_job(uuid, uuid, text, boolean) to service_role;

create or replace function public.worker_complete_publish_job(
  p_job_id uuid,
  p_lease_token uuid,
  p_provider_post_id text,
  p_provider_scheduled boolean default false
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
  return private.complete_publish_job(p_job_id, p_lease_token, p_provider_post_id, p_provider_scheduled);
end;
$$;
revoke all on function public.worker_complete_publish_job(uuid, uuid, text, boolean) from public, anon, authenticated;
grant execute on function public.worker_complete_publish_job(uuid, uuid, text, boolean) to service_role;
