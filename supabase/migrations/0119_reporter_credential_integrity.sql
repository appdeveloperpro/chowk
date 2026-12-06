begin;

create table if not exists public.reporter_mobile_otp_send_limits (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  last_requested_at timestamptz not null
);
alter table public.reporter_mobile_otp_send_limits enable row level security;
revoke all on public.reporter_mobile_otp_send_limits from public, anon, authenticated;

create or replace function public.chowk_reporter_reserve_mobile_otp_send()
returns timestamptz
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := (select auth.uid());
  last_request timestamptz;
  next_request timestamptz;
begin
  if actor is null then
    raise exception 'Sign in to verify your mobile number' using errcode = '42501';
  end if;
  if not exists (
    select 1
    from public.reporter_applications application
    join public.reporter_application_private_details details
      on details.application_id = application.id
     and details.user_id = application.user_id
    where application.user_id = actor
      and application.status in ('approved', 'active')
      and length(regexp_replace(coalesce(details.mobile_number, ''), '[^0-9]', '', 'g')) = 10
  ) then
    raise exception 'An approved reporter application with a valid mobile number is required'
      using errcode = '23514';
  end if;
  if not public.chowk_reporter_staff_role_agreement_is_accepted(actor) then
    raise exception 'Accept the current Reporter job agreement before requesting an SMS code'
      using errcode = '23514';
  end if;
  if public.chowk_reporter_mobile_is_verified(actor) then
    raise exception 'Your application mobile number is already verified by OTP'
      using errcode = '23514';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('reporter_mobile_otp_send:' || actor::text, 0)
  );
  select limit_row.last_requested_at
    into last_request
  from public.reporter_mobile_otp_send_limits limit_row
  where limit_row.user_id = actor
  for update;
  if last_request is not null and last_request > now() - interval '60 seconds' then
    next_request := last_request + interval '60 seconds';
    raise exception 'Wait until % before requesting another SMS code', next_request
      using errcode = 'P0001';
  end if;

  insert into public.reporter_mobile_otp_send_limits(user_id, last_requested_at)
  values (actor, now())
  on conflict (user_id) do update
    set last_requested_at = excluded.last_requested_at;
  return now() + interval '60 seconds';
end;
$$;
revoke all on function public.chowk_reporter_reserve_mobile_otp_send()
  from public, anon;
grant execute on function public.chowk_reporter_reserve_mobile_otp_send()
  to authenticated;

create or replace function public.chowk_admin_reporter_mobile_otp_status(
  target_users uuid[]
)
returns table(
  user_id uuid,
  phone_confirmed_at timestamptz,
  reporter_access_active boolean
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  actor uuid := (select auth.uid());
begin
  if actor is null or not (
    (select public.chowk_has_any_role(array['admin', 'super_admin']))
    or (select public.chowk_org_user_has_capability('reporters.applications.review'))
    or (select public.chowk_org_user_has_capability('reporters.manage'))
    or (select public.chowk_org_user_has_capability('newsroom.people.manage'))
  ) then
    raise exception 'Reporter application review access required'
      using errcode = '42501';
  end if;

  return query
  select distinct
    requested.user_id,
    auth_user.phone_confirmed_at,
    public.chowk_user_has_active_reporter_assignment(requested.user_id)
  from unnest(coalesce(target_users, array[]::uuid[])) as requested(user_id)
  join auth.users auth_user on auth_user.id = requested.user_id
  where requested.user_id is not null
    and public.chowk_reporter_mobile_is_verified(requested.user_id);
end;
$$;
revoke all on function public.chowk_admin_reporter_mobile_otp_status(uuid[])
  from public, anon, authenticated;
grant execute on function public.chowk_admin_reporter_mobile_otp_status(uuid[])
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
      and public.chowk_reporter_mobile_is_verified(profile.id)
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

create or replace function public.chowk_snapshot_staff_credential_details()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  profile_created_at timestamptz;
  application_id_value bigint;
  organization_value jsonb;
  details_value jsonb;
  photo_path_value text;
  scope_value jsonb;
begin
  select created_at into profile_created_at
  from public.profiles
  where id = new.subject_user_id_snapshot;
  new.member_since_snapshot := coalesce(new.member_since_snapshot, profile_created_at);

  select jsonb_build_object(
    'snapshot_version', 1,
    'is_verified', true,
    'legal_name', legal_name,
    'trade_name', trade_name,
    'entity_type', entity_type,
    'registration_number', registration_number,
    'registered_address', registered_address,
    'official_email', official_email,
    'official_phone', official_phone,
    'website_url', website_url
  ) into organization_value
  from public.reporter_organization_profile
  where id is true and is_verified
  limit 1;
  new.organization_snapshot := coalesce(
    organization_value,
    jsonb_build_object('snapshot_version', 1, 'is_verified', false)
  );

  if new.role_snapshot = 'reporter' then
    select id into application_id_value
    from public.reporter_applications
    where user_id = new.subject_user_id_snapshot
      and status in ('approved', 'active')
    order by reviewed_at desc nulls last, created_at desc
    limit 1;
    if application_id_value is not null then
      select jsonb_build_object(
        'emergency_contact_name', emergency_contact_name,
        'emergency_contact_relationship', emergency_contact_relationship,
        'emergency_contact_phone', emergency_contact_phone,
        'snapshot_version', 1,
        'blood_group', blood_group
      ) into details_value
      from public.reporter_application_private_details
      where application_id = application_id_value
        and user_id = new.subject_user_id_snapshot
      limit 1;
      select storage_path into photo_path_value
      from public.reporter_application_documents
      where application_id = application_id_value
        and user_id = new.subject_user_id_snapshot
        and document_type = 'profile_photo'
      order by created_at desc, id desc
      limit 1;
    end if;

    select jsonb_build_object(
      'district_name', district.name,
      'coverage_area_name', coverage_area.name
    ) into scope_value
    from public.reporter_assignments assignment
    join public.rto_offices rto on rto.id = assignment.rto_office_id
    left join public.locations district on district.id = rto.location_id
    left join lateral (
      select location.name
      from public.reporter_applications application
      join public.reporter_application_private_details private_details
        on private_details.application_id = application.id
       and private_details.user_id = application.user_id
      join public.locations location on location.id = private_details.coverage_area_id
      where application.user_id = new.subject_user_id_snapshot
        and application.status in ('approved', 'active')
      order by application.reviewed_at desc nulls last, application.created_at desc
      limit 1
    ) coverage_area on true
    where assignment.user_id = new.subject_user_id_snapshot
      and assignment.effective_to is null
    order by assignment.effective_from desc
    limit 1;
    if scope_value is not null then
      new.scope_snapshot := coalesce(new.scope_snapshot, '{}'::jsonb) || scope_value;
    end if;
  else
    select jsonb_build_object(
      'emergency_contact_name', emergency_contact_name,
      'emergency_contact_relationship', emergency_contact_relationship,
      'emergency_contact_phone', emergency_contact_phone,
      'snapshot_version', 1
    ), profile_photo_path
      into details_value, photo_path_value
    from public.staff_onboarding
    where user_id = new.subject_user_id_snapshot
    limit 1;
  end if;

  new.details_snapshot := coalesce(details_value, '{}'::jsonb);
  new.avatar_url_snapshot := coalesce(new.avatar_url_snapshot, photo_path_value);
  return new;
end;
$$;

create or replace function public.chowk_validate_staff_credential_issue()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (
    select 1
    from public.reporter_organization_profile organization
    where organization.id is true
      and organization.is_verified
      and length(trim(organization.legal_name)) >= 2
      and length(trim(organization.registered_address)) >= 5
      and length(trim(organization.official_email)) >= 3
      and length(trim(organization.official_phone)) >= 7
  ) or coalesce((new.organization_snapshot ->> 'is_verified')::boolean, false) is not true then
    raise exception 'Verify and complete the organization legal profile before issuing credentials'
      using errcode = '23514';
  end if;

  if new.role_snapshot = 'reporter' then
    if new.credential_type = 'authority_letter'
        and (
          new.service_agreement_version_snapshot is null
          or not exists (
            select 1
            from public.reporter_applications application
            where application.user_id = new.subject_user_id_snapshot
              and application.status in ('approved', 'active')
          )
        ) then
      raise exception 'An approved reporter application and accepted job agreement are required for an authority letter'
        using errcode = '23514';
    end if;
    if nullif(trim(coalesce(new.reporter_code_snapshot, '')), '') is null
        or nullif(trim(coalesce(new.scope_snapshot ->> 'state_name', '')), '') is null
        or nullif(trim(coalesce(new.scope_snapshot ->> 'rto_code', '')), '') is null
        or nullif(trim(coalesce(new.scope_snapshot ->> 'city_name', '')), '') is null
        or nullif(trim(coalesce(new.scope_snapshot ->> 'reporter_position', '')), '') is null
        or not exists (
          select 1
          from public.reporter_profiles reporter
          join public.reporter_assignments assignment
            on assignment.user_id = reporter.user_id
           and assignment.effective_to is null
          where reporter.user_id = new.subject_user_id_snapshot
        ) then
      raise exception 'A reporter ID, current assignment, position, RTO, city and state are required'
        using errcode = '23514';
    end if;
    if new.credential_type = 'id_card'
        and nullif(trim(coalesce(new.avatar_url_snapshot, '')), '') is null then
      raise exception 'A current reporter profile photo is required before issuing an ID card'
        using errcode = '23514';
    end if;
    if new.credential_type = 'id_card' then
      new.status := case
        when public.chowk_user_has_active_reporter_assignment(new.subject_user_id_snapshot)
          then 'active'
        else 'pending_acceptance'
      end;
    end if;
  end if;
  return new;
end;
$$;
revoke all on function public.chowk_validate_staff_credential_issue()
  from public, anon, authenticated;
drop trigger if exists chowk_validate_staff_credential_issue
  on public.staff_credentials;
create trigger chowk_validate_staff_credential_issue
  before insert on public.staff_credentials
  for each row execute function public.chowk_validate_staff_credential_issue();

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
        or not public.chowk_reporter_mobile_is_verified(new.subject_user_id_snapshot)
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
      raise exception 'Current agreement, SMS verification and matching reporter assignment are required to activate this authority'
        using errcode = '23514';
    end if;
  end if;
  return new;
end;
$$;
revoke all on function public.chowk_validate_reporter_authority_activation()
  from public, anon, authenticated;
drop trigger if exists chowk_validate_reporter_authority_activation
  on public.staff_credentials;
create trigger chowk_validate_reporter_authority_activation
  before update of status on public.staff_credentials
  for each row execute function public.chowk_validate_reporter_authority_activation();

create or replace function public.chowk_activate_reporter_id_cards_after_authority_ack()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.credential_type = 'authority_letter'
      and old.status = 'pending_acceptance'
      and new.status = 'active'
      and new.acknowledged_at is not null then
    update public.staff_credentials id_card
    set status = 'active'
    where id_card.subject_user_id_snapshot = new.subject_user_id_snapshot
      and id_card.credential_type = 'id_card'
      and id_card.status = 'pending_acceptance'
      and id_card.valid_from <= current_date
      and id_card.valid_until >= current_date
      and exists (
        select 1
        from public.reporter_assignments assignment
        join public.rto_offices rto on rto.id = assignment.rto_office_id
        join public.states state_row on state_row.id = rto.state_id
        join public.reporter_positions reporter_position on reporter_position.id = assignment.reporter_position_id
        where assignment.user_id = id_card.subject_user_id_snapshot
          and assignment.effective_to is null
          and state_row.state_code = id_card.scope_snapshot->>'state_code'
          and rto.rto_code = id_card.scope_snapshot->>'rto_code'
          and reporter_position.position_code = id_card.scope_snapshot->>'reporter_position_code'
      );
  end if;
  return new;
end;
$$;
revoke all on function public.chowk_activate_reporter_id_cards_after_authority_ack()
  from public, anon, authenticated;
drop trigger if exists chowk_activate_reporter_id_cards_after_authority_ack
  on public.staff_credentials;
create trigger chowk_activate_reporter_id_cards_after_authority_ack
  after update of status on public.staff_credentials
  for each row execute function public.chowk_activate_reporter_id_cards_after_authority_ack();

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
        ) or not public.chowk_reporter_mobile_is_verified(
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
