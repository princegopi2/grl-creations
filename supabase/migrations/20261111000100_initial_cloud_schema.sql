-- Cloud schema blueprint for GRL Creations. Apply only to a new Supabase project;
-- the local SQLite prototype remains separate until a reviewed migration exists.

create schema if not exists private;
revoke all on schema private from public, anon, authenticated;
grant usage on schema private to service_role;

create table if not exists public.workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 100),
  owner_user_id uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default now(),
  unique (id, owner_user_id)
);

create table if not exists public.workspace_members (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null check (role in ('owner', 'admin', 'editor')),
  created_at timestamptz not null default now(),
  primary key (workspace_id, user_id)
);

create or replace function public.is_workspace_member(target_workspace_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.workspace_members wm
    where wm.workspace_id = target_workspace_id
      and wm.user_id = (select auth.uid())
  );
$$;
revoke all on function public.is_workspace_member(uuid) from public, anon;
grant execute on function public.is_workspace_member(uuid) to authenticated;

create or replace function public.is_workspace_member_path(target_workspace_id text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.workspace_members wm
    where wm.workspace_id::text = target_workspace_id
      and wm.user_id = (select auth.uid())
  );
$$;
revoke all on function public.is_workspace_member_path(text) from public, anon;
grant execute on function public.is_workspace_member_path(text) to authenticated;

create or replace function private.add_workspace_owner()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.workspace_members (workspace_id, user_id, role)
  values (new.id, new.owner_user_id, 'owner');
  return new;
end;
$$;
revoke all on function private.add_workspace_owner() from public, anon, authenticated;

drop trigger if exists workspaces_add_owner on public.workspaces;
create trigger workspaces_add_owner
after insert on public.workspaces
for each row execute function private.add_workspace_owner();

create table if not exists public.videos (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  name text not null check (char_length(name) between 1 and 240),
  object_key text not null,
  mime_type text not null,
  size_bytes bigint not null check (size_bytes > 0),
  status text not null default 'ready' check (status in ('uploading', 'ready', 'failed')),
  created_at timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, object_key)
);

create table if not exists public.social_accounts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  platform text not null check (platform in ('YouTube', 'Instagram', 'Facebook', 'TikTok')),
  display_name text not null check (char_length(display_name) between 1 and 100),
  provider_account_id text,
  status text not null default 'Not connected' check (status in ('Not connected', 'Connected', 'Reconnect required')),
  created_at timestamptz not null default now(),
  unique (workspace_id, id)
);

create table if not exists public.posts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  video_id uuid,
  title text not null check (char_length(title) between 1 and 200),
  caption text not null default '',
  platform text not null check (platform in ('YouTube', 'Instagram', 'Facebook', 'TikTok')),
  status text not null default 'Draft' check (status in ('Draft', 'Scheduled', 'Cancelled')),
  scheduled_at timestamptz,
  auto_publish boolean not null default false,
  timezone text not null default 'UTC',
  created_by uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, video_id) references public.videos(workspace_id, id) on delete restrict,
  check ((status <> 'Scheduled') or (scheduled_at is not null)),
  check (not auto_publish or (status = 'Scheduled' and scheduled_at is not null))
);

create table if not exists public.post_deliveries (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  post_id uuid not null,
  account_id uuid not null,
  status text not null default 'Planned' check (status in ('Planned', 'Queued', 'Publishing', 'Published', 'Failed', 'Needs connection')),
  attempt_count integer not null default 0 check (attempt_count >= 0),
  review_required boolean not null default false,
  idempotency_key uuid not null default gen_random_uuid(),
  provider_post_id text,
  last_error text,
  published_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, post_id, account_id),
  foreign key (workspace_id, post_id) references public.posts(workspace_id, id) on delete cascade,
  foreign key (workspace_id, account_id) references public.social_accounts(workspace_id, id) on delete cascade
);

create table if not exists public.generation_requests (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  requested_by uuid not null references auth.users(id) on delete restrict,
  provider text not null,
  prompt text not null check (char_length(prompt) between 1 and 10000),
  status text not null default 'Draft' check (status in ('Draft', 'Queued', 'Generating', 'Ready', 'Failed')),
  result_video_id uuid,
  provider_job_id text,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, result_video_id) references public.videos(workspace_id, id) on delete restrict
);

-- Provider credentials and publishing jobs are server-only. Encrypt OAuth tokens
-- in the backend with a managed key before storing them here.
create table if not exists private.social_account_secrets (
  workspace_id uuid not null,
  account_id uuid not null,
  encrypted_credentials bytea not null,
  key_version text not null,
  updated_at timestamptz not null default now(),
  primary key (workspace_id, account_id),
  foreign key (workspace_id, account_id) references public.social_accounts(workspace_id, id) on delete cascade
);

create table if not exists private.publish_jobs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  delivery_id uuid not null,
  run_at timestamptz not null,
  status text not null default 'Pending' check (status in ('Pending', 'Leased', 'Complete', 'Failed')),
  attempt_count integer not null default 0 check (attempt_count >= 0),
  lease_until timestamptz,
  lease_token uuid,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, delivery_id),
  foreign key (workspace_id, delivery_id) references public.post_deliveries(workspace_id, id) on delete cascade
);
create index if not exists publish_jobs_due_idx on private.publish_jobs (run_at) where status in ('Pending', 'Leased');
create index if not exists deliveries_workspace_status_idx on public.post_deliveries (workspace_id, status, created_at desc);
create index if not exists posts_workspace_schedule_idx on public.posts (workspace_id, scheduled_at) where status = 'Scheduled';

alter table public.workspaces enable row level security;
alter table public.workspace_members enable row level security;
alter table public.videos enable row level security;
alter table public.social_accounts enable row level security;
alter table public.posts enable row level security;
alter table public.post_deliveries enable row level security;
alter table public.generation_requests enable row level security;

create policy workspace_members_read on public.workspaces
  for select to authenticated using (public.is_workspace_member(id));
create policy workspace_owner_create on public.workspaces
  for insert to authenticated with check (owner_user_id = (select auth.uid()));
create policy workspace_members_update on public.workspaces
  for update to authenticated using (public.is_workspace_member(id)) with check (public.is_workspace_member(id));
create policy workspace_membership_read on public.workspace_members
  for select to authenticated using (public.is_workspace_member(workspace_id));

drop policy if exists videos_workspace_access on public.videos;
create policy videos_workspace_read on public.videos
  for select to authenticated using (public.is_workspace_member(workspace_id));
drop policy if exists videos_workspace_create_ready on public.videos;
create policy videos_workspace_create_ready on public.videos
  for insert to authenticated with check (
    public.is_workspace_member(workspace_id)
    and status = 'ready'
    and size_bytes <= 2147483648
    and mime_type in ('video/mp4', 'video/quicktime', 'video/webm', 'video/x-m4v')
    and object_key like workspace_id::text || '/%'
    and split_part(object_key, '/', 2) <> ''
    and split_part(object_key, '/', 3) = ''
    and exists (
      select 1 from storage.objects o
      where o.bucket_id = 'dayframe-media' and o.name = videos.object_key
    )
  );
drop policy if exists videos_workspace_delete_unreferenced on public.videos;
create policy videos_workspace_delete_unreferenced on public.videos
  for delete to authenticated using (
    public.is_workspace_member(workspace_id)
    and not exists (select 1 from public.posts p where p.workspace_id = videos.workspace_id and p.video_id = videos.id)
  );
create policy social_accounts_workspace_read on public.social_accounts
  for select to authenticated using (public.is_workspace_member(workspace_id));
create policy social_accounts_workspace_create on public.social_accounts
  for insert to authenticated with check (public.is_workspace_member(workspace_id) and status = 'Not connected' and provider_account_id is null);
create policy social_accounts_workspace_update on public.social_accounts
  for update to authenticated using (public.is_workspace_member(workspace_id)) with check (public.is_workspace_member(workspace_id));
create policy social_accounts_workspace_delete on public.social_accounts
  for delete to authenticated using (
    public.is_workspace_member(workspace_id)
    and status <> 'Connected'
    and not exists (select 1 from public.post_deliveries d where d.workspace_id = social_accounts.workspace_id and d.account_id = social_accounts.id)
  );
create policy posts_workspace_read_delete on public.posts
  for select to authenticated using (public.is_workspace_member(workspace_id));
create policy posts_workspace_insert on public.posts
  for insert to authenticated with check (public.is_workspace_member(workspace_id) and created_by = (select auth.uid()));
create policy posts_workspace_update on public.posts
  for update to authenticated using (public.is_workspace_member(workspace_id)) with check (public.is_workspace_member(workspace_id));
create policy posts_workspace_delete on public.posts
  for delete to authenticated using (
    public.is_workspace_member(workspace_id)
    and not exists (select 1 from public.post_deliveries d where d.workspace_id = posts.workspace_id
      and d.post_id = posts.id and (d.status in ('Queued', 'Publishing', 'Published') or d.review_required))
  );
create policy deliveries_workspace_read on public.post_deliveries
  for select to authenticated using (public.is_workspace_member(workspace_id));
create policy deliveries_workspace_create on public.post_deliveries
  for insert to authenticated with check (public.is_workspace_member(workspace_id) and status in ('Planned', 'Needs connection'));
create policy deliveries_workspace_delete on public.post_deliveries
  for delete to authenticated using (
    public.is_workspace_member(workspace_id)
    and (status in ('Planned', 'Needs connection') or (status = 'Failed' and not review_required))
  );
create policy generation_workspace_read on public.generation_requests
  for select to authenticated using (public.is_workspace_member(workspace_id));
create policy generation_workspace_create on public.generation_requests
  for insert to authenticated with check (public.is_workspace_member(workspace_id) and requested_by = (select auth.uid()) and status = 'Draft');
create policy generation_workspace_update on public.generation_requests
  for update to authenticated using (public.is_workspace_member(workspace_id) and requested_by = (select auth.uid()) and status = 'Draft')
  with check (public.is_workspace_member(workspace_id) and requested_by = (select auth.uid()) and status = 'Draft');
create policy generation_workspace_delete on public.generation_requests
  for delete to authenticated using (public.is_workspace_member(workspace_id) and requested_by = (select auth.uid()) and status = 'Draft');

revoke all on public.workspaces, public.workspace_members, public.videos, public.social_accounts,
  public.posts, public.post_deliveries, public.generation_requests from public, anon, authenticated;
grant select, insert on public.workspaces to authenticated;
grant select, update (name) on public.workspaces to authenticated;
grant select on public.workspace_members to authenticated;
grant select, insert (id, workspace_id, name, object_key, mime_type, size_bytes, status), delete on public.videos to authenticated;
grant select, insert (id, workspace_id, platform, display_name), update (display_name), delete on public.social_accounts to authenticated;
grant select, delete on public.posts to authenticated;
grant select, delete on public.post_deliveries to authenticated;
grant select, insert (id, workspace_id, requested_by, provider, prompt), update (prompt, provider), delete on public.generation_requests to authenticated;
revoke all on private.social_account_secrets, private.publish_jobs from public, anon, authenticated;
grant select, insert, update, delete on private.social_account_secrets, private.publish_jobs to service_role;

-- Supabase Storage private bucket. Every object key must begin with the workspace UUID.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('dayframe-media', 'dayframe-media', false, 2147483648, array['video/mp4', 'video/quicktime', 'video/webm', 'video/x-m4v'])
on conflict (id) do update set public = false;

create policy dayframe_media_read on storage.objects
  for select to authenticated using (bucket_id = 'dayframe-media' and public.is_workspace_member_path(split_part(name, '/', 1)));
create policy dayframe_media_insert on storage.objects
  for insert to authenticated with check (bucket_id = 'dayframe-media' and public.is_workspace_member_path(split_part(name, '/', 1)));
drop policy if exists dayframe_media_update on storage.objects;
create policy dayframe_media_delete on storage.objects
  for delete to authenticated using (
    bucket_id = 'dayframe-media'
    and public.is_workspace_member_path(split_part(name, '/', 1))
    and not exists (
      select 1 from public.videos v
      join public.posts p on p.workspace_id = v.workspace_id and p.video_id = v.id
      where v.workspace_id::text = split_part(storage.objects.name, '/', 1)
        and v.object_key = storage.objects.name
    )
  );
