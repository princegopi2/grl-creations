-- Replace the draft-only cloud save RPC with an explicit YouTube opt-in.
-- When enabled, create the plan and queue each YouTube destination atomically.
drop function if exists public.save_post_plan(uuid, uuid, uuid, text, text, text, text, timestamptz, text, uuid[]);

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
  if publish_enabled and (target_status <> 'Scheduled' or target_video_id is null) then
    raise exception 'Automatic YouTube publishing requires a video and future schedule.' using errcode = '22023';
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
        and (a.platform <> 'YouTube' or a.status <> 'Connected')
    )
  ) then
    raise exception 'Automatic publishing requires connected YouTube profiles only.' using errcode = '22023';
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
