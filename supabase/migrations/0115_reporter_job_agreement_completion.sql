create or replace function public.chowk_superadmin_publish_staff_role_agreement(target_version uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  agreement public.staff_role_agreement_versions%rowtype;
begin
  if (select role from public.profiles where id = (select auth.uid())) is distinct from 'super_admin' then
    raise exception 'Only a super admin can publish agreement wording' using errcode = '42501';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('chowk_staff_role_agreement_publish')::bigint
  );
  select * into agreement
  from public.staff_role_agreement_versions
  where id = target_version and status = 'draft'
  for update;
  if not found or length(trim(agreement.template_content)) = 0 then
    raise exception 'A non-empty draft agreement is required before publishing' using errcode = '23514';
  end if;
  if encode(extensions.digest(convert_to(agreement.template_content, 'UTF8'), 'sha256'), 'hex')
      <> agreement.sha256 then
    raise exception 'Agreement wording digest does not match the saved draft'
      using errcode = '23514';
  end if;
  if agreement.role = 'reporter'
      and agreement.template_content ilike '%Draft for review by a qualified advocate before use%' then
    raise exception 'Obtain legal review and remove the source draft notice before publishing the Reporter agreement'
      using errcode = '23514';
  end if;
  if agreement.role = 'reporter'
      and regexp_replace(agreement.template_content, '\[square brackets\]', '', 'gi') ~ '\[[^]]+\]' then
    raise exception 'Complete all bracketed Reporter agreement fields and legal review before publishing'
      using errcode = '23514';
  end if;

  perform public.chowk_render_staff_role_agreement(
    agreement.template_content,
    agreement.terms_snapshot,
    'Staff full name', 'staff@example.invalid', '+10000000000',
    agreement.role, 'Staff address', 'Address line 1', '', 'City',
    'District', 'State', '000000', '2000-01-01'
  );

  update public.staff_role_agreement_versions
  set status = 'archived'
  where role = agreement.role and status = 'published';
  update public.staff_role_agreement_versions
  set status = 'published', published_by = (select auth.uid()), published_at = now()
  where id = target_version;
end;
$$;
revoke all on function public.chowk_superadmin_publish_staff_role_agreement(uuid)
  from public, anon;
grant execute on function public.chowk_superadmin_publish_staff_role_agreement(uuid)
  to authenticated;
