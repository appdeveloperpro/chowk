create or replace function public.chowk_superadmin_delete_or_archive_staff_role_agreement(
  target_role text,
  target_version uuid
)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  agreement public.staff_role_agreement_versions%rowtype;
  has_acceptances boolean;
begin
  if (select role from public.profiles where id = (select auth.uid())) is distinct from 'super_admin' then
    raise exception 'Only a super admin can delete published agreement wording' using errcode = '42501';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('chowk_staff_role_agreement_publish')::bigint
  );
  select * into agreement
  from public.staff_role_agreement_versions
  where id = target_version and role = target_role and status = 'published'
  for update;
  if not found then
    raise exception 'Choose a currently published agreement version' using errcode = '23514';
  end if;

  select exists (
    select 1
    from public.staff_role_agreement_acceptances
    where agreement_version_id = agreement.id
  ) into has_acceptances;

  if has_acceptances then
    update public.staff_role_agreement_versions
    set status = 'archived'
    where id = agreement.id;
    return 'archived';
  end if;

  delete from public.staff_role_agreement_versions
  where id = agreement.id;
  return 'deleted';
end;
$$;

revoke all on function public.chowk_superadmin_delete_or_archive_staff_role_agreement(text, uuid)
  from public, anon;
grant execute on function public.chowk_superadmin_delete_or_archive_staff_role_agreement(text, uuid)
  to authenticated;
