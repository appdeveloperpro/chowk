begin;

update public.reporter_applications
set reporter_type_id = null
where status in ('pending', 'needs_information', 'rejected')
  and reporter_type_id is not null;

create or replace function public.chowk_submit_reporter_application(
  target_state bigint,
  target_rto bigint,
  target_type bigint,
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
  if target_type is not null then
    raise exception 'The reporting category is assigned by the review team'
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
    reporter_type_id,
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

revoke all on function public.chowk_submit_reporter_application(
  bigint, bigint, bigint, text, text, text, text, boolean
) from public, anon, authenticated;

commit;
