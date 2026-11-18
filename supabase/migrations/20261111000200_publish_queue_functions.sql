-- Scheduling functions for the hosted worker. The worker claims work using a
-- short lease token so an expired worker cannot overwrite a newer attempt.

-- Save a post plan and all of its destinations atomically. The browser never
-- writes tenant IDs or delivery state without this membership-checked function.
create or replace function public.save_post_plan(
  target_workspace_id uuid,
  target_post_id uuid,
  target_video_id uuid,
  target_title text,
  target_caption text,
  target_platform text,
  target_status text,
  target_scheduled_at timestamptz,
  target_timezone text,
  target_account_ids uuid[]
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  existing_post_id uuid;
  selected_count integer;
  requested_count integer;
begin
  if not public.is_workspace_member(target_workspace_id) then
    raise exception 'Workspace access denied.' using errcode = '42501';
  end if;
  if target_title is null or char_length(btrim(target_title)) < 1 or char_length(target_title) > 200 then
    raise exception 'Post title must contain 1 to 200 characters.' using errcode = '22023';
  end if;
  if target_platform not in ('YouTube', 'Instagram', 'Facebook', 'TikTok') then
    raise exception 'Choose a supported publishing platform.' using errcode = '22023';
  end if;
  if target_status not in ('Draft', 'Scheduled') then
    raise exception 'Choose draft or scheduled status.' using errcode = '22023';
  end if;
  if target_status = 'Scheduled' and (target_scheduled_at is null or target_scheduled_at <= now()) then
    raise exception 'Choose a future schedule time.' using errcode = '22023';
  end if;
  if target_status = 'Scheduled' and target_video_id is null then
    raise exception 'Choose a video before scheduling a post.' using errcode = '22023';
  end if;
  if target_status = 'Draft' and target_scheduled_at is not null then
    raise exception 'Drafts cannot have a schedule time.' using errcode = '22023';
  end if;
  if target_video_id is not null and not exists (
    select 1 from public.videos v where v.workspace_id = target_workspace_id and v.id = target_video_id and v.status = 'ready'
  ) then
    raise exception 'The selected video is unavailable in this workspace.' using errcode = '22023';
  end if;

  select count(*) into selected_count
  from public.social_accounts a
  where a.workspace_id = target_workspace_id and a.id = any(coalesce(target_account_ids, array[]::uuid[]));
  select count(distinct requested.id) into requested_count
  from unnest(coalesce(target_account_ids, array[]::uuid[])) as requested(id);
  if selected_count <> requested_count then
    raise exception 'One or more selected accounts do not belong to this workspace.' using errcode = '22023';
  end if;
  if coalesce(array_length(target_account_ids, 1), 0) > 0 and not exists (
    select 1 from public.social_accounts a
    where a.workspace_id = target_workspace_id
      and a.id = target_account_ids[1]
      and a.platform = target_platform
  ) then
    raise exception 'The post platform must match the first selected account profile.' using errcode = '22023';
  end if;

  select p.id into existing_post_id
  from public.posts p
  where p.workspace_id = target_workspace_id and p.id = target_post_id
  for update;
  if existing_post_id is not null and exists (
    select 1 from public.post_deliveries d
    where d.workspace_id = target_workspace_id and d.post_id = target_post_id
      and (d.status in ('Queued', 'Publishing', 'Published') or d.review_required)
  ) then
    raise exception 'This post has a delivery that must be resolved before it can be changed.' using errcode = '55000';
  end if;

  if existing_post_id is null then
    insert into public.posts (id, workspace_id, video_id, title, caption, platform, status, scheduled_at, auto_publish, timezone, created_by)
    values (target_post_id, target_workspace_id, target_video_id, btrim(target_title), coalesce(target_caption, ''), target_platform, target_status, target_scheduled_at, false, coalesce(nullif(target_timezone, ''), 'UTC'), (select auth.uid()));
  else
    update public.posts
    set video_id = target_video_id, title = btrim(target_title), caption = coalesce(target_caption, ''), platform = target_platform,
        status = target_status, scheduled_at = target_scheduled_at, auto_publish = false,
        timezone = coalesce(nullif(target_timezone, ''), 'UTC'), updated_at = now()
    where workspace_id = target_workspace_id and id = target_post_id;
  end if;

  delete from public.post_deliveries d
  where d.workspace_id = target_workspace_id and d.post_id = target_post_id
    and not (d.account_id = any(coalesce(target_account_ids, array[]::uuid[])));

  insert into public.post_deliveries (workspace_id, post_id, account_id, status)
  select target_workspace_id, target_post_id, a.id,
         case when a.status = 'Connected' then 'Planned' else 'Needs connection' end
  from public.social_accounts a
  where a.workspace_id = target_workspace_id and a.id = any(coalesce(target_account_ids, array[]::uuid[]))
  on conflict (workspace_id, post_id, account_id) do nothing;

  return target_post_id;
end;
$$;
revoke all on function public.save_post_plan(uuid, uuid, uuid, text, text, text, text, timestamptz, text, uuid[]) from public, anon;
grant execute on function public.save_post_plan(uuid, uuid, uuid, text, text, text, text, timestamptz, text, uuid[]) to authenticated;

create or replace function public.queue_post_delivery(target_workspace_id uuid, target_delivery_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  delivery_row record;
  job_id uuid := gen_random_uuid();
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

  insert into private.publish_jobs (id, workspace_id, delivery_id, run_at, status)
  -- Cloud workers publish when due. Provider-specific native scheduling can
  -- later enqueue earlier, but this baseline must never publish immediately.
  values (job_id, target_workspace_id, target_delivery_id, delivery_row.scheduled_at, 'Pending')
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

create or replace function private.claim_publish_jobs(p_limit integer default 5, p_lease_seconds integer default 300)
returns setof private.publish_jobs
language sql
security definer
set search_path = ''
as $$
  with candidates as (
    select j.id
    from private.publish_jobs j
    where (j.status = 'Pending' and j.run_at <= now())
       or (j.status = 'Leased' and j.lease_until <= now())
    order by j.run_at, j.created_at
    limit greatest(1, least(coalesce(p_limit, 5), 100))
    for update skip locked
  )
  update private.publish_jobs j
  set status = 'Leased',
      attempt_count = j.attempt_count + 1,
      lease_until = now() + make_interval(secs => greatest(30, least(coalesce(p_lease_seconds, 300), 3600))),
      lease_token = gen_random_uuid(),
      updated_at = now()
  from candidates c
  where j.id = c.id
  returning j.*;
$$;

create or replace function private.complete_publish_job(p_job_id uuid, p_lease_token uuid, p_provider_post_id text)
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
  set status = 'Published', provider_post_id = p_provider_post_id, published_at = now(),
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

create or replace function private.fail_publish_job(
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
declare
  job_row private.publish_jobs%rowtype;
  retryable boolean;
begin
  select * into job_row
  from private.publish_jobs
  where id = p_job_id and status = 'Leased' and lease_token = p_lease_token and lease_until > now()
  for update;
  if not found then return false; end if;

  retryable := p_retry_at is not null and not coalesce(p_review_required, false);
  update private.publish_jobs
  set status = case when retryable then 'Pending' else 'Failed' end,
      run_at = case when retryable then p_retry_at else run_at end,
      lease_until = null, lease_token = null,
      last_error = left(coalesce(p_error, 'Publishing failed.'), 500), updated_at = now()
  where id = p_job_id and lease_token = p_lease_token;

  update public.post_deliveries
  set status = case when retryable then 'Queued' else 'Failed' end,
      last_error = left(coalesce(p_error, 'Publishing failed.'), 500),
      review_required = coalesce(p_review_required, false), updated_at = now()
  where workspace_id = job_row.workspace_id and id = job_row.delivery_id;
  return found;
end;
$$;

revoke all on function private.claim_publish_jobs(integer, integer) from public, anon, authenticated;
revoke all on function private.complete_publish_job(uuid, uuid, text) from public, anon, authenticated;
revoke all on function private.fail_publish_job(uuid, uuid, text, timestamptz, boolean) from public, anon, authenticated;
grant execute on function private.claim_publish_jobs(integer, integer) to service_role;
grant execute on function private.complete_publish_job(uuid, uuid, text) to service_role;
grant execute on function private.fail_publish_job(uuid, uuid, text, timestamptz, boolean) to service_role;
