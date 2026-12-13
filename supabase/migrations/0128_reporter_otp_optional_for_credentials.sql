begin;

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
  job_agreement_accepted boolean;
  job_agreement_version_value text;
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
  job_agreement_accepted := public.chowk_reporter_staff_role_agreement_is_accepted(target_user);
  select agreement.agreement_version into job_agreement_version_value
  from public.staff_role_agreement_acceptances agreement
  join public.staff_role_agreement_versions version
    on version.id = agreement.agreement_version_id
   and version.role = 'reporter'
   and version.status = 'published'
   and version.sha256 = agreement.agreement_sha256
  where agreement.user_id = target_user
    and agreement.role = 'reporter'
  order by version.published_at desc, agreement.accepted_at desc
  limit 1;

  if person.role = 'subscriber' and not approved_application then
    raise exception 'Only an approved reporter applicant can receive onboarding credentials' using errcode = '23514';
  end if;
  if credential_kind not in ('id_card', 'authority_letter') then
    raise exception 'Select a valid credential type' using errcode = '22023';
  end if;
  if approved_application and not job_agreement_accepted then
    raise exception 'The reporter must accept the current Reporter job agreement before credentials are issued'
      using errcode = '23514';
  end if;
  if credential_kind = 'authority_letter'
      and person.role <> 'reporter' and not approved_application then
    raise exception 'Authority letters are only issued to approved reporter applicants' using errcode = '23514';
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
    case when credential_kind = 'authority_letter' then job_agreement_version_value end
  ) returning id into issued_id;
  return issued_id;
end;
$$;
revoke all on function public.chowk_admin_issue_credential(uuid, text, date, date, text, text, text)
  from public, anon;
grant execute on function public.chowk_admin_issue_credential(uuid, text, date, date, text, text, text)
  to authenticated;

create or replace function public.chowk_reporter_acknowledge_credential(
  target_credential bigint,
  typed_name text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  credential public.staff_credentials%rowtype;
  person public.profiles%rowtype;
  reporter_role public.staff_role_definitions%rowtype;
  activated_applications integer;
begin
  select * into credential
  from public.staff_credentials
  where id = target_credential
  for update;
  if not found then
    raise exception 'Credential not found for this account' using errcode = 'P0002';
  end if;
  select * into person from public.profiles where id = (select auth.uid()) for update;
  if person.id is null or credential.subject_user_id_snapshot is distinct from person.id then
    raise exception 'Credential not found for this account' using errcode = '42501';
  end if;
  if credential.credential_type <> 'authority_letter' or credential.status <> 'pending_acceptance' then
    raise exception 'Only a pending authority letter can be acknowledged' using errcode = '23514';
  end if;
  if lower(trim(coalesce(typed_name, ''))) <> lower(trim(person.full_name)) then
    raise exception 'Type your account name exactly to acknowledge this letter' using errcode = '22023';
  end if;
  if credential.valid_until < current_date or credential.valid_from > current_date then
    raise exception 'This authority letter is outside its validity period' using errcode = '23514';
  end if;
  if not public.chowk_reporter_staff_role_agreement_is_accepted(person.id) then
    raise exception 'Accept the current published Reporter job agreement before acknowledging this authority letter'
      using errcode = '23514';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('chowk_staff_role_agreement_publish')::bigint
  );
  select * into reporter_role
  from public.staff_role_definitions
  where role_key = 'reporter' and is_active
  for share;
  if not found or not exists (
    select 1 from public.reporter_profiles where user_id = person.id
  ) or not exists (
    select 1 from public.reporter_assignments
    where user_id = person.id and effective_to is null
  ) then
    raise exception 'An active reporter profile and current assignment are required'
      using errcode = '23514';
  end if;

  update public.staff_credentials
  set status = 'superseded'
  where subject_user_id_snapshot = person.id
    and credential_type = 'authority_letter'
    and status = 'active';
  update public.staff_credentials
  set status = 'active', acknowledged_name = trim(typed_name), acknowledged_at = now()
  where id = target_credential;
  update public.reporter_applications
  set status = 'active'
  where user_id = person.id and status = 'approved';
  get diagnostics activated_applications = row_count;
  if activated_applications = 0 and not exists (
    select 1 from public.reporter_applications
    where user_id = person.id and status = 'active'
  ) then
    raise exception 'An approved reporter application is required to activate Reporter access'
      using errcode = '23514';
  end if;

  if not exists (
    select 1 from public.staff_role_assignments assignment
    where assignment.user_id = person.id
      and assignment.role_key_snapshot = 'reporter'
      and assignment.status = 'active'
  ) then
    if exists (
      select 1 from public.staff_role_assignments assignment
      where assignment.user_id = person.id
        and assignment.status in ('pending', 'active')
    ) then
      raise exception 'This account already has an active newsroom role assignment'
        using errcode = '23514';
    end if;
    insert into public.staff_role_assignments(
      user_id, staff_role_id, role_key_snapshot, display_name_snapshot,
      status, duties_snapshot, starts_at
    ) values (
      person.id, reporter_role.id, reporter_role.role_key, reporter_role.display_name,
      'active', reporter_role.duties, now()
    );
  end if;
end;
$$;
revoke all on function public.chowk_reporter_acknowledge_credential(bigint, text)
  from public, anon;
grant execute on function public.chowk_reporter_acknowledge_credential(bigint, text)
  to authenticated;

create or replace function public.chowk_user_has_active_reporter_assignment(target_user uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.profiles profile
    join public.reporter_profiles reporter on reporter.user_id = profile.id
    join public.reporter_applications application
      on application.user_id = profile.id and application.status = 'active'
    join public.reporter_assignments reporter_assignment
      on reporter_assignment.user_id = profile.id and reporter_assignment.effective_to is null
    join public.staff_role_assignments role_assignment
      on role_assignment.user_id = profile.id
     and role_assignment.role_key_snapshot = 'reporter'
     and role_assignment.status = 'active'
    join public.staff_role_definitions role_definition
      on role_definition.id = role_assignment.staff_role_id
     and role_definition.role_key = 'reporter'
     and role_definition.is_active
    join public.rto_offices rto on rto.id = reporter_assignment.rto_office_id
    join public.states state_row on state_row.id = rto.state_id
    join public.reporter_positions reporter_position
      on reporter_position.id = reporter_assignment.reporter_position_id
    join public.staff_credentials authority
      on authority.subject_user_id_snapshot = profile.id
     and authority.credential_type = 'authority_letter'
     and authority.status = 'active'
     and authority.acknowledged_at is not null
     and authority.valid_from <= current_date
     and authority.valid_until >= current_date
    where profile.id = target_user
      and profile.role = 'subscriber'
      and public.chowk_reporter_staff_role_agreement_is_accepted(profile.id)
      and reporter.reporter_code = authority.reporter_code_snapshot
      and state_row.state_code = authority.scope_snapshot->>'state_code'
      and rto.rto_code = authority.scope_snapshot->>'rto_code'
      and reporter_position.position_code = coalesce(
        authority.scope_snapshot->>'reporter_position_code',
        authority.scope_snapshot->>'reporter_type_code',
        authority.scope_snapshot->>'reporter_designation_code'
      )
  );
$$;
revoke all on function public.chowk_user_has_active_reporter_assignment(uuid)
  from public, anon, authenticated;

create or replace function public.chowk_validate_reporter_authority_activation()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.credential_type = 'authority_letter'
      and new.role_snapshot = 'reporter'
      and old.status = 'pending_acceptance'
      and new.status = 'active' then
    if new.acknowledged_at is null
        or new.acknowledged_name is null
        or not public.chowk_reporter_staff_role_agreement_is_accepted(new.subject_user_id_snapshot)
        or not exists (
          select 1
          from public.reporter_applications application
          where application.user_id = new.subject_user_id_snapshot
            and application.status in ('approved', 'active')
        )
        or not exists (
          select 1
          from public.reporter_profiles reporter
          join public.reporter_assignments assignment
            on assignment.user_id = reporter.user_id
           and assignment.effective_to is null
          join public.rto_offices rto on rto.id = assignment.rto_office_id
          join public.states state_row on state_row.id = rto.state_id
          join public.reporter_positions reporter_position
            on reporter_position.id = assignment.reporter_position_id
          where reporter.user_id = new.subject_user_id_snapshot
            and reporter.reporter_code = new.reporter_code_snapshot
            and state_row.state_code = new.scope_snapshot->>'state_code'
            and rto.rto_code = new.scope_snapshot->>'rto_code'
            and reporter_position.position_code = new.scope_snapshot->>'reporter_position_code'
        ) then
      raise exception 'Current agreement and matching reporter assignment are required to activate this authority'
        using errcode = '23514';
    end if;
  end if;
  return new;
end;
$$;
revoke all on function public.chowk_validate_reporter_authority_activation()
  from public, anon, authenticated;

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
  reporter_ready boolean := false;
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
      elsif credential.role_snapshot = 'reporter' then
        if profile_role not in ('subscriber', 'reporter') then
          display_status := 'inactive';
        elsif not exists (
          select 1
          from public.reporter_applications application
          where application.user_id = credential.subject_user_id_snapshot
            and application.status in ('approved', 'active')
        ) then
          display_status := 'inactive';
        elsif not public.chowk_reporter_staff_role_agreement_is_accepted(
          credential.subject_user_id_snapshot
        ) then
          display_status := 'inactive';
        else
          select exists (
            select 1
            from public.reporter_profiles reporter
            join public.reporter_assignments assignment
              on assignment.user_id = reporter.user_id
             and assignment.effective_to is null
            where reporter.user_id = credential.subject_user_id_snapshot
          ) into reporter_ready;
          if not reporter_ready then
            display_status := 'inactive';
          elsif credential.status = 'pending_acceptance'
              and credential.credential_type = 'authority_letter' then
            display_status := 'pending_acceptance';
          elsif credential.credential_type = 'id_card' then
            if (
              (
                profile_role = 'subscriber'
                and public.chowk_user_has_active_reporter_assignment(
                  credential.subject_user_id_snapshot
                )
              ) or (
                profile_role = 'reporter'
                and exists (
                  select 1
                  from public.staff_credentials active_authority
                  where active_authority.subject_user_id_snapshot = credential.subject_user_id_snapshot
                    and active_authority.credential_type = 'authority_letter'
                    and active_authority.status = 'active'
                    and active_authority.acknowledged_at is not null
                    and active_authority.valid_from <= current_date
                    and active_authority.valid_until >= current_date
                )
              )
            ) then
              display_status := 'active';
            else
              display_status := 'pending_acceptance';
            end if;
          elsif credential.credential_type = 'authority_letter'
              and credential.status = 'active'
              and (
                credential.acknowledged_at is null
                or profile_role = 'subscriber'
                  and not public.chowk_user_has_active_reporter_assignment(
                    credential.subject_user_id_snapshot
                  )
              ) then
            display_status := 'inactive';
          end if;
        end if;

        if display_status in ('active', 'pending_acceptance')
            and not exists (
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
        end if;
      elsif profile_role is distinct from credential.role_snapshot then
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
revoke all on function public.chowk_verify_staff_credential(text)
  from public, authenticated;
grant execute on function public.chowk_verify_staff_credential(text) to anon;

commit;
