-- Detach a video from editable draft posts before its file is removed.
-- This is a narrow replacement for granting clients direct post updates.
create or replace function public.detach_video_from_draft_posts(
  target_workspace_id uuid,
  target_video_id uuid
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.is_workspace_member(target_workspace_id) then
    raise exception 'Workspace access denied.' using errcode = '42501';
  end if;

  if not exists (
    select 1 from public.videos v
    where v.workspace_id = target_workspace_id and v.id = target_video_id
  ) then
    raise exception 'Video not found.' using errcode = 'P0002';
  end if;

  if exists (
    select 1
    from public.posts p
    left join public.post_deliveries d
      on d.workspace_id = p.workspace_id and d.post_id = p.id
    where p.workspace_id = target_workspace_id
      and p.video_id = target_video_id
      and (p.status <> 'Draft' or d.id is not null)
  ) then
    raise exception 'Remove or resolve every scheduled post and destination before removing this video.' using errcode = '55000';
  end if;

  update public.posts
  set video_id = null, scheduled_at = null, auto_publish = false, updated_at = now()
  where workspace_id = target_workspace_id
    and video_id = target_video_id
    and status = 'Draft';
end;
$$;
revoke all on function public.detach_video_from_draft_posts(uuid, uuid) from public, anon;
grant execute on function public.detach_video_from_draft_posts(uuid, uuid) to authenticated;
