begin;

create or replace function public.chowk_reporter_update_application_mobile(
  target_mobile text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := (select auth.uid());
  current_application_id bigint;
  current_mobile text;
begin
  if actor is null then
    raise exception 'Sign in to update your application mobile number'
      using errcode = '42501';
  end if;
  if coalesce(target_mobile, '') !~ '^[0-9]{10}$' then
    raise exception 'Enter a valid 10-digit mobile number'
      using errcode = '22023';
  end if;

  select application.id
    into current_application_id
  from public.reporter_applications application
  where application.user_id = actor
    and application.status in ('approved', 'active')
  order by application.reviewed_at desc nulls last,
    application.created_at desc,
    application.id desc
  limit 1
  for update;
  if current_application_id is null then
    raise exception 'An approved Reporter application is required to update its mobile number'
      using errcode = '23514';
  end if;

  if public.chowk_reporter_mobile_is_verified(actor) then
    raise exception 'A verified mobile number cannot be changed here; contact an administrator'
      using errcode = '23514';
  end if;

  select details.mobile_number
    into current_mobile
  from public.reporter_application_private_details details
  where details.application_id = current_application_id
    and details.user_id = actor
  for update;
  if not found then
    raise exception 'Reporter application mobile details could not be loaded'
      using errcode = 'P0002';
  end if;
  if regexp_replace(coalesce(current_mobile, ''), '[^0-9]', '', 'g') = target_mobile then
    raise exception 'Enter a different mobile number to update your application'
      using errcode = '22023';
  end if;

  update public.reporter_application_private_details
  set mobile_number = target_mobile,
      updated_at = now()
  where application_id = current_application_id
    and user_id = actor;
end;
$$;

revoke all on function public.chowk_reporter_update_application_mobile(text)
  from public, anon, authenticated;
grant execute on function public.chowk_reporter_update_application_mobile(text)
  to authenticated;

commit;
