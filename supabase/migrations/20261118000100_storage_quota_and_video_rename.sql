-- 1 GB total stored video per user, enforced in the database so concurrent
-- uploads cannot each pass a client-side check. This migration is NOT applied
-- until it is run against the intended Supabase project.

create or replace function private.enforce_video_storage_quota()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_user uuid;
  used_bytes bigint;
begin
  target_user := coalesce(auth.uid(), (select owner_user_id from public.workspaces where id = new.workspace_id));
  if target_user is null then return new; end if;

  -- Serialize quota checks for one user across concurrent transactions.
  perform pg_advisory_xact_lock(hashtextextended(target_user::text, 0));

  select coalesce(sum(v.size_bytes), 0) into used_bytes
    from public.videos v
    join public.workspace_members wm on wm.workspace_id = v.workspace_id
    where wm.user_id = target_user and v.status = 'ready';

  if used_bytes + coalesce(new.size_bytes, 0) > 1073741824 then
    raise exception 'Your cloud storage quota is 1 GB of video per account. Remove a video and retry.'
      using errcode = '23514';
  end if;
  return new;
end;
$$;
revoke all on function private.enforce_video_storage_quota() from public, anon, authenticated;

drop trigger if exists videos_enforce_storage_quota on public.videos;
create trigger videos_enforce_storage_quota
before insert or update of size_bytes on public.videos
for each row execute function private.enforce_video_storage_quota();

-- Accurate per-account usage for the website, including all workspaces the user belongs to.
create or replace function public.video_storage_usage()
returns bigint
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(sum(v.size_bytes), 0)::bigint
    from public.videos v
    join public.workspace_members wm on wm.workspace_id = v.workspace_id
   where wm.user_id = (select auth.uid()) and v.status = 'ready';
$$;
revoke all on function public.video_storage_usage() from public, anon;
grant execute on function public.video_storage_usage() to authenticated;

-- Renaming changes only the user-visible name; object_key and post.video_id stay intact.
drop policy if exists videos_workspace_rename on public.videos;
create policy videos_workspace_rename on public.videos
  for update to authenticated
  using (public.is_workspace_member(workspace_id))
  with check (public.is_workspace_member(workspace_id));
grant update (name) on public.videos to authenticated;
