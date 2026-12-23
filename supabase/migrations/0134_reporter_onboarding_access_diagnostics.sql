begin;

create or replace function public.chowk_admin_reporter_onboarding_status(
  target_users uuid[]
)
returns table(
  user_id uuid,
  phone_confirmed_at timestamptz,
  mobile_otp_verified boolean,
  reporter_access_active boolean,
  reporter_role_assignment_active boolean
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
    case
      when public.chowk_reporter_mobile_is_verified(requested.user_id)
        then auth_user.phone_confirmed_at
      else null
    end,
    public.chowk_reporter_mobile_is_verified(requested.user_id),
    public.chowk_user_has_active_reporter_assignment(requested.user_id),
    exists (
      select 1
      from public.staff_role_assignments role_assignment
      join public.staff_role_definitions role_definition
        on role_definition.id = role_assignment.staff_role_id
       and role_definition.role_key = 'reporter'
       and role_definition.is_active
      where role_assignment.user_id = requested.user_id
        and role_assignment.role_key_snapshot = 'reporter'
        and role_assignment.status = 'active'
    )
  from unnest(coalesce(target_users, array[]::uuid[])) as requested(user_id)
  join auth.users auth_user on auth_user.id = requested.user_id
  where requested.user_id is not null;
end;
$$;
revoke all on function public.chowk_admin_reporter_onboarding_status(uuid[])
  from public, anon, authenticated;
grant execute on function public.chowk_admin_reporter_onboarding_status(uuid[])
  to authenticated;

commit;
