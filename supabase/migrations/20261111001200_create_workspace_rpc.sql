-- Create the first workspace through a narrowly scoped definer function.
-- This avoids client-side INSERT/RETURNING RLS conflicts while deriving the
-- owner exclusively from the authenticated Supabase session.
create or replace function public.create_workspace(target_name text)
returns table (id uuid, name text)
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_user_id uuid := (select auth.uid());
  normalized_name text := btrim(coalesce(target_name, ''));
  created_workspace_id uuid;
begin
  if current_user_id is null then
    raise exception 'Sign in before creating a workspace.' using errcode = '42501';
  end if;
  if char_length(normalized_name) < 1 or char_length(normalized_name) > 100 then
    raise exception 'Workspace name must contain 1 to 100 characters.' using errcode = '22023';
  end if;

  insert into public.workspaces as inserted (name, owner_user_id)
  values (normalized_name, current_user_id)
  returning inserted.id into created_workspace_id;

  return query
    select w.id, w.name
    from public.workspaces as w
    where w.id = created_workspace_id;
end;
$$;

revoke all on function public.create_workspace(text) from public, anon;
grant execute on function public.create_workspace(text) to authenticated;
