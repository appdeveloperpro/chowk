create or replace function public.chowk_admin_update_approved_reporter_classification(
  target_application bigint,
  target_reporter_type bigint,
  target_designation bigint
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
  designation public.reporter_designations%rowtype;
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
      or application_row.agreement_accepted_at is not null
      or application_row.company_signed_at is not null
      or exists (
        select 1
        from public.reporter_service_agreement_issues issue
        where issue.application_id = application_row.id
      )
      or exists (
        select 1
        from public.reporter_service_agreement_acceptances acceptance
        where acceptance.application_id = application_row.id
      )
      or exists (
        select 1
        from public.reporter_agreement_acceptances acceptance
        where acceptance.application_id = application_row.id
      )
      or exists (
        select 1
        from public.staff_role_agreement_acceptances acceptance
        where acceptance.user_id = application_row.user_id
          and acceptance.role = 'reporter'
      )
      or exists (
        select 1
        from public.staff_credentials credential
        where credential.subject_user_id_snapshot = application_row.user_id
      ) then
    raise exception 'Reporter type and designation are locked after an agreement or credential is issued'
      using errcode = '23514';
  end if;

  select * into profile_row
  from public.profiles
  where id = application_row.user_id
  for update;
  if not found or profile_row.role <> 'subscriber' then
    raise exception 'Classification can only be edited while the applicant still has subscriber access'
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
  where id = target_reporter_type
    and is_active;
  if not found then
    raise exception 'Choose an active reporter type'
      using errcode = '22023';
  end if;

  select * into designation
  from public.reporter_designations
  where id = target_designation
    and reporter_type_id = target_reporter_type
    and is_active;
  if not found then
    raise exception 'Choose an active designation mapped to the selected reporter type'
      using errcode = '22023';
  end if;

  select * into state_row
  from public.states
  where id = application_row.state_id
    and is_active;
  select * into rto
  from public.rto_offices
  where id = application_row.rto_office_id
    and is_active;
  if state_row.id is null or rto.id is null or rto.state_id <> state_row.id then
    raise exception 'The reporter application location is no longer active'
      using errcode = '23514';
  end if;

  type_changed := application_row.reporter_type_id is distinct from reporter_type.id;

  if type_changed then
    insert into public.reporter_code_counters(rto_office_id, reporter_type_id)
    values (rto.id, reporter_type.id)
    on conflict do nothing;
    update public.reporter_code_counters
    set next_number = next_number + 1
    where rto_office_id = rto.id
      and reporter_type_id = reporter_type.id
    returning next_number - 1 into issued_number;
    if issued_number is null or issued_number > 9999 then
      raise exception 'Reporter ID sequence is exhausted for this RTO and reporter type'
        using errcode = '22003';
    end if;
    new_code := lower(
      state_row.state_code || rto.rto_code || '-' || reporter_type.type_code || '-'
      || lpad(issued_number::text, 4, '0')
    );
    perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(new_code)::bigint);
    while exists (
      select 1
      from public.reporter_profiles existing
      where existing.reporter_code = new_code
        and existing.user_id <> application_row.user_id
    ) loop
      update public.reporter_code_counters
      set next_number = next_number + 1
      where rto_office_id = rto.id
        and reporter_type_id = reporter_type.id
      returning next_number - 1 into issued_number;
      if issued_number > 9999 then
        raise exception 'Reporter ID sequence is exhausted for this RTO and reporter type'
          using errcode = '22003';
      end if;
      new_code := lower(
        state_row.state_code || rto.rto_code || '-' || reporter_type.type_code || '-'
        || lpad(issued_number::text, 4, '0')
      );
      perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(new_code)::bigint);
    end loop;
  end if;

  update public.reporter_applications
  set reporter_type_id = reporter_type.id,
      reporter_designation_id = designation.id
  where id = application_row.id;

  if assignment_row.reporter_type_id is distinct from reporter_type.id
      or assignment_row.reporter_designation_id is distinct from designation.id then
    update public.reporter_assignments
    set effective_to = clock_timestamp()
    where id = assignment_row.id;
    insert into public.reporter_assignments(
      user_id, rto_office_id, reporter_type_id, reporter_designation_id,
      effective_from, assigned_by
    )
    values (
      assignment_row.user_id, assignment_row.rto_office_id,
      reporter_type.id, designation.id, clock_timestamp(), actor
    );
  end if;

  if type_changed then
    update public.reporter_profiles
    set reporter_code = new_code
    where user_id = application_row.user_id;
  end if;
end;
$$;

revoke all on function public.chowk_admin_update_approved_reporter_classification(
  bigint, bigint, bigint
) from public, anon;
grant execute on function public.chowk_admin_update_approved_reporter_classification(
  bigint, bigint, bigint
) to authenticated;
