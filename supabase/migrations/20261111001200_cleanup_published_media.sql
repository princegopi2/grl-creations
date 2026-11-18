-- Cloud worker removes source media only after every selected delivery is accepted by its platform.

alter table public.videos drop constraint if exists videos_status_check;
alter table public.videos add constraint videos_status_check
  check (status in ('uploading', 'ready', 'failed', 'deleting'));

create or replace function public.worker_claim_completed_video_cleanup(p_limit integer default 10)
returns table(workspace_id uuid, video_id uuid, object_key text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  candidate record;
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Worker access required.' using errcode = '42501';
  end if;

  for candidate in
    select v.workspace_id, v.id, v.object_key, v.status
    from public.videos v
    where v.status = 'deleting'
      or (
        v.status = 'ready'
        and exists (select 1 from public.posts p where p.workspace_id = v.workspace_id and p.video_id = v.id)
        and not exists (
          select 1 from public.posts p
          where p.workspace_id = v.workspace_id and p.video_id = v.id
            and (
              p.status <> 'Scheduled'
              or not exists (select 1 from public.post_deliveries d where d.workspace_id = p.workspace_id and d.post_id = p.id)
              or exists (
                select 1 from public.post_deliveries d
                where d.workspace_id = p.workspace_id and d.post_id = p.id
                  and (d.status not in ('Queued', 'Published') or d.review_required)
              )
            )
        )
      )
    order by v.created_at
    limit greatest(1, least(coalesce(p_limit, 10), 50))
    for update of v skip locked
  loop
    if candidate.status = 'ready' then
      update public.videos v set status = 'deleting'
      where v.workspace_id = candidate.workspace_id and v.id = candidate.id;
    end if;
    workspace_id := candidate.workspace_id;
    video_id := candidate.id;
    object_key := candidate.object_key;
    return next;
  end loop;
end;
$$;

create or replace function public.worker_finish_completed_video_cleanup(p_workspace_id uuid, p_video_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  deleted_count integer;
begin
  if (select auth.role()) is distinct from 'service_role' then
    raise exception 'Worker access required.' using errcode = '42501';
  end if;

  if not exists (
    select 1 from public.videos v
    where v.workspace_id = p_workspace_id and v.id = p_video_id and v.status = 'deleting'
  ) then return false; end if;

  if exists (
    select 1 from public.posts p
    where p.workspace_id = p_workspace_id and p.video_id = p_video_id
      and (
        p.status <> 'Scheduled'
        or not exists (select 1 from public.post_deliveries d where d.workspace_id = p.workspace_id and d.post_id = p.id)
        or exists (
          select 1 from public.post_deliveries d
          where d.workspace_id = p.workspace_id and d.post_id = p.id
            and (d.status not in ('Queued', 'Published') or d.review_required)
        )
      )
  ) then return false; end if;

  update public.posts set video_id = null
  where workspace_id = p_workspace_id and video_id = p_video_id;
  delete from public.videos where workspace_id = p_workspace_id and id = p_video_id and status = 'deleting';
  get diagnostics deleted_count = row_count;
  return deleted_count = 1;
end;
$$;

revoke all on function public.worker_claim_completed_video_cleanup(integer) from public, anon, authenticated;
revoke all on function public.worker_finish_completed_video_cleanup(uuid, uuid) from public, anon, authenticated;
grant execute on function public.worker_claim_completed_video_cleanup(integer) to service_role;
grant execute on function public.worker_finish_completed_video_cleanup(uuid, uuid) to service_role;
