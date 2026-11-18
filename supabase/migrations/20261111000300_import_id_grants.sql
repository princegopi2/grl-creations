-- The local-to-cloud importer uses stable source UUIDs so interrupted copies
-- can be retried without duplicating rows. RLS policies still constrain the
-- workspace and object key; this only adds the needed column-level grants.
grant insert (id, workspace_id, name, object_key, mime_type, size_bytes, status)
  on public.videos to authenticated;
grant insert (id, workspace_id, platform, display_name)
  on public.social_accounts to authenticated;
grant insert (id, workspace_id, requested_by, provider, prompt)
  on public.generation_requests to authenticated;
