begin;

create or replace function public.chowk_accept_current_reporter_staff_role_agreement(
  target_version uuid,
  target_sha256 text,
  target_rendered_content text,
  target_rendered_sha256 text,
  target_signer_name text,
  target_acceptance_statement text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  applicant uuid := (select auth.uid());
  applicant_profile public.profiles%rowtype;
  reporter_details public.reporter_application_private_details%rowtype;
  agreement public.staff_role_agreement_versions%rowtype;
  resolved_copy text;
  rendered_hash text;
  signer_name_value text := trim(coalesce(target_signer_name, ''));
begin
  if applicant is null or not exists (
    select 1 from public.reporter_applications
    where user_id = applicant and status in ('approved', 'active')
  ) then
    raise exception 'An approved reporter application is required to accept this agreement'
      using errcode = '42501';
  end if;
  if length(signer_name_value) not between 2 and 120
      or lower(signer_name_value) <> lower(trim(coalesce(target_signer_name, '')))
      or target_acceptance_statement is distinct from
        'I have reviewed and accept this Reporter job agreement.' then
    raise exception 'Type your full account name and confirm acceptance of the Reporter job agreement'
      using errcode = '22023';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('chowk_staff_role_agreement_publish')::bigint
  );
  select * into applicant_profile
  from public.profiles
  where id = applicant;
  if not found then
    raise exception 'Reporter profile could not be loaded' using errcode = 'P0002';
  end if;
  select details.* into reporter_details
  from public.reporter_application_private_details details
  join public.reporter_applications application
    on application.id = details.application_id
  where application.user_id = applicant
    and application.status in ('approved', 'active')
    and details.user_id = applicant
  order by application.reviewed_at desc nulls last, application.created_at desc
  limit 1;
  if not found then
    raise exception 'Reporter application details could not be loaded for agreement personalization'
      using errcode = 'P0002';
  end if;

  if lower(signer_name_value) <> lower(trim(coalesce(applicant_profile.full_name, ''))) then
    raise exception 'The typed name must match the full name on your account'
      using errcode = '22023';
  end if;
  select * into agreement
  from public.staff_role_agreement_versions
  where id = target_version
    and role = 'reporter'
    and status = 'published'
    and sha256 = target_sha256;
  if not found then
    raise exception 'Review and accept the current published Reporter agreement'
      using errcode = '23514';
  end if;

  resolved_copy := public.chowk_render_staff_role_agreement(
    agreement.template_content,
    agreement.terms_snapshot,
    applicant_profile.full_name,
    applicant_profile.email,
    coalesce(nullif(trim(reporter_details.mobile_number), ''), applicant_profile.phone),
    'Reporter',
    concat_ws(', ',
      nullif(trim(reporter_details.permanent_address_line1), ''),
      nullif(trim(reporter_details.permanent_address_line2), ''),
      nullif(trim(reporter_details.permanent_address_city), ''),
      nullif(trim(reporter_details.permanent_address_district), ''),
      nullif(trim(reporter_details.permanent_address_state), ''),
      nullif(trim(reporter_details.permanent_address_postal_code), '')
    ),
    reporter_details.permanent_address_line1,
    reporter_details.permanent_address_line2,
    reporter_details.permanent_address_city,
    reporter_details.permanent_address_district,
    reporter_details.permanent_address_state,
    reporter_details.permanent_address_postal_code,
    reporter_details.date_of_birth::text
  );
  rendered_hash := encode(extensions.digest(convert_to(resolved_copy, 'UTF8'), 'sha256'), 'hex');
  if target_rendered_content is distinct from resolved_copy
      or target_rendered_sha256 is distinct from rendered_hash then
    raise exception 'The reviewed agreement copy changed. Review the current personalized version again.'
      using errcode = '23514';
  end if;
  insert into public.staff_role_agreement_acceptances(
    user_id, role, agreement_version_id, agreement_version, agreement_sha256,
    template_snapshot, terms_snapshot, rendered_content, rendered_sha256,
    signer_name, acceptance_statement
  )
  values (
    applicant, 'reporter', agreement.id, agreement.version, agreement.sha256,
    agreement.template_content, agreement.terms_snapshot, resolved_copy, rendered_hash,
    signer_name_value, target_acceptance_statement
  )
  on conflict (user_id, role, agreement_version_id, rendered_sha256)
  where rendered_sha256 is not null
  do nothing;
  if not public.chowk_reporter_staff_role_agreement_is_accepted(applicant) then
    raise exception 'The Reporter agreement could not be recorded; review the current copy and try again'
      using errcode = '23514';
  end if;
end;
$$;

revoke all on function public.chowk_accept_current_reporter_staff_role_agreement(
  uuid, text, text, text, text, text
) from public, anon, authenticated;
grant execute on function public.chowk_accept_current_reporter_staff_role_agreement(
  uuid, text, text, text, text, text
) to authenticated;

commit;
