begin;

create or replace function public.chowk_admin_review_reporter_application_scoped(
  target_application bigint,
  decision text,
  note text,
  signer_name text,
  signer_designation text,
  signature_accepted boolean,
  requested_fields jsonb,
  target_designation bigint
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := (select auth.uid());
  actor_profile public.profiles%rowtype;
  application_row public.reporter_applications%rowtype;
  rto public.rto_offices%rowtype;
  state_row public.states%rowtype;
  reporter_type public.reporter_types%rowtype;
  issued_number integer;
  new_code text;
  item jsonb;
  expected_designation text;
begin
  if actor is null or not public.chowk_user_can_review_reporter_application(target_application) then
    raise exception 'You are not assigned to review this application location'
      using errcode = '42501';
  end if;
  if decision not in ('approved', 'rejected', 'needs_information')
      or jsonb_typeof(requested_fields) is distinct from 'array'
      or jsonb_array_length(requested_fields) > 40 then
    raise exception 'Choose a valid decision and provide no more than 40 field requests'
      using errcode = '22023';
  end if;
  if decision <> 'needs_information' and jsonb_array_length(requested_fields) > 0 then
    raise exception 'Field requests are only allowed when requesting more information'
      using errcode = '22023';
  end if;
  for item in select value from jsonb_array_elements(requested_fields)
  loop
    if jsonb_typeof(item) is distinct from 'object'
        or coalesce(item ->> 'field', '') not in (
          'state_id', 'rto_office_id', 'mobile_number', 'date_of_birth',
          'emergency_contact_name', 'emergency_contact_relationship',
          'emergency_contact_phone', 'blood_group', 'preferred_language',
          'coverage_area_id', 'coverage_localities', 'experience_years',
          'experience_summary', 'availability', 'bank_account_holder',
          'bank_name', 'bank_account_number', 'bank_ifsc', 'profile_photo',
          'aadhaar_front', 'aadhaar_back', 'pan_card', 'bank_proof',
          'father_first_name', 'father_last_name', 'permanent_address_line1',
          'permanent_address_line2', 'permanent_address_city',
          'permanent_address_district', 'permanent_address_state',
          'permanent_address_postal_code'
        )
        or coalesce(item ->> 'kind', '') not in ('correction', 'reupload', 'other')
        or length(trim(coalesce(item ->> 'instruction', ''))) not between 2 and 500
        or (item ->> 'kind' = 'reupload' and item ->> 'field' not in (
          'profile_photo', 'aadhaar_front', 'aadhaar_back', 'pan_card', 'bank_proof'
        ))
        or (item ->> 'kind' = 'correction' and item ->> 'field' in (
          'profile_photo', 'aadhaar_front', 'aadhaar_back', 'pan_card', 'bank_proof'
        )) then
      raise exception 'Each field request needs a valid field, action and instruction'
        using errcode = '22023';
    end if;
  end loop;
  if exists (
    select 1
    from jsonb_array_elements(requested_fields) as request_value(value)
    group by request_value.value ->> 'field'
    having count(*) > 1
  ) then
    raise exception 'Each field can only be requested once' using errcode = '22023';
  end if;
  if decision in ('rejected', 'needs_information')
      and length(trim(coalesce(note, ''))) < 2 then
    raise exception 'A clear applicant-facing note is required for this decision'
      using errcode = '22023';
  end if;
  if decision = 'needs_information' and jsonb_array_length(requested_fields) = 0 then
    raise exception 'Select at least one field to request'
      using errcode = '22023';
  end if;

  select * into application_row
  from public.reporter_applications
  where id = target_application for update;
  if not found or application_row.status not in ('pending', 'needs_information') then
    raise exception 'Only an application awaiting review can be reviewed'
      using errcode = '23514';
  end if;
  if not public.chowk_user_can_review_reporter_application(target_application) then
    raise exception 'You are not assigned to review this application location'
      using errcode = '42501';
  end if;

  select * into actor_profile from public.profiles where id = actor;
  if length(trim(coalesce(actor_profile.full_name, ''))) < 2 then
    raise exception 'Complete your account name before reviewing applications'
      using errcode = '22023';
  end if;
  expected_designation := case actor_profile.role
    when 'super_admin' then 'Super Administrator'
    when 'admin' then 'Administrator'
    else (
      select definition.display_name
      from public.staff_role_assignments assignment
      join public.staff_role_definitions definition
        on definition.id = assignment.staff_role_id and definition.is_active
      join public.staff_role_permissions permission
        on permission.staff_role_id = definition.id
       and permission.permission_key = 'reporters.applications.review'
      where assignment.user_id = actor and assignment.status = 'active'
      order by assignment.assigned_at desc limit 1
    )
  end;
  if decision = 'approved' then
    if length(trim(coalesce(signer_name, ''))) < 2
        or lower(trim(signer_name)) <> lower(trim(actor_profile.full_name))
        or expected_designation is null
        or not coalesce(signature_accepted, false)
        or target_designation is null then
      raise exception 'Approver attestation and reporter designation are required'
        using errcode = '22023';
    end if;
    select * into rto from public.rto_offices
    where id = application_row.rto_office_id and is_active;
    select * into state_row from public.states
    where id = application_row.state_id and is_active;
    select * into reporter_type from public.reporter_types
    where id = application_row.reporter_type_id and is_active;
    if rto.id is null or state_row.id is null or reporter_type.id is null
        or rto.state_id <> state_row.id
        or not exists (
          select 1 from public.reporter_designations
          where id = target_designation and is_active
        ) then
      raise exception 'Application location or reporter designation is no longer active'
        using errcode = '23514';
    end if;
    update public.reporter_applications
    set reporter_designation_id = target_designation
    where id = application_row.id;
    insert into public.reporter_code_counters(rto_office_id, reporter_type_id)
    values (rto.id, reporter_type.id)
    on conflict do nothing;
    update public.reporter_code_counters
    set next_number = next_number + 1
    where rto_office_id = rto.id and reporter_type_id = reporter_type.id
    returning next_number - 1 into issued_number;
    if issued_number > 9999 then
      raise exception 'Reporter ID sequence is exhausted for this RTO and reporter type'
        using errcode = '22003';
    end if;
    new_code := lower(
      state_row.state_code || rto.rto_code || '-' || reporter_type.type_code || '-'
      || lpad(issued_number::text, 4, '0')
    );
    insert into public.reporter_profiles(user_id, reporter_code)
    values (application_row.user_id, new_code)
    on conflict (user_id) do nothing;
    if not exists (
      select 1 from public.reporter_assignments
      where user_id = application_row.user_id and effective_to is null
    ) then
      insert into public.reporter_assignments(
        user_id, rto_office_id, reporter_type_id, reporter_designation_id, assigned_by
      ) values (
        application_row.user_id, rto.id, reporter_type.id, target_designation, actor
      );
    end if;
  end if;

  update public.reporter_applications
  set status = decision,
      review_note = trim(coalesce(note, '')),
      review_requests = case when decision = 'needs_information' then requested_fields else '[]'::jsonb end,
      reviewed_by = actor,
      reviewed_at = now(),
      company_signer_name = case when decision = 'approved' then trim(signer_name) else null end,
      company_signer_designation = case when decision = 'approved' then expected_designation else null end,
      company_signature_accepted = decision = 'approved' and coalesce(signature_accepted, false),
      company_signed_at = case when decision = 'approved' then now() else null end,
      company_signature_statement = case when decision = 'approved'
        then 'Authorized approver attests to this application decision; this record is not a cryptographic signature.'
        else null end
  where id = target_application;
end;
$$;

commit;
