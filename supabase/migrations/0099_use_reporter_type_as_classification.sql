begin;

update public.reporter_applications application
set reporter_type_id = designation.reporter_type_id
from public.reporter_designations designation
where application.reporter_type_id is null
  and designation.id = application.reporter_designation_id
  and designation.reporter_type_id is not null;

do $$
begin
  if exists (
    select 1
    from public.reporter_applications
    where status in ('approved', 'active')
      and reporter_type_id is null
  ) then
    raise exception 'Cannot remove reporter designations: an approved application has no reporter type';
  end if;
end;
$$;

drop function if exists public.chowk_admin_review_reporter_application_scoped(
  bigint, text, text, text, text, boolean, jsonb, bigint, bigint
);
drop function if exists public.chowk_admin_review_reporter_application_with_designation(
  bigint, text, text, text, text, boolean, jsonb, bigint
);
drop function if exists public.chowk_admin_review_reporter_application(
  bigint, text, text, text, text, boolean, jsonb
);
drop function if exists public.chowk_admin_review_reporter_application(
  bigint, text, text, text, text, boolean
);
drop function if exists public.chowk_admin_review_reporter_application_base_0038(
  bigint, text, text, text, text, boolean, jsonb
);
drop function if exists public.chowk_admin_review_reporter_application_base_0034(
  bigint, text, text, text, text, boolean
);
drop function if exists public.chowk_admin_review_reporter_application_scoped(
  bigint, text, text, text, text, boolean, jsonb, bigint
);

create or replace function public.chowk_admin_review_reporter_application_scoped(
  target_application bigint,
  decision text,
  note text,
  signer_name text,
  signer_designation text,
  signature_accepted boolean,
  requested_fields jsonb,
  target_reporter_type bigint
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
  requested_field jsonb;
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
  for requested_field in select value from jsonb_array_elements(requested_fields)
  loop
    if jsonb_typeof(requested_field) is distinct from 'object'
        or coalesce(requested_field ->> 'field', '') not in (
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
        or coalesce(requested_field ->> 'kind', '') not in ('correction', 'reupload', 'other')
        or length(trim(coalesce(requested_field ->> 'instruction', ''))) not between 2 and 500
        or (requested_field ->> 'kind' = 'reupload' and requested_field ->> 'field' not in (
          'profile_photo', 'aadhaar_front', 'aadhaar_back', 'pan_card', 'bank_proof'
        ))
        or (requested_field ->> 'kind' = 'correction' and requested_field ->> 'field' in (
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
  if decision <> 'approved' and target_reporter_type is not null then
    raise exception 'Only an application approval may assign a reporter type'
      using errcode = '22023';
  end if;

  select * into application_row
  from public.reporter_applications
  where id = target_application
  for update;
  if not found or application_row.status not in ('pending', 'needs_information') then
    raise exception 'Only an application awaiting review can be reviewed'
      using errcode = '23514';
  end if;
  if not public.chowk_user_can_review_reporter_application(target_application) then
    raise exception 'You are not assigned to review this application location'
      using errcode = '42501';
  end if;

  select * into actor_profile
  from public.profiles
  where id = actor;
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
      order by assignment.assigned_at desc
      limit 1
    )
  end;

  if decision = 'approved' then
    if length(trim(coalesce(signer_name, ''))) < 2
        or lower(trim(signer_name)) <> lower(trim(actor_profile.full_name))
        or expected_designation is null
        or not coalesce(signature_accepted, false)
        or target_reporter_type is null then
      raise exception 'Approver attestation and reporter type are required'
        using errcode = '22023';
    end if;
    select * into rto
    from public.rto_offices
    where id = application_row.rto_office_id and is_active;
    select * into state_row
    from public.states
    where id = application_row.state_id and is_active;
    select * into reporter_type
    from public.reporter_types
    where id = target_reporter_type and is_active
    for share;
    if rto.id is null or state_row.id is null or reporter_type.id is null
        or rto.state_id <> state_row.id then
      raise exception 'Application location or reporter type is no longer active'
        using errcode = '23514';
    end if;

    update public.reporter_applications
    set reporter_type_id = reporter_type.id
    where id = application_row.id;

    insert into public.reporter_code_counters(rto_office_id, reporter_type_id)
    values (rto.id, reporter_type.id)
    on conflict do nothing;
    update public.reporter_code_counters
    set next_number = next_number + 1
    where rto_office_id = rto.id
      and reporter_type_id = reporter_type.id
    returning next_number - 1 into issued_number;
    loop
      if issued_number is null or issued_number > 9999 then
        raise exception 'Reporter ID sequence is exhausted for this RTO and reporter type'
          using errcode = '22003';
      end if;
      new_code := lower(
        state_row.state_code || rto.rto_code || '-' || reporter_type.type_code || '-'
        || lpad(issued_number::text, 4, '0')
      );
      perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(new_code)::bigint);
      exit when not exists (
        select 1
        from public.reporter_profiles existing
        where existing.reporter_code = new_code
      );
      update public.reporter_code_counters
      set next_number = next_number + 1
      where rto_office_id = rto.id
        and reporter_type_id = reporter_type.id
      returning next_number - 1 into issued_number;
    end loop;

    insert into public.reporter_profiles(user_id, reporter_code)
    values (application_row.user_id, new_code)
    on conflict (user_id) do nothing;
    if not exists (
      select 1
      from public.reporter_assignments
      where user_id = application_row.user_id and effective_to is null
    ) then
      insert into public.reporter_assignments(
        user_id, rto_office_id, reporter_type_id, assigned_by
      )
      values (
        application_row.user_id, rto.id, reporter_type.id, actor
      );
    end if;
  end if;

  update public.reporter_applications
  set status = decision,
      review_note = trim(coalesce(note, '')),
      review_requests = case
        when decision = 'needs_information' then requested_fields
        else '[]'::jsonb
      end,
      reviewed_by = actor,
      reviewed_at = now(),
      company_signer_name = case when decision = 'approved' then trim(signer_name) else null end,
      company_signer_designation = case
        when decision = 'approved' then expected_designation
        else null
      end,
      company_signature_accepted = decision = 'approved' and coalesce(signature_accepted, false),
      company_signed_at = case when decision = 'approved' then now() else null end,
      company_signature_statement = case
        when decision = 'approved' then
          'Authorized approver attests to this application decision; this record is not a cryptographic signature.'
        else null
      end
  where id = target_application;
end;
$$;

revoke all on function public.chowk_admin_review_reporter_application_scoped(
  bigint, text, text, text, text, boolean, jsonb, bigint
) from public, anon;
grant execute on function public.chowk_admin_review_reporter_application_scoped(
  bigint, text, text, text, text, boolean, jsonb, bigint
) to authenticated;

create or replace function public.chowk_admin_update_approved_reporter_type(
  target_application bigint,
  target_reporter_type bigint
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := (select auth.uid());
  application_row public.reporter_applications%rowtype;
  profile_row public.profiles%rowtype;
  reporter_profile public.reporter_profiles%rowtype;
  assignment_row public.reporter_assignments%rowtype;
  reporter_type public.reporter_types%rowtype;
  state_row public.states%rowtype;
  rto public.rto_offices%rowtype;
  type_changed boolean;
  issued_number integer;
  new_code text;
begin
  if actor is null or not (select public.chowk_has_any_role(array['admin', 'super_admin'])) then
    raise exception 'Admin access required' using errcode = '42501';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('chowk_staff_role_agreement_publish')::bigint
  );

  select * into application_row
  from public.reporter_applications
  where id = target_application
  for update;
  if not found or application_row.status <> 'approved' then
    raise exception 'Only an approved reporter application can be edited'
      using errcode = '23514';
  end if;

  if application_row.service_agreement_issue_id is not null
      or application_row.service_agreement_accepted_at is not null
      or exists (
        select 1 from public.reporter_service_agreement_issues issue
        where issue.application_id = application_row.id
      )
      or exists (
        select 1 from public.reporter_service_agreement_acceptances acceptance
        where acceptance.application_id = application_row.id
      )
      or exists (
        select 1 from public.staff_role_agreement_acceptances acceptance
        where acceptance.user_id = application_row.user_id
          and acceptance.role = 'reporter'
      )
      or exists (
        select 1 from public.staff_credentials credential
        where credential.subject_user_id_snapshot = application_row.user_id
      ) then
    raise exception 'Reporter type is locked after a service agreement or credential is issued'
      using errcode = '23514';
  end if;

  select * into profile_row
  from public.profiles
  where id = application_row.user_id
  for update;
  if not found or profile_row.role <> 'subscriber' then
    raise exception 'Reporter type can only be edited while the applicant still has subscriber access'
      using errcode = '23514';
  end if;

  select * into reporter_profile
  from public.reporter_profiles
  where user_id = application_row.user_id
  for update;
  if not found then
    raise exception 'The approved reporter does not have a Reporter ID to update'
      using errcode = '23514';
  end if;

  select * into assignment_row
  from public.reporter_assignments
  where user_id = application_row.user_id
    and effective_to is null
  order by effective_from desc
  limit 1
  for update;
  if not found then
    raise exception 'The approved reporter has no current assignment to update'
      using errcode = '23514';
  end if;

  select * into reporter_type
  from public.reporter_types
  where id = target_reporter_type and is_active
  for share;
  if not found then
    raise exception 'Choose an active reporter type'
      using errcode = '22023';
  end if;

  select * into rto
  from public.rto_offices
  where id = assignment_row.rto_office_id and is_active;
  select * into state_row
  from public.states
  where id = rto.state_id and is_active;
  if state_row.id is null or rto.id is null then
    raise exception 'The reporter assignment location is no longer active'
      using errcode = '23514';
  end if;

  type_changed := application_row.reporter_type_id is distinct from reporter_type.id
    or assignment_row.reporter_type_id is distinct from reporter_type.id;
  if type_changed then
    insert into public.reporter_code_counters(rto_office_id, reporter_type_id)
    values (rto.id, reporter_type.id)
    on conflict do nothing;
    update public.reporter_code_counters
    set next_number = next_number + 1
    where rto_office_id = rto.id
      and reporter_type_id = reporter_type.id
    returning next_number - 1 into issued_number;
    loop
      if issued_number is null or issued_number > 9999 then
        raise exception 'Reporter ID sequence is exhausted for this RTO and reporter type'
          using errcode = '22003';
      end if;
      new_code := lower(
        state_row.state_code || rto.rto_code || '-' || reporter_type.type_code || '-'
        || lpad(issued_number::text, 4, '0')
      );
      perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(new_code)::bigint);
      exit when not exists (
        select 1 from public.reporter_profiles existing
        where existing.reporter_code = new_code
          and existing.user_id <> application_row.user_id
      );
      update public.reporter_code_counters
      set next_number = next_number + 1
      where rto_office_id = rto.id
        and reporter_type_id = reporter_type.id
      returning next_number - 1 into issued_number;
    end loop;
  end if;

  update public.reporter_applications
  set reporter_type_id = reporter_type.id
  where id = application_row.id;

  if assignment_row.reporter_type_id is distinct from reporter_type.id then
    update public.reporter_assignments
    set effective_to = clock_timestamp()
    where id = assignment_row.id;
    insert into public.reporter_assignments(
      user_id, rto_office_id, reporter_type_id, effective_from, assigned_by
    )
    values (
      assignment_row.user_id, assignment_row.rto_office_id,
      reporter_type.id, clock_timestamp(), actor
    );
  end if;

  if type_changed then
    update public.reporter_profiles
    set reporter_code = new_code
    where user_id = application_row.user_id;
  end if;
end;
$$;

revoke all on function public.chowk_admin_update_approved_reporter_type(bigint, bigint)
  from public, anon;
grant execute on function public.chowk_admin_update_approved_reporter_type(bigint, bigint)
  to authenticated;
drop function if exists public.chowk_admin_update_approved_reporter_classification(
  bigint, bigint, bigint
);

create or replace function public.chowk_admin_assign_reporter(
  target_user uuid,
  target_rto bigint,
  target_type bigint
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := (select auth.uid());
  person public.profiles%rowtype;
  rto public.rto_offices%rowtype;
  state_row public.states%rowtype;
  reporter_type public.reporter_types%rowtype;
  current_assignment public.reporter_assignments%rowtype;
  current_code text;
  sequence_number integer;
  generated_code text;
begin
  if actor is null or not (select public.chowk_has_any_role(array['admin', 'super_admin'])) then
    raise exception 'Admin access required' using errcode = '42501';
  end if;
  select * into person
  from public.profiles
  where id = target_user and role = 'reporter';
  if not found then
    raise exception 'Target user is not an approved reporter' using errcode = '23514';
  end if;
  select * into rto
  from public.rto_offices
  where id = target_rto and is_active;
  select * into state_row
  from public.states
  where id = rto.state_id and is_active;
  select * into reporter_type
  from public.reporter_types
  where id = target_type and is_active;
  if rto.id is null or state_row.id is null or reporter_type.id is null then
    raise exception 'Select an active state, RTO and reporter type' using errcode = '22023';
  end if;

  select * into current_assignment
  from public.reporter_assignments
  where user_id = target_user and effective_to is null
  order by effective_from desc
  limit 1
  for update;
  if found and current_assignment.reporter_type_id <> reporter_type.id then
    raise exception 'Reporter type cannot be changed through location reassignment'
      using errcode = '23514';
  end if;

  select reporter_code into current_code
  from public.reporter_profiles
  where user_id = target_user
  for update;
  if current_code is null then
    insert into public.reporter_code_counters(rto_office_id, reporter_type_id)
    values (rto.id, reporter_type.id)
    on conflict do nothing;
    update public.reporter_code_counters
    set next_number = next_number + 1
    where rto_office_id = rto.id
      and reporter_type_id = reporter_type.id
    returning next_number - 1 into sequence_number;
    loop
      if sequence_number is null or sequence_number > 9999 then
        raise exception 'Reporter ID sequence is exhausted for this RTO and reporter type'
          using errcode = '22003';
      end if;
      generated_code := lower(
        state_row.state_code || rto.rto_code || '-' || reporter_type.type_code || '-'
        || lpad(sequence_number::text, 4, '0')
      );
      perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(generated_code)::bigint);
      exit when not exists (
        select 1 from public.reporter_profiles
        where reporter_code = generated_code
      );
      update public.reporter_code_counters
      set next_number = next_number + 1
      where rto_office_id = rto.id
        and reporter_type_id = reporter_type.id
      returning next_number - 1 into sequence_number;
    end loop;
    insert into public.reporter_profiles(user_id, reporter_code)
    values (target_user, generated_code);
  end if;

  update public.reporter_assignments
  set effective_to = clock_timestamp()
  where user_id = target_user and effective_to is null;
  insert into public.reporter_assignments(
    user_id, rto_office_id, reporter_type_id, assigned_by
  )
  values (target_user, rto.id, reporter_type.id, actor);
end;
$$;

revoke all on function public.chowk_admin_assign_reporter(uuid, bigint, bigint)
  from public, anon;
grant execute on function public.chowk_admin_assign_reporter(uuid, bigint, bigint)
  to authenticated;

create or replace function public.chowk_admin_publish_reporter_service_agreement(
  target_agreement bigint
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  agreement_row public.reporter_service_agreement_versions%rowtype;
  remaining_tokens text;
begin
  if (select role from public.profiles where id = (select auth.uid())) is distinct from 'super_admin' then
    raise exception 'Only a super admin can publish agreement wording' using errcode = '42501';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('chowk_reporter_service_agreement_publish')::bigint
  );

  select * into agreement_row
  from public.reporter_service_agreement_versions
  where id = target_agreement and status in ('draft', 'published')
  for update;
  if not found then
    raise exception 'Draft service agreement not found' using errcode = 'P0002';
  end if;
  if agreement_row.template_content is null then
    raise exception 'Only personalized service-agreement templates can be published'
      using errcode = '23514';
  end if;
  if not exists (
    select 1 from public.reporter_organization_profile
    where id is true and is_verified
  ) then
    raise exception 'Verify the organization legal profile before publishing personalized service agreements'
      using errcode = '23514';
  end if;
  if length(trim(agreement_row.template_content)) < 1000
      or agreement_row.template_content ~ '\[[^]]+\]' then
    raise exception 'Replace all square-bracket terms and complete the agreement before publishing'
      using errcode = '23514';
  end if;
  if position('{{reporter.type}}' in agreement_row.template_content) = 0
      and position('{{reporter.designation}}' in agreement_row.template_content) = 0 then
    raise exception 'Add {{reporter.type}} to the service agreement so the reporter type is included'
      using errcode = '23514';
  end if;
  if exists (
    select 1
    from pg_catalog.unnest(array[
      '{{agreement.record_retention_period}}',
      '{{agreement.record_production_deadline}}',
      '{{agreement.payment_deadline}}',
      '{{agreement.payment_cycle}}',
      '{{agreement.legal_cost_reimbursement_deadline}}',
      '{{agreement.reporter_liability_clause}}',
      '{{agreement.story_exclusivity_period}}',
      '{{agreement.term_period}}',
      '{{agreement.termination_notice_period}}',
      '{{agreement.company_liability_lookback_period}}',
      '{{agreement.arbitrator_appointment_method}}',
      '{{agreement.arbitration_language}}',
      '{{agreement.controlling_language}}',
      '{{agreement.fee_terms}}',
      '{{agreement.insurance_terms}}'
    ]) as tokens(required_token)
    where pg_catalog.strpos(agreement_row.template_content, required_token) = 0
  ) then
    raise exception 'Include every required Admin-managed legal term in the agreement template before publishing'
      using errcode = '23514';
  end if;

  if not exists (
    select 1
    from public.reporter_organization_profile profile
    where profile.id is true
      and agreement_row.legal_terms_snapshot is not null
      and jsonb_typeof(agreement_row.legal_terms_snapshot) = 'object'
      and nullif(trim(agreement_row.legal_terms_snapshot ->> 'agreement.record_retention_period'), '') = profile.agreement_record_retention_period
      and nullif(trim(agreement_row.legal_terms_snapshot ->> 'agreement.record_production_deadline'), '') = profile.agreement_record_production_deadline
      and nullif(trim(agreement_row.legal_terms_snapshot ->> 'agreement.payment_deadline'), '') = profile.agreement_payment_deadline
      and nullif(trim(agreement_row.legal_terms_snapshot ->> 'agreement.payment_cycle'), '') = profile.agreement_payment_cycle
      and nullif(trim(agreement_row.legal_terms_snapshot ->> 'agreement.legal_cost_reimbursement_deadline'), '') = profile.agreement_legal_cost_reimbursement_deadline
      and nullif(trim(agreement_row.legal_terms_snapshot ->> 'agreement.reporter_liability_clause'), '') = profile.agreement_reporter_liability_clause
      and nullif(trim(agreement_row.legal_terms_snapshot ->> 'agreement.reporter_liability_summary'), '') = profile.agreement_reporter_liability_summary
      and nullif(trim(agreement_row.legal_terms_snapshot ->> 'agreement.story_exclusivity_period'), '') = profile.agreement_story_exclusivity_period
      and nullif(trim(agreement_row.legal_terms_snapshot ->> 'agreement.term_period'), '') = profile.agreement_term_period
      and nullif(trim(agreement_row.legal_terms_snapshot ->> 'agreement.termination_notice_period'), '') = profile.agreement_termination_notice_period
      and nullif(trim(agreement_row.legal_terms_snapshot ->> 'agreement.company_liability_lookback_period'), '') = profile.agreement_company_liability_lookback_period
      and nullif(trim(agreement_row.legal_terms_snapshot ->> 'agreement.arbitrator_appointment_method'), '') = profile.agreement_arbitrator_appointment_method
      and nullif(trim(agreement_row.legal_terms_snapshot ->> 'agreement.arbitration_language'), '') = profile.agreement_arbitration_language
      and nullif(trim(agreement_row.legal_terms_snapshot ->> 'agreement.controlling_language'), '') = profile.agreement_controlling_language
      and nullif(trim(agreement_row.legal_terms_snapshot ->> 'agreement.fee_terms'), '') = profile.agreement_fee_terms
      and nullif(trim(agreement_row.legal_terms_snapshot ->> 'agreement.insurance_terms'), '') = profile.agreement_insurance_terms
  ) then
    raise exception 'Complete the agreement terms and save a new template draft before publishing'
      using errcode = '23514';
  end if;

  remaining_tokens := regexp_replace(
    agreement_row.template_content,
    '\{\{(agreement\.(date|record_retention_period|record_production_deadline|payment_deadline|payment_cycle|legal_cost_reimbursement_deadline|reporter_liability_clause|story_exclusivity_period|term_period|termination_notice_period|company_liability_lookback_period|arbitrator_appointment_method|arbitration_language|controlling_language|fee_terms|insurance_terms)|company\.(entity_type|legal_name|official_email|official_phone|registered_address|registration_number|trade_name|website_url)|reporter\.(city|coverage_area|designation|district|email|full_name|phone|reporter_code|rto|state|type|father_first_name|father_last_name|permanent_address|permanent_address_line1|permanent_address_line2|permanent_address_city|permanent_address_district|permanent_address_state|permanent_address_postal_code|date_of_birth|mobile_number))\}\}',
    '',
    'g'
  );
  if remaining_tokens ~ '\{\{[^}]+\}\}' then
    raise exception 'The service agreement contains an unknown or unsupported server template field'
      using errcode = '23514';
  end if;
  update public.reporter_service_agreement_versions
  set status = 'archived'
  where status = 'published' and id <> target_agreement;
  update public.reporter_service_agreement_versions
  set status = 'published', published_by = (select auth.uid()), published_at = now()
  where id = target_agreement;
end;
$$;
revoke all on function public.chowk_admin_publish_reporter_service_agreement(bigint)
  from public, anon;
grant execute on function public.chowk_admin_publish_reporter_service_agreement(bigint)
  to authenticated;

create or replace function public.chowk_reporter_territory_dashboard()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  actor uuid := (select auth.uid());
  reporter_total bigint;
  pending_total bigint;
  needs_information_total bigint;
  reporter_rows jsonb;
  application_rows jsonb;
  scope_rows jsonb;
begin
  if actor is null
      or not (
        (select public.chowk_has_any_role(array['admin', 'super_admin']))
        or (select public.chowk_org_user_has_capability('reporters.applications.review'))
      ) then
    raise exception 'Reporter application reviewer access required' using errcode = '42501';
  end if;

  select count(*), coalesce(jsonb_agg(jsonb_build_object(
    'reporter_code', reporter.reporter_code,
    'full_name', profile.full_name,
    'email', profile.email,
    'reporter_type', reporter_type.name,
    'location_name', coalesce(location.name, nullif(office.city_name, ''), 'Unassigned')
  ) order by profile.full_name, reporter.reporter_code), '[]'::jsonb)
  into reporter_total, reporter_rows
  from public.reporter_profiles reporter
  join public.profiles profile on profile.id = reporter.user_id
  join public.reporter_assignments assignment
    on assignment.user_id = reporter.user_id and assignment.effective_to is null
  join public.rto_offices office on office.id = assignment.rto_office_id
  left join public.locations location on location.id = office.location_id
  left join public.reporter_types reporter_type on reporter_type.id = assignment.reporter_type_id
  where exists (
    select 1
    from public.reporter_applications application
    where application.user_id = reporter.user_id
      and application.status in ('approved', 'active')
      and public.chowk_user_can_review_reporter_application(application.id)
  );

  select count(*) filter (where application.status = 'pending'),
         count(*) filter (where application.status = 'needs_information')
  into pending_total, needs_information_total
  from public.reporter_applications application
  where application.status in ('pending', 'needs_information')
    and public.chowk_user_can_review_reporter_application(application.id);

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', application.id,
           'status', application.status,
           'full_name', profile.full_name,
           'email', profile.email,
           'location_name', coalesce(coverage.name, location.name, nullif(office.city_name, ''), 'Unassigned')
         ) order by application.created_at desc), '[]'::jsonb)
  into application_rows
  from (
    select visible_application.*
    from public.reporter_applications visible_application
    where visible_application.status in ('pending', 'needs_information')
      and public.chowk_user_can_review_reporter_application(visible_application.id)
    order by visible_application.created_at desc
    limit 25
  ) application
  join public.profiles profile on profile.id = application.user_id
  left join public.rto_offices office on office.id = application.rto_office_id
  left join public.locations location on location.id = office.location_id
  left join public.reporter_application_private_details details
    on details.application_id = application.id
  left join public.locations coverage on coverage.id = details.coverage_area_id;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', location.id,
    'name', location.name,
    'location_type', location.location_type
  ) order by location.location_type, location.name), '[]'::jsonb)
  into scope_rows
  from public.reporter_application_review_scopes scope
  join public.locations location
    on location.id = scope.location_id and location.is_active
  where scope.user_id = actor and scope.is_active;

  return jsonb_build_object(
    'is_admin', (select public.chowk_has_any_role(array['admin', 'super_admin'])),
    'counts', jsonb_build_object(
      'active_reporters', reporter_total,
      'pending_applications', pending_total,
      'needs_information', needs_information_total
    ),
    'scopes', coalesce(scope_rows, '[]'::jsonb),
    'reporters', coalesce(reporter_rows, '[]'::jsonb),
    'pending_applications', coalesce(application_rows, '[]'::jsonb)
  );
end;
$$;

drop trigger if exists chowk_require_designation_before_reporter_approval
  on public.reporter_applications;
drop trigger if exists chowk_guard_issued_reporter_application_designation
  on public.reporter_applications;
drop trigger if exists chowk_guard_issued_reporter_assignment_designation
  on public.reporter_assignments;
drop trigger if exists chowk_snapshot_staff_credential_designation
  on public.staff_credentials;

drop function if exists public.chowk_require_designation_before_reporter_approval();
drop function if exists public.chowk_guard_issued_reporter_designation();
drop function if exists public.chowk_snapshot_staff_credential_designation();
drop function if exists public.chowk_admin_set_reporter_designation(bigint, bigint);
drop function if exists public.chowk_admin_set_reporter_designation_for_user(uuid, bigint);

alter table public.reporter_applications
  drop column if exists reporter_designation_id;
alter table public.reporter_assignments
  drop column if exists reporter_designation_id;
drop table if exists public.reporter_designation_code_counters;
drop table if exists public.reporter_designations;

create or replace function public.chowk_guard_reporter_type_identity()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'Reporter types cannot be deleted; deactivate types that are no longer used'
      using errcode = '23514';
  end if;
  if new.type_code is distinct from old.type_code then
    raise exception 'A reporter type code cannot be changed because it is embedded in Reporter IDs'
      using errcode = '23514';
  end if;
  return new;
end;
$$;

drop trigger if exists chowk_reporter_type_code_immutable on public.reporter_types;
create trigger chowk_reporter_type_code_immutable
before update of type_code on public.reporter_types
for each row execute function public.chowk_guard_reporter_type_identity();
drop trigger if exists chowk_reporter_type_no_delete on public.reporter_types;
create trigger chowk_reporter_type_no_delete
before delete on public.reporter_types
for each row execute function public.chowk_guard_reporter_type_identity();

revoke all on function public.chowk_guard_reporter_type_identity()
  from public, anon, authenticated;

commit;
