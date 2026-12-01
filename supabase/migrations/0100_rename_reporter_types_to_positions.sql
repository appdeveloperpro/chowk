begin;

drop function if exists public.chowk_admin_update_approved_reporter_type(bigint, bigint);
drop function if exists public.chowk_admin_assign_reporter(uuid, bigint, bigint);
drop function if exists public.chowk_admin_review_reporter_application_scoped(
  bigint, text, text, text, text, boolean, jsonb, bigint
);
drop function if exists public.chowk_submit_reporter_application(
  bigint, bigint, bigint, text, text, text, text, boolean
);
drop function if exists public.chowk_submit_reporter_application_with_private_details(
  bigint, bigint, bigint, text, text, text, text, boolean, text, text, jsonb, jsonb
);

alter table public.reporter_types rename to reporter_positions;
alter table public.reporter_positions rename column type_code to position_code;
alter table public.reporter_applications rename column reporter_type_id to reporter_position_id;
alter table public.reporter_assignments rename column reporter_type_id to reporter_position_id;
alter table public.reporter_code_counters rename to reporter_position_code_counters;
alter table public.reporter_position_code_counters
  rename column reporter_type_id to reporter_position_id;

do $$
declare
  identity_sequence text;
begin
  select pg_catalog.pg_get_serial_sequence('public.reporter_positions', 'id')
  into identity_sequence;
  if identity_sequence is not null then
    execute pg_catalog.format(
      'alter sequence %s rename to reporter_positions_id_seq',
      identity_sequence
    );
  end if;
end;
$$;

alter table public.reporter_positions
  rename constraint reporter_types_type_code_format to reporter_positions_position_code_format;
alter index if exists public.reporter_types_type_code_idx
  rename to reporter_positions_position_code_idx;
alter table public.reporter_applications
  rename constraint reporter_applications_reporter_type_id_fkey
  to reporter_applications_reporter_position_id_fkey;
alter table public.reporter_assignments
  rename constraint reporter_assignments_reporter_type_id_fkey
  to reporter_assignments_reporter_position_id_fkey;
alter table public.reporter_position_code_counters
  rename constraint reporter_code_counters_pkey
  to reporter_position_code_counters_pkey;
alter table public.reporter_position_code_counters
  rename constraint reporter_code_counters_reporter_type_id_fkey
  to reporter_position_code_counters_reporter_position_id_fkey;

drop policy if exists "Active reporter types are public" on public.reporter_positions;
create policy "Active reporter positions are public"
  on public.reporter_positions for select to anon, authenticated
  using (is_active);
drop policy if exists "Admins manage reporter types" on public.reporter_positions;
create policy "Admins manage reporter positions"
  on public.reporter_positions for all to authenticated
  using ((select public.chowk_has_any_role(array['admin', 'super_admin'])))
  with check ((select public.chowk_has_any_role(array['admin', 'super_admin'])));

drop policy if exists "Admins manage reporter code counters"
  on public.reporter_position_code_counters;
create policy "Admins manage reporter position code counters"
  on public.reporter_position_code_counters for all to authenticated
  using ((select public.chowk_has_any_role(array['admin', 'super_admin'])))
  with check ((select public.chowk_has_any_role(array['admin', 'super_admin'])));

drop trigger if exists chowk_reporter_types_set_updated_at on public.reporter_positions;
create trigger chowk_reporter_positions_set_updated_at
  before update on public.reporter_positions
  for each row execute function public.chowk_set_updated_at();
drop trigger if exists chowk_reporter_types_audit on public.reporter_positions;
create trigger chowk_reporter_positions_audit
  after insert or update or delete on public.reporter_positions
  for each row execute function public.chowk_audit_row();

drop trigger if exists chowk_reporter_type_code_immutable on public.reporter_positions;
drop trigger if exists chowk_reporter_type_no_delete on public.reporter_positions;
drop function if exists public.chowk_guard_reporter_type_identity();

create or replace function public.chowk_guard_reporter_position_identity()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'Reporter positions cannot be deleted; deactivate positions that are no longer used'
      using errcode = '23514';
  end if;
  if new.position_code is distinct from old.position_code then
    raise exception 'A reporter position code cannot be changed because it is embedded in Reporter IDs'
      using errcode = '23514';
  end if;
  return new;
end;
$$;

create trigger chowk_reporter_position_code_immutable
  before update of position_code on public.reporter_positions
  for each row execute function public.chowk_guard_reporter_position_identity();
create trigger chowk_reporter_position_no_delete
  before delete on public.reporter_positions
  for each row execute function public.chowk_guard_reporter_position_identity();
revoke all on function public.chowk_guard_reporter_position_identity()
  from public, anon, authenticated;

create or replace function public.chowk_admin_review_reporter_application_scoped(
  target_application bigint,
  decision text,
  note text,
  signer_name text,
  signer_designation text,
  signature_accepted boolean,
  requested_fields jsonb,
  target_reporter_position bigint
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
  reporter_position public.reporter_positions%rowtype;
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
  if decision <> 'approved' and target_reporter_position is not null then
    raise exception 'Only an application approval may assign a reporter position'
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
        or target_reporter_position is null then
      raise exception 'Approver attestation and reporter position are required'
        using errcode = '22023';
    end if;
    select * into rto
    from public.rto_offices
    where id = application_row.rto_office_id and is_active;
    select * into state_row
    from public.states
    where id = application_row.state_id and is_active;
    select * into reporter_position
    from public.reporter_positions
    where id = target_reporter_position and is_active
    for share;
    if rto.id is null or state_row.id is null or reporter_position.id is null
        or rto.state_id <> state_row.id then
      raise exception 'Application location or reporter position is no longer active'
        using errcode = '23514';
    end if;

    update public.reporter_applications
    set reporter_position_id = reporter_position.id
    where id = application_row.id;

    insert into public.reporter_position_code_counters(rto_office_id, reporter_position_id)
    values (rto.id, reporter_position.id)
    on conflict do nothing;
    update public.reporter_position_code_counters
    set next_number = next_number + 1
    where rto_office_id = rto.id
      and reporter_position_id = reporter_position.id
    returning next_number - 1 into issued_number;
    loop
      if issued_number is null or issued_number > 9999 then
        raise exception 'Reporter ID sequence is exhausted for this RTO and reporter position'
          using errcode = '22003';
      end if;
      new_code := lower(
        state_row.state_code || rto.rto_code || '-' || reporter_position.position_code || '-'
        || lpad(issued_number::text, 4, '0')
      );
      perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(new_code)::bigint);
      exit when not exists (
        select 1
        from public.reporter_profiles existing
        where existing.reporter_code = new_code
      );
      update public.reporter_position_code_counters
      set next_number = next_number + 1
      where rto_office_id = rto.id
        and reporter_position_id = reporter_position.id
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
        user_id, rto_office_id, reporter_position_id, assigned_by
      )
      values (
        application_row.user_id, rto.id, reporter_position.id, actor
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

create or replace function public.chowk_admin_update_approved_reporter_position(
  target_application bigint,
  target_reporter_position bigint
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
  reporter_position public.reporter_positions%rowtype;
  state_row public.states%rowtype;
  rto public.rto_offices%rowtype;
  position_changed boolean;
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
    raise exception 'Reporter position is locked after a service agreement or credential is issued'
      using errcode = '23514';
  end if;

  select * into profile_row
  from public.profiles
  where id = application_row.user_id
  for update;
  if not found or profile_row.role <> 'subscriber' then
    raise exception 'Reporter position can only be edited while the applicant still has subscriber access'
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

  select * into reporter_position
  from public.reporter_positions
  where id = target_reporter_position and is_active
  for share;
  if not found then
    raise exception 'Choose an active reporter position'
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

  position_changed := application_row.reporter_position_id is distinct from reporter_position.id
    or assignment_row.reporter_position_id is distinct from reporter_position.id;
  if position_changed then
    insert into public.reporter_position_code_counters(rto_office_id, reporter_position_id)
    values (rto.id, reporter_position.id)
    on conflict do nothing;
    update public.reporter_position_code_counters
    set next_number = next_number + 1
    where rto_office_id = rto.id
      and reporter_position_id = reporter_position.id
    returning next_number - 1 into issued_number;
    loop
      if issued_number is null or issued_number > 9999 then
        raise exception 'Reporter ID sequence is exhausted for this RTO and reporter position'
          using errcode = '22003';
      end if;
      new_code := lower(
        state_row.state_code || rto.rto_code || '-' || reporter_position.position_code || '-'
        || lpad(issued_number::text, 4, '0')
      );
      perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(new_code)::bigint);
      exit when not exists (
        select 1 from public.reporter_profiles existing
        where existing.reporter_code = new_code
          and existing.user_id <> application_row.user_id
      );
      update public.reporter_position_code_counters
      set next_number = next_number + 1
      where rto_office_id = rto.id
        and reporter_position_id = reporter_position.id
      returning next_number - 1 into issued_number;
    end loop;
  end if;

  update public.reporter_applications
  set reporter_position_id = reporter_position.id
  where id = application_row.id;

  if assignment_row.reporter_position_id is distinct from reporter_position.id then
    update public.reporter_assignments
    set effective_to = clock_timestamp()
    where id = assignment_row.id;
    insert into public.reporter_assignments(
      user_id, rto_office_id, reporter_position_id, effective_from, assigned_by
    )
    values (
      assignment_row.user_id, assignment_row.rto_office_id,
      reporter_position.id, clock_timestamp(), actor
    );
  end if;

  if position_changed then
    update public.reporter_profiles
    set reporter_code = new_code
    where user_id = application_row.user_id;
  end if;
end;
$$;

create or replace function public.chowk_admin_assign_reporter_position(
  target_user uuid,
  target_rto bigint,
  target_position bigint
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
  reporter_position public.reporter_positions%rowtype;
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
  select * into reporter_position
  from public.reporter_positions
  where id = target_position and is_active;
  if rto.id is null or state_row.id is null or reporter_position.id is null then
    raise exception 'Select an active state, RTO and reporter position' using errcode = '22023';
  end if;

  select * into current_assignment
  from public.reporter_assignments
  where user_id = target_user and effective_to is null
  order by effective_from desc
  limit 1
  for update;
  if found and current_assignment.reporter_position_id <> reporter_position.id then
    raise exception 'Reporter position cannot be changed through location reassignment'
      using errcode = '23514';
  end if;

  select reporter_code into current_code
  from public.reporter_profiles
  where user_id = target_user
  for update;
  if current_code is null then
    insert into public.reporter_position_code_counters(rto_office_id, reporter_position_id)
    values (rto.id, reporter_position.id)
    on conflict do nothing;
    update public.reporter_position_code_counters
    set next_number = next_number + 1
    where rto_office_id = rto.id
      and reporter_position_id = reporter_position.id
    returning next_number - 1 into sequence_number;
    loop
      if sequence_number is null or sequence_number > 9999 then
        raise exception 'Reporter ID sequence is exhausted for this RTO and reporter position'
          using errcode = '22003';
      end if;
      generated_code := lower(
        state_row.state_code || rto.rto_code || '-' || reporter_position.position_code || '-'
        || lpad(sequence_number::text, 4, '0')
      );
      perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(generated_code)::bigint);
      exit when not exists (
        select 1 from public.reporter_profiles
        where reporter_code = generated_code
      );
      update public.reporter_position_code_counters
      set next_number = next_number + 1
      where rto_office_id = rto.id
        and reporter_position_id = reporter_position.id
      returning next_number - 1 into sequence_number;
    end loop;
    insert into public.reporter_profiles(user_id, reporter_code)
    values (target_user, generated_code);
  end if;

  update public.reporter_assignments
  set effective_to = clock_timestamp()
  where user_id = target_user and effective_to is null;
  insert into public.reporter_assignments(
    user_id, rto_office_id, reporter_position_id, assigned_by
  )
  values (target_user, rto.id, reporter_position.id, actor);
end;
$$;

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
  if position('{{reporter.position}}' in agreement_row.template_content) = 0 then
    raise exception 'Add {{reporter.position}} to the service agreement so the reporter position is included'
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
    '\{\{(agreement\.(date|record_retention_period|record_production_deadline|payment_deadline|payment_cycle|legal_cost_reimbursement_deadline|reporter_liability_clause|story_exclusivity_period|term_period|termination_notice_period|company_liability_lookback_period|arbitrator_appointment_method|arbitration_language|controlling_language|fee_terms|insurance_terms)|company\.(entity_type|legal_name|official_email|official_phone|registered_address|registration_number|trade_name|website_url)|reporter\.(city|coverage_area|designation|district|email|full_name|phone|reporter_code|rto|state|position|type|father_first_name|father_last_name|permanent_address|permanent_address_line1|permanent_address_line2|permanent_address_city|permanent_address_district|permanent_address_state|permanent_address_postal_code|date_of_birth|mobile_number))\}\}',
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
    'reporter_position', reporter_position.name,
    'location_name', coalesce(location.name, nullif(office.city_name, ''), 'Unassigned')
  ) order by profile.full_name, reporter.reporter_code), '[]'::jsonb)
  into reporter_total, reporter_rows
  from public.reporter_profiles reporter
  join public.profiles profile on profile.id = reporter.user_id
  join public.reporter_assignments assignment
    on assignment.user_id = reporter.user_id and assignment.effective_to is null
  join public.rto_offices office on office.id = assignment.rto_office_id
  left join public.locations location on location.id = office.location_id
  left join public.reporter_positions reporter_position on reporter_position.id = assignment.reporter_position_id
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

create or replace function public.chowk_admin_issue_credential(
  target_user uuid,
  credential_kind text,
  start_date date,
  end_date date,
  signer_name text default '',
  signer_designation text default '',
  signer_address text default ''
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := (select auth.uid());
  person public.profiles%rowtype;
  reporter_code_value text;
  assignment public.reporter_assignments%rowtype;
  signer public.profiles%rowtype;
  reference_value text;
  token_value text;
  credential_status text;
  issued_id bigint;
  snapshot_scope jsonb;
  approved_application boolean;
  service_agreement_accepted boolean;
  service_agreement_version_value text;
begin
  if actor is null or not (select public.chowk_has_any_role(array['admin', 'super_admin'])) then
    raise exception 'Admin access required' using errcode = '42501';
  end if;
  select * into person from public.profiles where id = target_user;
  if person.id is null or person.role not in ('reporter', 'editor', 'moderator', 'subscriber') then
    raise exception 'Credentials require an eligible newsroom staff member' using errcode = '23514';
  end if;
  select exists (
    select 1 from public.reporter_applications
    where user_id = target_user and status in ('approved', 'active')
  ) into approved_application;
  select exists (
    select 1
    from public.reporter_applications application
    join public.reporter_service_agreement_versions agreement
      on agreement.status = 'published'
     and agreement.version = application.service_agreement_version
     and agreement.sha256 = application.service_agreement_sha256
    where application.user_id = target_user and application.status in ('approved', 'active')
      and application.service_agreement_accepted_at is not null
  ) into service_agreement_accepted;
  select service_agreement_version into service_agreement_version_value
  from public.reporter_applications
  where user_id = target_user and status in ('approved', 'active');
  if person.role = 'subscriber' and not approved_application then
    raise exception 'Only an approved reporter applicant can receive onboarding credentials' using errcode = '23514';
  end if;
  if credential_kind not in ('id_card', 'authority_letter') then
    raise exception 'Select a valid credential type' using errcode = '22023';
  end if;
  if credential_kind = 'id_card' and approved_application and not service_agreement_accepted then
    raise exception 'The reporter must accept the current service agreement before an ID card is issued' using errcode = '23514';
  end if;
  if credential_kind = 'authority_letter'
      and person.role <> 'reporter' and not approved_application then
    raise exception 'Authority letters are only issued to approved reporter applicants' using errcode = '23514';
  end if;
  if credential_kind = 'authority_letter' and approved_application and not service_agreement_accepted then
    raise exception 'The reporter must accept the current service agreement before an authority letter is issued' using errcode = '23514';
  end if;
  if start_date is null or end_date is null or end_date < start_date or end_date > start_date + 366 then
    raise exception 'Credential validity must be a valid period of no more than one year' using errcode = '22023';
  end if;
  if start_date < current_date then raise exception 'Credential start date cannot be in the past' using errcode = '22023'; end if;
  if credential_kind = 'id_card' and start_date <> current_date then
    raise exception 'ID cards must be effective from today' using errcode = '22023';
  end if;
  if credential_kind = 'authority_letter' and (
    length(trim(coalesce(signer_name, ''))) < 2 or length(trim(coalesce(signer_designation, ''))) < 2
    or length(trim(coalesce(signer_address, ''))) < 5
  ) then raise exception 'Authority letter signer name, designation and return address are required' using errcode = '22023'; end if;
  select reporter_code into reporter_code_value from public.reporter_profiles where user_id = target_user;
  select * into assignment from public.reporter_assignments
  where user_id = target_user and effective_to is null order by effective_from desc limit 1;
  if (person.role = 'reporter' or approved_application)
      and (assignment.id is null or reporter_code_value is null) then
    raise exception 'A reporter ID and current reporter assignment are required before issuing credentials' using errcode = '23514';
  end if;
  select * into signer from public.profiles where id = actor;
  snapshot_scope := case when assignment.id is not null then (
    select jsonb_build_object(
      'state_name', s.state_name, 'state_code', s.state_code,
      'rto_code', r.rto_code, 'city_name', r.city_name,
      'reporter_position', t.name, 'reporter_position_code', t.position_code
    )
    from public.rto_offices r join public.states s on s.id = r.state_id
    join public.reporter_positions t on t.id = assignment.reporter_position_id
    where r.id = assignment.rto_office_id
  ) else coalesce((
    select jsonb_build_object(
      'coverage_location_id', location.id, 'coverage_name', location.name,
      'coverage_location_type', location.location_type, 'include_descendants', coverage.include_descendants
    )
    from public.user_coverage_assignments coverage
    join public.locations location on location.id = coalesce(
      coverage.region_id, coverage.zone_id, coverage.district_id, coverage.city_id, coverage.coverage_area_id
    )
    where coverage.user_id = target_user and coverage.valid_to is null
    order by coverage.valid_from desc limit 1
  ), '{}'::jsonb) end;
  reference_value := upper(case when credential_kind = 'id_card' then 'CH-ID-' else 'CH-AUTH-' end)
    || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12));
  token_value := md5(gen_random_uuid()::text) || md5(gen_random_uuid()::text);
  credential_status := case when credential_kind = 'id_card' then 'active' else 'pending_acceptance' end;
  update public.staff_credentials set status = 'superseded'
  where subject_user_id_snapshot = target_user and credential_type = credential_kind
    and (status = 'pending_acceptance' or (credential_kind = 'id_card' and status = 'active'));
  insert into public.staff_credentials(
    user_id, subject_user_id_snapshot, credential_type, reference_code, verification_token, status,
    name_snapshot, role_snapshot, reporter_code_snapshot, scope_snapshot,
    issued_by, issued_by_name_snapshot, issued_by_role_snapshot,
    valid_from, valid_until, authorized_signer_name, authorized_signer_designation, return_address,
    service_agreement_version_snapshot
  ) values (
    target_user, target_user, credential_kind, reference_value, token_value, credential_status,
    person.full_name, case when approved_application then 'reporter' else person.role end,
    reporter_code_value, snapshot_scope,
    actor, signer.full_name, signer.role, start_date, end_date,
    nullif(trim(signer_name), ''), nullif(trim(signer_designation), ''), nullif(trim(signer_address), ''),
    case when credential_kind = 'authority_letter' then service_agreement_version_value end
  ) returning id into issued_id;
  return issued_id;
end;
$$;

create or replace function public.chowk_verify_staff_credential(verification_code text)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  credential public.staff_credentials%rowtype;
  display_status text;
  profile_role text;
begin
  if verification_code !~ '^[a-f0-9]{64}$' then
    raise exception 'Invalid verification code' using errcode = '22023';
  end if;
  select * into credential
  from public.staff_credentials
  where verification_token = verification_code;
  if not found then return null; end if;

  display_status := credential.status;
  if credential.status in ('active', 'pending_acceptance') then
    if credential.valid_until < current_date then
      display_status := 'expired';
    elsif credential.valid_from > current_date then
      display_status := 'not_yet_valid';
    else
      select role into profile_role
      from public.profiles
      where id = credential.subject_user_id_snapshot;

      if profile_role is null then
        display_status := 'inactive';
      elsif credential.role_snapshot = 'reporter'
          and profile_role = 'subscriber'
          and exists (
            select 1
            from public.reporter_applications application
            where application.user_id = credential.subject_user_id_snapshot
              and application.status = 'approved'
          )
          and (
            credential.credential_type = 'id_card'
            or (
              credential.credential_type = 'authority_letter'
              and credential.status = 'pending_acceptance'
            )
          ) then
        display_status := 'pending_acceptance';
      elsif profile_role is distinct from credential.role_snapshot then
        display_status := 'inactive';
      elsif credential.role_snapshot = 'reporter' and not exists (
        select 1
        from public.reporter_assignments assignment
        join public.rto_offices rto on rto.id = assignment.rto_office_id
        join public.states state_row on state_row.id = rto.state_id
        join public.reporter_positions reporter_position on reporter_position.id = assignment.reporter_position_id
        where assignment.user_id = credential.subject_user_id_snapshot
          and assignment.effective_to is null
          and state_row.state_code = credential.scope_snapshot->>'state_code'
          and rto.rto_code = credential.scope_snapshot->>'rto_code'
          and reporter_position.position_code = coalesce(
            credential.scope_snapshot->>'reporter_position_code',
            credential.scope_snapshot->>'reporter_type_code',
            credential.scope_snapshot->>'reporter_designation_code'
          )
      ) then
        display_status := 'inactive';
      elsif credential.role_snapshot in ('editor', 'moderator')
          and credential.scope_snapshot ? 'coverage_location_id'
          and not exists (
            select 1
            from public.user_coverage_assignments coverage
            where coverage.user_id = credential.subject_user_id_snapshot
              and coverage.valid_to is null
              and coalesce(
                coverage.region_id,
                coverage.zone_id,
                coverage.district_id,
                coverage.city_id,
                coverage.coverage_area_id
              )::text = credential.scope_snapshot->>'coverage_location_id'
          ) then
        display_status := 'inactive';
      end if;
    end if;
  end if;

  return jsonb_build_object(
    'credential_type', credential.credential_type,
    'reference_code', credential.reference_code,
    'status', display_status,
    'name', credential.name_snapshot,
    'role', credential.role_snapshot,
    'reporter_code', credential.reporter_code_snapshot,
    'scope', credential.scope_snapshot,
    'valid_from', credential.valid_from,
    'valid_until', credential.valid_until
  );
end;
$$;

create or replace function public.chowk_reporter_status()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'application', (select to_jsonb(a) || jsonb_build_object(
      'state', jsonb_build_object('id', s.id, 'state_code', s.state_code, 'state_name', s.state_name),
      'rto', jsonb_build_object('id', r.id, 'rto_code', r.rto_code, 'city_name', r.city_name),
      'reporter_position', jsonb_build_object('id', t.id, 'position_code', t.position_code, 'name', t.name),
      'reviewer_name', reviewer.full_name,
      'acceptances', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', receipt.id,
          'agreement_version', receipt.agreement_version,
          'agreement_sha256', receipt.agreement_sha256,
          'generated_document_sha256', receipt.generated_document_sha256,
          'document_storage_path', receipt.document_storage_path,
          'signer_name', receipt.signer_name,
          'acceptance_statement', receipt.acceptance_statement,
          'accepted_at', receipt.accepted_at
        ) order by receipt.accepted_at desc)
        from public.reporter_agreement_acceptances receipt where receipt.application_id = a.id
      ), '[]'::jsonb),
      'service_acceptances', coalesce((
        select jsonb_agg(jsonb_build_object(
          'agreement_version', receipt.agreement_version,
          'agreement_sha256', receipt.agreement_sha256,
          'signer_name', receipt.signer_name,
          'acceptance_statement', receipt.acceptance_statement,
          'accepted_at', receipt.accepted_at
        ) order by receipt.accepted_at desc)
        from public.reporter_service_agreement_acceptances receipt where receipt.application_id = a.id
      ), '[]'::jsonb)
    )
      from public.reporter_applications a
      left join public.states s on s.id = a.state_id
      left join public.rto_offices r on r.id = a.rto_office_id
      left join public.reporter_positions t on t.id = a.reporter_position_id
      left join public.profiles reviewer on reviewer.id = a.reviewed_by
      where a.user_id = (select auth.uid())),
    'reporter', (select jsonb_build_object(
      'reporter_code', rp.reporter_code, 'assignments', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', ra.id, 'effective_from', ra.effective_from, 'effective_to', ra.effective_to,
          'state_name', s.state_name, 'rto_code', ro.rto_code, 'city_name', ro.city_name,
          'position_name', rt.name, 'position_code', rt.position_code
        ) order by ra.effective_from desc)
        from public.reporter_assignments ra
        join public.rto_offices ro on ro.id = ra.rto_office_id
        join public.states s on s.id = ro.state_id
        join public.reporter_positions rt on rt.id = ra.reporter_position_id
        where ra.user_id = rp.user_id
      ), '[]'::jsonb))
      from public.reporter_profiles rp where rp.user_id = (select auth.uid())),
    'credentials', coalesce((select jsonb_agg(jsonb_build_object(
      'id', c.id, 'credential_type', c.credential_type, 'reference_code', c.reference_code,
      'status', c.status, 'valid_from', c.valid_from, 'valid_until', c.valid_until,
      'verification_token', c.verification_token, 'scope', c.scope_snapshot,
      'name', c.name_snapshot, 'role', c.role_snapshot, 'reporter_code', c.reporter_code_snapshot,
      'issued_at', c.issued_at, 'issued_by_name', c.issued_by_name_snapshot,
      'authorized_signer_name', c.authorized_signer_name,
      'authorized_signer_designation', c.authorized_signer_designation,
      'return_address', c.return_address, 'acknowledged_at', c.acknowledged_at,
      'service_agreement_version', c.service_agreement_version_snapshot
    ) order by c.issued_at desc)
      from public.staff_credentials c
      where c.subject_user_id_snapshot = (select auth.uid())), '[]'::jsonb)
  );
$$;

create or replace function public.chowk_reporter_options()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with recursive district_ancestors(
    district_id, id, parent_id, location_type, name, slug, is_active, path
  ) as (
    select location.id, location.id, location.parent_id, location.location_type,
           location.name, location.slug, location.is_active, array[location.id]
    from public.locations location
    where location.location_type = 'district'
    union all
    select ancestors.district_id, parent.id, parent.parent_id, parent.location_type,
           parent.name, parent.slug, parent.is_active, ancestors.path || parent.id
    from district_ancestors ancestors
    join public.locations parent on parent.id = ancestors.parent_id
    where not parent.id = any(ancestors.path)
  ),
  district_hierarchy as (
    select district_id,
           max(id) filter (where location_type = 'region') as region_id,
           max(name) filter (where location_type = 'region') as region_name,
           max(slug) filter (where location_type = 'region') as region_slug,
           max(id) filter (where location_type = 'state') as location_state_id,
           max(name) filter (where location_type = 'state') as location_state_name,
           bool_and(is_active) as hierarchy_active
    from district_ancestors
    group by district_id
  )
  select jsonb_build_object(
    'states', coalesce((
      select jsonb_agg(to_jsonb(state) order by state.state_name)
      from public.states state
      where state.is_active
        and exists (
          select 1
          from public.locations location_state
          join public.locations region
            on region.parent_id = location_state.id
           and region.location_type = 'region'
           and region.is_active
           and region.slug not like 'unassigned-region-%'
          where location_state.location_type = 'state'
            and location_state.is_active
            and lower(btrim(location_state.name)) = lower(btrim(state.state_name))
        )
    ), '[]'::jsonb),
    'regions', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', region.id,
        'state_id', state.id,
        'name', region.name
      ) order by region.name)
      from public.locations region
      join public.locations location_state
        on location_state.id = region.parent_id
       and location_state.location_type = 'state'
       and location_state.is_active
      join public.states state
        on lower(btrim(state.state_name)) = lower(btrim(location_state.name))
       and state.is_active
      where region.location_type = 'region'
        and region.is_active
        and region.slug not like 'unassigned-region-%'
    ), '[]'::jsonb),
    'rtos', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', office.id,
        'state_id', office.state_id,
        'region_id', hierarchy.region_id,
        'region_name', hierarchy.region_name,
        'district_id', district.id,
        'district_name', district.name,
        'rto_code', office.rto_code,
        'city_name', office.city_name
      ) order by district.name, office.rto_code)
      from public.rto_offices office
      join public.states state
        on state.id = office.state_id
       and state.is_active
      join public.locations district
        on district.id = office.location_id
       and district.location_type = 'district'
      join district_hierarchy hierarchy
        on hierarchy.district_id = district.id
       and hierarchy.hierarchy_active
       and hierarchy.region_id is not null
       and hierarchy.location_state_id is not null
       and hierarchy.region_name is not null
       and hierarchy.region_slug not like 'unassigned-region-%'
       and lower(btrim(hierarchy.location_state_name)) = lower(btrim(state.state_name))
      where office.is_active
        and office.location_id is not null
    ), '[]'::jsonb),
    'positions', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', reporter_position.id, 'position_code', reporter_position.position_code,
        'name', reporter_position.name, 'description', reporter_position.description
      ) order by reporter_position.name)
      from public.reporter_positions reporter_position
      where reporter_position.is_active
    ), '[]'::jsonb),
    'agreement', (
      select jsonb_build_object(
        'version', agreement.version,
        'sha256', agreement.sha256,
        'document_url', agreement.document_url
      )
      from public.reporter_agreement_versions agreement
      where agreement.status = 'published'
      limit 1
    ),
    'service_agreement', (
      select jsonb_build_object(
        'version', agreement.version,
        'sha256', agreement.sha256,
        'document_url', agreement.document_url
      )
      from public.reporter_service_agreement_versions agreement
      where agreement.status = 'published'
      limit 1
    )
  );
$$;

create or replace function public.chowk_submit_reporter_application(
  target_state bigint,
  target_rto bigint,
  target_position bigint,
  accepted_version text,
  accepted_sha256 text,
  signer_name text,
  acceptance_statement text,
  details_confirmed boolean
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  applicant uuid := (select auth.uid());
  application_id bigint;
begin
  if applicant is null then
    raise exception 'Sign in required' using errcode = '42501';
  end if;
  if not exists (
    select 1 from public.profiles
    where id = applicant and role = 'subscriber'
  ) then
    raise exception 'Only a subscriber account can submit a reporter application'
      using errcode = '42501';
  end if;
  if not coalesce(details_confirmed, false) then
    raise exception 'Confirm that your application details are accurate'
      using errcode = '22023';
  end if;
  if target_position is not null then
    raise exception 'The reporter position is assigned by the review team'
      using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.states
    where id = target_state and is_active
  ) then
    raise exception 'Select an active state' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.rto_offices
    where id = target_rto
      and state_id = target_state
      and is_active
  ) then
    raise exception 'Select an active RTO in the selected state'
      using errcode = '22023';
  end if;

  insert into public.reporter_applications (
    user_id,
    state_id,
    rto_office_id,
    reporter_position_id,
    applicant_details_confirmed,
    agreement_accepted,
    agreement_version,
    agreement_sha256,
    agreement_document_url,
    agreement_signer_name,
    agreement_acceptance_statement,
    agreement_accepted_at,
    status
  )
  values (
    applicant,
    target_state,
    target_rto,
    null,
    true,
    false,
    '',
    null,
    null,
    null,
    null,
    null,
    'pending'
  )
  on conflict (user_id) do nothing
  returning id into application_id;

  if application_id is null then
    raise exception 'An application already exists; only updates requested by an administrator can be resubmitted'
      using errcode = '23505';
  end if;

  return application_id;
end;
$$;

create or replace function public.chowk_submit_reporter_application_with_private_details(
  target_state bigint,
  target_rto bigint,
  target_position bigint,
  accepted_version text,
  accepted_sha256 text,
  signer_name text,
  acceptance_statement text,
  details_confirmed boolean,
  target_document_sha256 text,
  target_document_path text,
  private_details jsonb,
  application_documents jsonb
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  applicant uuid := (select auth.uid());
  submitted_application_id bigint;
  selected_coverage_area_id bigint;
  parsed_birth_date date;
begin
  if applicant is null then
    raise exception 'Sign in required' using errcode = '42501';
  end if;

  if jsonb_typeof(private_details) is distinct from 'object'
      or coalesce(private_details ->> 'mobile_number', '') !~ '^\+?[0-9]{7,15}$'
      or coalesce(private_details ->> 'date_of_birth', '') !~ '^\d{4}-\d{2}-\d{2}$'
      or coalesce(private_details ->> 'coverage_area_id', '') !~ '^[1-9][0-9]{0,18}$' then
    raise exception 'Enter a valid mobile number and date of birth, and choose a Coverage Area'
      using errcode = '22023';
  end if;

  begin
    parsed_birth_date := (private_details ->> 'date_of_birth')::date;
    selected_coverage_area_id := (private_details ->> 'coverage_area_id')::bigint;
  exception when others then
    raise exception 'Enter a valid date of birth and Coverage Area'
      using errcode = '22023';
  end;

  if parsed_birth_date > current_date then
    raise exception 'Date of birth cannot be in the future' using errcode = '22023';
  end if;

  if not exists (
    select 1
    from public.locations coverage_area
    join public.rto_offices office
      on office.location_id = coverage_area.parent_id
     and office.id = target_rto
     and office.state_id = target_state
     and office.is_active
    where coverage_area.id = selected_coverage_area_id
      and coverage_area.location_type = 'coverage_area'
      and coverage_area.is_active
  ) then
    raise exception 'Choose an active Coverage Area within the selected District'
      using errcode = '23514';
  end if;

  submitted_application_id :=
    public.chowk_submit_reporter_application_with_private_details_base_0051(
      target_state,
      target_rto,
      target_position,
      accepted_version,
      accepted_sha256,
      signer_name,
      acceptance_statement,
      details_confirmed,
      target_document_sha256,
      target_document_path,
      private_details,
      application_documents
    );

  update public.reporter_application_private_details
  set coverage_area_id = selected_coverage_area_id,
      mobile_number = trim(private_details ->> 'mobile_number'),
      date_of_birth = parsed_birth_date,
      updated_at = now()
  where application_id = submitted_application_id
    and user_id = applicant;

  if not found then
    raise exception 'Reporter mobile, date of birth, and Coverage Area could not be saved'
      using errcode = '23514';
  end if;

  return submitted_application_id;
end;
$$;


revoke all on function public.chowk_admin_review_reporter_application_scoped(
  bigint, text, text, text, text, boolean, jsonb, bigint
) from public, anon;
grant execute on function public.chowk_admin_review_reporter_application_scoped(
  bigint, text, text, text, text, boolean, jsonb, bigint
) to authenticated;

revoke all on function public.chowk_admin_update_approved_reporter_position(bigint, bigint)
  from public, anon;
grant execute on function public.chowk_admin_update_approved_reporter_position(bigint, bigint)
  to authenticated;

revoke all on function public.chowk_admin_assign_reporter_position(uuid, bigint, bigint)
  from public, anon;
grant execute on function public.chowk_admin_assign_reporter_position(uuid, bigint, bigint)
  to authenticated;

revoke all on function public.chowk_reporter_territory_dashboard() from public, anon;
grant execute on function public.chowk_reporter_territory_dashboard() to authenticated;

revoke all on function public.chowk_admin_publish_reporter_service_agreement(bigint)
  from public, anon;
grant execute on function public.chowk_admin_publish_reporter_service_agreement(bigint)
  to authenticated;

revoke all on function public.chowk_admin_issue_credential(uuid, text, date, date, text, text, text)
  from public, anon;
grant execute on function public.chowk_admin_issue_credential(uuid, text, date, date, text, text, text)
  to authenticated;

revoke all on function public.chowk_verify_staff_credential(text) from public, authenticated;
grant execute on function public.chowk_verify_staff_credential(text) to anon;

revoke all on function public.chowk_reporter_status() from public, anon;
grant execute on function public.chowk_reporter_status() to authenticated;

revoke all on function public.chowk_reporter_options() from public, authenticated;
grant execute on function public.chowk_reporter_options() to anon, authenticated;

revoke all on function public.chowk_submit_reporter_application(
  bigint, bigint, bigint, text, text, text, text, boolean
) from public, anon, authenticated;

revoke all on function public.chowk_submit_reporter_application_with_private_details(
  bigint, bigint, bigint, text, text, text, text, boolean, text, text, jsonb, jsonb
) from public, anon;
grant execute on function public.chowk_submit_reporter_application_with_private_details(
  bigint, bigint, bigint, text, text, text, text, boolean, text, text, jsonb, jsonb
) to authenticated;

commit;
