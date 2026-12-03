begin;

drop trigger if exists chowk_sync_reporter_role_assignment on public.profiles;
drop function if exists public.chowk_sync_reporter_role_assignment();

insert into public.staff_role_assignments(
  user_id, staff_role_id, role_key_snapshot, display_name_snapshot,
  status, duties_snapshot, starts_at
)
select profile.id, reporter_role.id, reporter_role.role_key, reporter_role.display_name,
  'active', reporter_role.duties, now()
from public.profiles profile
join public.staff_role_definitions reporter_role
  on reporter_role.role_key = 'reporter' and reporter_role.is_active
where profile.role = 'reporter'
  and exists (
    select 1 from public.reporter_profiles reporter
    where reporter.user_id = profile.id
  )
  and exists (
    select 1 from public.reporter_applications application
    where application.user_id = profile.id and application.status = 'active'
  )
  and exists (
    select 1 from public.reporter_assignments assignment
    where assignment.user_id = profile.id and assignment.effective_to is null
  )
  and public.chowk_reporter_staff_role_agreement_is_accepted(profile.id)
  and public.chowk_reporter_mobile_is_verified(profile.id)
  and exists (
    select 1 from public.staff_credentials credential
    where credential.subject_user_id_snapshot = profile.id
      and credential.credential_type = 'authority_letter'
      and credential.status = 'active'
      and credential.acknowledged_at is not null
      and credential.valid_from <= current_date
      and credential.valid_until >= current_date
  )
  and not exists (
    select 1 from public.staff_role_assignments assignment
    where assignment.user_id = profile.id and assignment.status in ('pending', 'active')
  );

update public.profiles
set role = 'subscriber'
where role = 'reporter';

alter table public.profiles
  drop constraint if exists profiles_role_check;
alter table public.profiles
  add constraint profiles_role_check
  check (role in ('subscriber', 'moderator', 'editor', 'publisher', 'admin', 'super_admin'));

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
    where profile.id = target_user and profile.role = 'subscriber'
  );
$$;
revoke all on function public.chowk_user_has_active_reporter_assignment(uuid)
  from public, anon, authenticated;

create or replace function public.chowk_user_has_active_reporter_access(target_user uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if target_user is null then
    return false;
  end if;
  if target_user is distinct from (select auth.uid())
      and not (select public.chowk_has_any_role(array['admin', 'super_admin'])) then
    raise exception 'Reporter access can only be checked for your own account'
      using errcode = '42501';
  end if;
  return public.chowk_user_has_active_reporter_assignment(target_user);
end;
$$;
revoke all on function public.chowk_user_has_active_reporter_access(uuid) from public, anon;
grant execute on function public.chowk_user_has_active_reporter_access(uuid) to authenticated;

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
    raise exception 'An administrator must verify your contact number before you can activate Reporter access'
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

create or replace function public.chowk_org_patch_newsroom_function(
  target_function regprocedure,
  original_text text,
  replacement_text text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  definition text;
  patched_definition text;
  normalized_original text;
  normalized_replacement text;
begin
  definition := regexp_replace(
    pg_get_functiondef(target_function),
    E'\r\n?',
    E'\n',
    'g'
  );
  normalized_original := regexp_replace(original_text, E'\r\n?', E'\n', 'g');
  normalized_replacement := regexp_replace(replacement_text, E'\r\n?', E'\n', 'g');
  patched_definition := replace(definition, normalized_original, normalized_replacement);
  if patched_definition = definition then
    raise exception 'Expected newsroom authorization check was not found in %', target_function;
  end if;
  execute patched_definition;
end;
$$;
revoke all on function public.chowk_org_patch_newsroom_function(regprocedure, text, text)
  from public, anon, authenticated;

select public.chowk_org_patch_newsroom_function(
  'public.chowk_workspace_locations()'::regprocedure,
  'select role into actor_role from public.profiles where id=actor;',
  'select case when profile.role = ''subscriber''
      and public.chowk_user_has_active_reporter_assignment(actor)
      then ''reporter'' else profile.role end
  into actor_role from public.profiles profile where profile.id=actor;'
);

select public.chowk_org_patch_newsroom_function(
  'public.chowk_workspace_create_article(text,text,text,text,bigint,text,text,text,bigint)'::regprocedure,
  'select role into actor_role from public.profiles where id = actor;',
  'select case when profile.role = ''subscriber''
      and public.chowk_user_has_active_reporter_assignment(actor)
      then ''reporter'' else profile.role end
  into actor_role from public.profiles profile where profile.id = actor;'
);

select public.chowk_org_patch_newsroom_function(
  'public.chowk_workspace_update_article(bigint,text,text,text,text,bigint,text,text,text,bigint,text)'::regprocedure,
  'select role into actor_role from public.profiles where id=actor;',
  'select case when profile.role = ''subscriber''
      and public.chowk_user_has_active_reporter_assignment(actor)
      then ''reporter'' else profile.role end
  into actor_role from public.profiles profile where profile.id=actor;'
);

select public.chowk_org_patch_newsroom_function(
  'public.chowk_workspace_transition_article(bigint,text,text,timestamp with time zone)'::regprocedure,
  $original$select full_name,role into actor_name_value,actor_role
  from public.profiles where id=actor;$original$,
  $replacement$select profile.full_name,
    case when profile.role = 'subscriber'
      and public.chowk_user_has_active_reporter_assignment(actor)
      then 'reporter' else profile.role end
  into actor_name_value,actor_role
  from public.profiles profile where profile.id=actor;$replacement$
);

select public.chowk_org_patch_newsroom_function(
  'public.chowk_validate_article_editorial_metadata()'::regprocedure,
  $original$select role, full_name into actor_role, actor_name_value
  from public.profiles where id = actor;$original$,
  $replacement$select profile.role, profile.full_name
  into actor_role, actor_name_value
  from public.profiles profile where profile.id = actor;
  if actor_role = 'subscriber'
      and public.chowk_user_has_active_reporter_access(actor) then
    actor_role := 'reporter';
  end if;$replacement$
);

select public.chowk_org_patch_newsroom_function(
  'public.chowk_admin_assign_coverage(uuid,bigint,boolean)'::regprocedure,
  'where id=target_user and role in (''reporter'',''moderator'',''editor'')',
  'where id=target_user and (role in (''moderator'',''editor'')
      or public.chowk_user_has_active_reporter_assignment(target_user))'
);

select public.chowk_org_patch_newsroom_function(
  'public.chowk_admin_assign_reporter_position(uuid,bigint,bigint)'::regprocedure,
  'where id = target_user and role = ''reporter'';',
  'where id = target_user and role = ''subscriber''
    and public.chowk_user_has_active_reporter_assignment(target_user);'
);

select public.chowk_org_patch_newsroom_function(
  'public.chowk_location_leadership_person_is_eligible(uuid)'::regprocedure,
  'profile.role = ''reporter''',
  'public.chowk_user_has_active_reporter_assignment(profile.id)'
);

select public.chowk_org_patch_newsroom_function(
  'public.chowk_admin_set_user_role(uuid,text)'::regprocedure,
  'new_role not in (''subscriber'', ''reporter'', ''moderator'', ''editor'', ''publisher'', ''admin'', ''super_admin'')',
  'new_role not in (''subscriber'', ''moderator'', ''editor'', ''publisher'', ''admin'', ''super_admin'')'
);

commit;
