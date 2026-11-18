-- Owner-requested workspace erasure. First remove relational records, then the
-- browser removes media through the Storage API, and finally the workspace row.
-- Do not delete storage.objects directly: that leaves the actual files orphaned.
create or replace function public.prepare_workspace_deletion(target_workspace_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (
    select 1 from public.workspaces w
    where w.id = target_workspace_id and w.owner_user_id = (select auth.uid())
  ) then
    raise exception 'Only this workspace’s owner can delete it.' using errcode = '42501';
  end if;

  if exists (
    select 1 from public.post_deliveries d
    join public.posts p on p.workspace_id = d.workspace_id and p.id = d.post_id
    where d.workspace_id = target_workspace_id
      and (d.status in ('Queued', 'Publishing') or d.review_required)
  ) then
    raise exception 'Resolve queued, active, or uncertain deliveries before deleting this workspace.' using errcode = '55000';
  end if;

  delete from public.generation_requests where workspace_id = target_workspace_id;
  delete from public.posts where workspace_id = target_workspace_id;
  delete from public.videos where workspace_id = target_workspace_id;
  delete from public.social_accounts where workspace_id = target_workspace_id;
end;
$$;
revoke all on function public.prepare_workspace_deletion(uuid) from public, anon;
grant execute on function public.prepare_workspace_deletion(uuid) to authenticated;

create or replace function public.delete_workspace(target_workspace_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (
    select 1 from public.workspaces w
    where w.id = target_workspace_id and w.owner_user_id = (select auth.uid())
  ) then
    raise exception 'Only this workspace’s owner can delete it.' using errcode = '42501';
  end if;

  if exists (
    select 1 from storage.objects
    where bucket_id = 'dayframe-media'
      and left(name, char_length(target_workspace_id::text) + 1) = target_workspace_id::text || '/'
  ) then
    raise exception 'Workspace media still exists. Retry the deletion so GRL Creations can remove the files through secure storage.' using errcode = '55000';
  end if;

  delete from public.workspace_members where workspace_id = target_workspace_id;
  delete from public.workspaces
  where id = target_workspace_id and owner_user_id = (select auth.uid());
end;
$$;
revoke all on function public.delete_workspace(uuid) from public, anon;
grant execute on function public.delete_workspace(uuid) to authenticated;
