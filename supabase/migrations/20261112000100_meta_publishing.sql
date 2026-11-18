-- Replace the cloud save RPC with an explicit hosted publishing opt-in.
-- When enabled, create the plan and queue every selected supported destination atomically.
alter table public.social_accounts drop constraint if exists social_accounts_platform_check;
alter table public.social_accounts add constraint social_accounts_platform_check
  check (platform in ('YouTube', 'Instagram', 'Facebook', 'Threads', 'TikTok'));
alter table public.posts drop constraint if exists posts_platform_check;
alter table public.posts add constraint posts_platform_check
  check (platform in ('YouTube', 'Instagram', 'Facebook', 'Threads', 'TikTok'));
drop function if exists public.save_post_plan(uuid, uuid, uuid, text, text, text, text, timestamptz, text, uuid[]);
drop function if exists public.save_post_plan(uuid, uuid, uuid, text, text, text, text, timestamptz, text, uuid[], boolean);

create function public.save_post_plan(
  target_workspace_id uuid,
  target_post_id uuid,
  target_video_id uuid,
  target_title text,
  target_caption text,
  target_platform text,
  target_status text,
  target_scheduled_at timestamptz,
  target_timezone text,
  target_account_ids uuid[],
  target_auto_publish boolean default false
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
  publish_enabled boolean := coalesce(target_auto_publish, false);
  delivery_id uuid;
begin
  if not public.is_workspace_member(target_workspace_id) then
    raise exception 'Workspace access denied.' using errcode = '42501';
  end if;
  if target_title is null or char_length(btrim(target_title)) < 1 or char_length(target_title) > 200 then
    raise exception 'Post title must contain 1 to 200 characters.' using errcode = '22023';
  end if;
  if target_platform not in ('YouTube', 'Instagram', 'Facebook', 'Threads', 'TikTok') then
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
  if publish_enabled and (target_status <> 'Scheduled' or target_video_id is null) then
    raise exception 'Automatic publishing requires a video and future schedule.' using errcode = '22023';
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
    where a.workspace_id = target_workspace_id and a.id = target_account_ids[1] and a.platform = target_platform
  ) then
    raise exception 'The post platform must match the first selected account profile.' using errcode = '22023';
  end if;
  if publish_enabled and (
    coalesce(array_length(target_account_ids, 1), 0) = 0
    or exists (
      select 1 from public.social_accounts a
      where a.workspace_id = target_workspace_id and a.id = any(coalesce(target_account_ids, array[]::uuid[]))
        and (a.platform not in ('YouTube', 'Instagram', 'Facebook', 'Threads') or a.status <> 'Connected')
    )
  ) then
    raise exception 'Automatic publishing requires connected supported profiles only.' using errcode = '22023';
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
    values (target_post_id, target_workspace_id, target_video_id, btrim(target_title), coalesce(target_caption, ''), target_platform, target_status, target_scheduled_at, publish_enabled, coalesce(nullif(target_timezone, ''), 'UTC'), (select auth.uid()));
  else
    update public.posts
    set video_id = target_video_id, title = btrim(target_title), caption = coalesce(target_caption, ''), platform = target_platform,
        status = target_status, scheduled_at = target_scheduled_at, auto_publish = publish_enabled,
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

  if publish_enabled then
    for delivery_id in
      select d.id from public.post_deliveries d
      where d.workspace_id = target_workspace_id and d.post_id = target_post_id
    loop
      perform public.queue_post_delivery(target_workspace_id, delivery_id);
    end loop;
  end if;

  return target_post_id;
end;
$$;
revoke all on function public.save_post_plan(uuid, uuid, uuid, text, text, text, text, timestamptz, text, uuid[], boolean) from public, anon;
grant execute on function public.save_post_plan(uuid, uuid, uuid, text, text, text, text, timestamptz, text, uuid[], boolean) to authenticated;

-- Meta OAuth state is single-use and private to the hosted publishing worker.
create table if not exists private.meta_oauth_states (
  state_hash text primary key check (state_hash ~ '^[a-f0-9]{64}$'),
  workspace_id uuid not null,
  account_id uuid not null,
  user_id uuid not null,
  platform text not null check (platform in ('Facebook', 'Instagram', 'Threads')),
  display_name text not null check (char_length(display_name) between 1 and 100),
  return_url text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  foreign key (workspace_id, account_id) references public.social_accounts(workspace_id, id) on delete cascade,
  foreign key (workspace_id, user_id) references public.workspace_members(workspace_id, user_id) on delete cascade
);
alter table private.meta_oauth_states enable row level security;
revoke all on private.meta_oauth_states from public, anon, authenticated;
grant select, insert, delete on private.meta_oauth_states to service_role;

create or replace function public.worker_create_meta_oauth_state(
  p_workspace_id uuid, p_account_id uuid, p_user_id uuid, p_platform text,
  p_display_name text, p_state_hash text, p_return_url text
)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Worker access required.' using errcode = '42501';
  end if;
  if p_platform not in ('Facebook', 'Instagram', 'Threads') then
    raise exception 'Unsupported Meta platform.' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.workspace_members m join public.social_accounts a on a.workspace_id = m.workspace_id
    where m.workspace_id = p_workspace_id and m.user_id = p_user_id
      and a.id = p_account_id and a.platform = p_platform
  ) then raise exception 'You do not have access to this account profile.' using errcode = '42501'; end if;
  if p_state_hash !~ '^[a-f0-9]{64}$' or char_length(btrim(p_display_name)) not between 1 and 100 then
    raise exception 'Invalid account connection request.' using errcode = '22023';
  end if;
  delete from private.meta_oauth_states where expires_at <= now();
  insert into private.meta_oauth_states (state_hash, workspace_id, account_id, user_id, platform, display_name, return_url, expires_at)
  values (p_state_hash, p_workspace_id, p_account_id, p_user_id, p_platform, btrim(p_display_name), p_return_url, now() + interval '10 minutes');
end;
$$;

create or replace function public.worker_consume_meta_oauth_state(p_state_hash text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare result jsonb;
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Worker access required.' using errcode = '42501';
  end if;
  delete from private.meta_oauth_states where state_hash = p_state_hash and expires_at > now()
  returning jsonb_build_object('workspace_id', workspace_id, 'account_id', account_id, 'user_id', user_id,
    'platform', platform, 'display_name', display_name, 'return_url', return_url) into result;
  return result;
end;
$$;

create or replace function public.worker_save_meta_credentials(
  p_workspace_id uuid, p_account_id uuid, p_platform text, p_provider_account_id text,
  p_display_name text, p_encrypted_credentials text
)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Worker access required.' using errcode = '42501';
  end if;
  if p_platform not in ('Facebook', 'Instagram', 'Threads')
    or nullif(p_provider_account_id, '') is null or nullif(p_encrypted_credentials, '') is null then
    raise exception 'Account credentials are incomplete.' using errcode = '22023';
  end if;
  update public.social_accounts set status = 'Connected', provider_account_id = p_provider_account_id,
    display_name = left(btrim(p_display_name), 100)
  where workspace_id = p_workspace_id and id = p_account_id and platform = p_platform;
  if not found then raise exception 'Account profile not found.' using errcode = 'P0002'; end if;
  insert into private.social_account_secrets (workspace_id, account_id, encrypted_credentials, key_version, updated_at)
  values (p_workspace_id, p_account_id, convert_to(p_encrypted_credentials, 'UTF8'), 'v1', now())
  on conflict (workspace_id, account_id) do update
    set encrypted_credentials = excluded.encrypted_credentials, key_version = excluded.key_version, updated_at = now();
end;
$$;

create or replace function public.worker_mark_meta_reconnect(p_workspace_id uuid, p_account_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Worker access required.' using errcode = '42501';
  end if;
  update public.social_accounts set status = 'Reconnect required'
  where workspace_id = p_workspace_id and id = p_account_id and platform in ('Facebook', 'Instagram', 'Threads');
end;
$$;

revoke all on function public.worker_create_meta_oauth_state(uuid, uuid, uuid, text, text, text, text) from public, anon, authenticated;
revoke all on function public.worker_consume_meta_oauth_state(text) from public, anon, authenticated;
revoke all on function public.worker_save_meta_credentials(uuid, uuid, text, text, text, text) from public, anon, authenticated;
revoke all on function public.worker_mark_meta_reconnect(uuid, uuid) from public, anon, authenticated;
grant execute on function public.worker_create_meta_oauth_state(uuid, uuid, uuid, text, text, text, text) to service_role;
grant execute on function public.worker_consume_meta_oauth_state(text) to service_role;
grant execute on function public.worker_save_meta_credentials(uuid, uuid, text, text, text, text) to service_role;
grant execute on function public.worker_mark_meta_reconnect(uuid, uuid) to service_role;

