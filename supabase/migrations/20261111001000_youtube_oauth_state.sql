-- Short-lived, single-use OAuth state and PKCE verifier storage for the
-- server-side Google callback. Values are never readable from browser roles.
create table if not exists private.youtube_oauth_states (
  state_hash text primary key check (state_hash ~ '^[a-f0-9]{64}$'),
  workspace_id uuid not null,
  account_id uuid not null,
  user_id uuid not null,
  code_verifier text not null check (char_length(code_verifier) between 43 and 128),
  return_url text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  foreign key (workspace_id, account_id) references public.social_accounts(workspace_id, id) on delete cascade,
  foreign key (workspace_id, user_id) references public.workspace_members(workspace_id, user_id) on delete cascade
);
revoke all on private.youtube_oauth_states from public, anon, authenticated;
grant select, insert, delete on private.youtube_oauth_states to service_role;

create or replace function public.worker_create_youtube_oauth_state(
  p_workspace_id uuid,
  p_account_id uuid,
  p_user_id uuid,
  p_state_hash text,
  p_code_verifier text,
  p_return_url text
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
  if not exists (
    select 1 from public.workspace_members m
    join public.social_accounts a on a.workspace_id = m.workspace_id
    where m.workspace_id = p_workspace_id and m.user_id = p_user_id
      and a.id = p_account_id and a.platform = 'YouTube'
  ) then
    raise exception 'You do not have access to this YouTube profile.' using errcode = '42501';
  end if;
  if p_state_hash !~ '^[a-f0-9]{64}$' or char_length(p_code_verifier) not between 43 and 128 then
    raise exception 'Invalid OAuth state.' using errcode = '22023';
  end if;
  delete from private.youtube_oauth_states where expires_at <= now();
  insert into private.youtube_oauth_states (state_hash, workspace_id, account_id, user_id, code_verifier, return_url, expires_at)
  values (p_state_hash, p_workspace_id, p_account_id, p_user_id, p_code_verifier, p_return_url, now() + interval '10 minutes');
end;
$$;

create or replace function public.worker_consume_youtube_oauth_state(p_state_hash text)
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
  delete from private.youtube_oauth_states
  where state_hash = p_state_hash and expires_at > now()
  returning jsonb_build_object(
    'workspace_id', workspace_id,
    'account_id', account_id,
    'user_id', user_id,
    'code_verifier', code_verifier,
    'return_url', return_url
  ) into result;
  return result;
end;
$$;

revoke all on function public.worker_create_youtube_oauth_state(uuid, uuid, uuid, text, text, text) from public, anon, authenticated;
revoke all on function public.worker_consume_youtube_oauth_state(text) from public, anon, authenticated;
grant execute on function public.worker_create_youtube_oauth_state(uuid, uuid, uuid, text, text, text) to service_role;
grant execute on function public.worker_consume_youtube_oauth_state(text) to service_role;
