begin;

create or replace function public.chowk_sync_reporter_role_assignment()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  reporter_role public.staff_role_definitions%rowtype;
begin
  if new.role = 'reporter' and old.role is distinct from 'reporter' then
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtext('chowk_staff_role_agreement_publish')::bigint
    );
    select * into reporter_role
    from public.staff_role_definitions
    where role_key = 'reporter' and is_active;
    if not found or not exists (
      select 1 from public.reporter_profiles where user_id = new.id
    ) then
      raise exception 'Reporter role assignment requires an active reporter profile'
        using errcode = '23514';
    end if;
    if not exists (
      select 1 from public.reporter_applications application
      where application.user_id = new.id
        and application.status = 'active'
    ) or not public.chowk_reporter_staff_role_agreement_is_accepted(new.id)
      or not exists (
        select 1 from public.staff_credentials credential
        where credential.subject_user_id_snapshot = new.id
          and credential.credential_type = 'authority_letter'
          and credential.status = 'active'
          and credential.acknowledged_at is not null
          and credential.valid_from <= current_date
          and credential.valid_until >= current_date
      ) then
      raise exception 'Reporter access requires an active application, acceptance of the current Reporter job agreement, and acknowledgement of a valid authority letter'
        using errcode = '23514';
    end if;
    insert into public.staff_role_assignments(
      user_id, staff_role_id, role_key_snapshot, display_name_snapshot,
      status, duties_snapshot, starts_at
    )
    select new.id, reporter_role.id, reporter_role.role_key, reporter_role.display_name,
      'active', reporter_role.duties, now()
    where not exists (
      select 1 from public.staff_role_assignments assignment
      where assignment.user_id = new.id
        and assignment.status in ('pending', 'active')
    );
  elsif new.role is distinct from old.role then
    update public.staff_role_assignments assignment
    set status = 'ended', ended_at = now(), end_reason = 'Account access profile changed'
    from public.staff_role_definitions definition
    where assignment.staff_role_id = definition.id
      and assignment.user_id = new.id
      and assignment.status = 'active'
      and definition.access_profile <> new.role;
  end if;
  return new;
end;
$$;

commit;
