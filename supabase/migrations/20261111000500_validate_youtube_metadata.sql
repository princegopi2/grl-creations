-- Keep YouTube metadata valid even when a client bypasses the GRL Creations UI.
-- Google documents a 100-character title, 5,000-byte description, and rejects
-- angle brackets in either field.
create or replace function public.validate_post_metadata_limits()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.platform = 'YouTube' then
    if char_length(new.title) > 100 then
      raise exception 'YouTube titles can contain at most 100 characters.' using errcode = '22023';
    end if;
    if (new.title || coalesce(new.caption, '')) ~ '[<>]' then
      raise exception 'YouTube titles and descriptions cannot contain < or > characters.' using errcode = '22023';
    end if;
    if octet_length(coalesce(new.caption, '')) > 5000 then
      raise exception 'YouTube descriptions can contain at most 5,000 UTF-8 bytes.' using errcode = '22023';
    end if;
  end if;

  return new;
end;
$$;
revoke all on function public.validate_post_metadata_limits() from public, anon, authenticated;

drop trigger if exists posts_validate_metadata_limits on public.posts;
create trigger posts_validate_metadata_limits
before insert or update on public.posts
for each row execute function public.validate_post_metadata_limits();
