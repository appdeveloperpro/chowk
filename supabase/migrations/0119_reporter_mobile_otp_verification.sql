begin;

create or replace function public.chowk_reporter_mobile_is_verified(
  target_user uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.reporter_applications application
    join public.reporter_application_private_details details
      on details.application_id = application.id
     and details.user_id = application.user_id
    join auth.users auth_user
      on auth_user.id = application.user_id
    where application.id = (
      select latest.id
      from public.reporter_applications latest
      where latest.user_id = target_user
        and latest.status in ('approved', 'active')
      order by latest.reviewed_at desc nulls last, latest.created_at desc, latest.id desc
      limit 1
    )
      and application.user_id = target_user
      and auth_user.phone_confirmed_at is not null
      and length(regexp_replace(coalesce(details.mobile_number, ''), '[^0-9]', '', 'g')) = 10
      and regexp_replace(coalesce(auth_user.phone, ''), '[^0-9]', '', 'g')
        = '91' || regexp_replace(details.mobile_number, '[^0-9]', '', 'g')
  );
$$;
revoke all on function public.chowk_reporter_mobile_is_verified(uuid)
  from public, anon, authenticated;

create or replace function public.chowk_reporter_mobile_otp_is_verified()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(public.chowk_reporter_mobile_is_verified((select auth.uid())), false);
$$;
revoke all on function public.chowk_reporter_mobile_otp_is_verified()
  from public, anon, authenticated;
grant execute on function public.chowk_reporter_mobile_otp_is_verified()
  to authenticated;

create or replace function public.chowk_admin_reporter_mobile_otp_users(
  target_users uuid[]
)
returns uuid[]
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  actor uuid := (select auth.uid());
  verified_users uuid[];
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

  select coalesce(array_agg(distinct requested.user_id), array[]::uuid[])
    into verified_users
  from unnest(coalesce(target_users, array[]::uuid[])) as requested(user_id)
  where requested.user_id is not null
    and public.chowk_reporter_mobile_is_verified(requested.user_id);

  return verified_users;
end;
$$;
revoke all on function public.chowk_admin_reporter_mobile_otp_users(uuid[])
  from public, anon, authenticated;
grant execute on function public.chowk_admin_reporter_mobile_otp_users(uuid[])
  to authenticated;

revoke all on function public.chowk_admin_verify_reporter_mobile(bigint)
  from public, anon, authenticated;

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
  if person.role <> 'subscriber' then
    raise exception 'Reporter onboarding must remain attached to a subscriber account'
      using errcode = '23514';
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
  if not public.chowk_reporter_mobile_is_verified(person.id) then
    raise exception 'Verify your application mobile number by SMS OTP before activating Reporter access'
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

commit;
