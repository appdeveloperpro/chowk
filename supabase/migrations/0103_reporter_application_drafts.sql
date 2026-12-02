begin;

create table if not exists public.reporter_application_drafts (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  draft jsonb not null check (jsonb_typeof(draft) = 'object'),
  updated_at timestamptz not null default now()
);

alter table public.reporter_application_drafts enable row level security;
revoke all on public.reporter_application_drafts from anon, authenticated;

create or replace function public.chowk_lock_reporter_application_draft()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext(new.user_id::text)::bigint
  );
  return new;
end;
$$;
revoke all on function public.chowk_lock_reporter_application_draft()
  from public, anon, authenticated;

drop trigger if exists chowk_lock_reporter_application_draft
  on public.reporter_applications;
create trigger chowk_lock_reporter_application_draft
  before insert on public.reporter_applications
  for each row execute function public.chowk_lock_reporter_application_draft();

create or replace function public.chowk_clear_reporter_application_draft_after_submission()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.reporter_application_drafts
  where user_id = new.user_id;
  return new;
end;
$$;
revoke all on function public.chowk_clear_reporter_application_draft_after_submission()
  from public, anon, authenticated;

drop trigger if exists chowk_clear_reporter_application_draft_after_submission
  on public.reporter_applications;
create trigger chowk_clear_reporter_application_draft_after_submission
  after insert on public.reporter_applications
  for each row execute function public.chowk_clear_reporter_application_draft_after_submission();

create or replace function public.chowk_reporter_get_application_draft()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  applicant uuid := (select auth.uid());
  saved_draft jsonb;
begin
  if applicant is null then
    raise exception 'Sign in required' using errcode = '42501';
  end if;
  if not exists (
    select 1 from public.profiles
    where id = applicant and role = 'subscriber'
  ) then
    raise exception 'Only a subscriber account can load an application draft'
      using errcode = '42501';
  end if;
  if exists (
    select 1 from public.reporter_applications where user_id = applicant
  ) then
    return null;
  end if;

  select draft into saved_draft
  from public.reporter_application_drafts
  where user_id = applicant;
  return saved_draft;
end;
$$;
revoke all on function public.chowk_reporter_get_application_draft()
  from public, anon;
grant execute on function public.chowk_reporter_get_application_draft()
  to authenticated;

create or replace function public.chowk_reporter_save_application_draft(
  target_draft jsonb
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  applicant uuid := (select auth.uid());
  document_record jsonb;
  document_type text;
  document_path text;
  document_mime text;
  document_sha256 text;
  state_value text;
  rto_value text;
begin
  if applicant is null then
    raise exception 'Sign in required' using errcode = '42501';
  end if;
  if not exists (
    select 1 from public.profiles
    where id = applicant and role = 'subscriber'
  ) then
    raise exception 'Only a subscriber account can save an application draft'
      using errcode = '42501';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext(applicant::text)::bigint
  );
  if exists (
    select 1 from public.reporter_applications where user_id = applicant
  ) then
    raise exception 'An application has already been submitted for this account'
      using errcode = '23505';
  end if;
  if jsonb_typeof(target_draft) is distinct from 'object'
      or pg_catalog.pg_column_size(target_draft) > 65536
      or coalesce(target_draft ->> 'current_step', '') !~ '^[0-3]$'
      or jsonb_typeof(target_draft -> 'private_details') is distinct from 'object'
      or jsonb_typeof(target_draft -> 'documents') is distinct from 'array' then
    raise exception 'The reporter application draft is invalid'
      using errcode = '22023';
  end if;
  if jsonb_array_length(target_draft -> 'documents') > 5 then
    raise exception 'A reporter application draft can contain no more than five documents'
      using errcode = '22023';
  end if;
  state_value := nullif(target_draft ->> 'state_id', '');
  rto_value := nullif(target_draft ->> 'rto_office_id', '');
  if state_value is not null and state_value !~ '^[1-9][0-9]{0,18}$'
      or rto_value is not null and rto_value !~ '^[1-9][0-9]{0,18}$' then
    raise exception 'Choose a valid state and district'
      using errcode = '22023';
  end if;
  if state_value is not null and not exists (
    select 1 from public.states
    where id = state_value::bigint and is_active
  ) then
    raise exception 'Choose an active state'
      using errcode = '22023';
  end if;
  if rto_value is not null and (
    state_value is null or not exists (
      select 1 from public.rto_offices
      where id = rto_value::bigint
        and state_id = state_value::bigint
        and is_active
    )
  ) then
    raise exception 'Choose an active district in the selected state'
      using errcode = '22023';
  end if;

  if exists (
    select 1
    from jsonb_object_keys(target_draft -> 'private_details') as item(key)
    where item.key not in (
      'emergency_contact_name', 'father_first_name', 'father_last_name',
      'permanent_address_line1', 'permanent_address_line2',
      'permanent_address_city', 'permanent_address_district',
      'permanent_address_state', 'permanent_address_postal_code',
      'mobile_number', 'date_of_birth', 'emergency_contact_relationship',
      'emergency_contact_phone', 'blood_group', 'masked_aadhaar_confirmed',
      'document_processing_consent', 'preferred_language', 'coverage_area_id',
      'coverage_localities', 'experience_years', 'experience_summary',
      'bank_account_holder', 'bank_name', 'bank_account_number', 'bank_ifsc'
    )
  ) then
    raise exception 'The reporter application draft contains an unsupported field'
      using errcode = '22023';
  end if;
  if exists (
    select 1
    from jsonb_each(target_draft -> 'private_details') as item(key, value)
    where jsonb_typeof(item.value) not in ('string', 'boolean', 'number')
      or pg_catalog.length(item.value::text) > 4000
  ) then
    raise exception 'A reporter application draft field is invalid or too long'
      using errcode = '22023';
  end if;

  if exists (
    select 1
    from jsonb_array_elements(target_draft -> 'documents') as item(value)
    group by item.value ->> 'document_type'
    having count(*) > 1
  ) then
    raise exception 'Each reporter application document can only be saved once'
      using errcode = '22023';
  end if;

  for document_record in
    select value from jsonb_array_elements(target_draft -> 'documents')
  loop
    document_type := document_record ->> 'document_type';
    document_path := document_record ->> 'storage_path';
    document_mime := document_record ->> 'mime_type';
    document_sha256 := document_record ->> 'sha256';
    if jsonb_typeof(document_record) is distinct from 'object'
        or document_type not in (
          'profile_photo', 'aadhaar_front', 'aadhaar_back', 'pan_card', 'bank_proof'
        )
        or document_path !~
          ('^applications/' || applicant::text || '/' || document_type
            || '/[0-9a-f-]{36}\.(jpg|png|pdf)$')
        or document_sha256 !~ '^[a-f0-9]{64}$'
        or document_mime not in ('image/jpeg', 'image/png', 'application/pdf')
        or (document_type = 'profile_photo' and document_mime not in ('image/jpeg', 'image/png'))
        or (document_mime = 'image/jpeg' and document_path !~ '\.jpg$')
        or (document_mime = 'image/png' and document_path !~ '\.png$')
        or (document_mime = 'application/pdf' and document_path !~ '\.pdf$')
        or not exists (
          select 1 from storage.objects
          where bucket_id = 'chowk-reporter-applications'
            and name = document_path
        ) then
      raise exception 'A saved reporter application document is missing or invalid'
        using errcode = '22023';
    end if;
  end loop;

  insert into public.reporter_application_drafts(user_id, draft, updated_at)
  values (applicant, target_draft, now())
  on conflict (user_id) do update
  set draft = excluded.draft,
      updated_at = excluded.updated_at;
end;
$$;
revoke all on function public.chowk_reporter_save_application_draft(jsonb)
  from public, anon;
grant execute on function public.chowk_reporter_save_application_draft(jsonb)
  to authenticated;

create or replace function public.chowk_reporter_delete_application_draft()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  applicant uuid := (select auth.uid());
  saved_draft jsonb;
begin
  if applicant is null then
    raise exception 'Sign in required' using errcode = '42501';
  end if;
  if not exists (
    select 1 from public.profiles
    where id = applicant and role = 'subscriber'
  ) then
    raise exception 'Only a subscriber account can delete an application draft'
      using errcode = '42501';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext(applicant::text)::bigint
  );
  if exists (
    select 1 from public.reporter_applications where user_id = applicant
  ) then
    raise exception 'A submitted reporter application cannot be cleared as a draft'
      using errcode = '23505';
  end if;

  delete from public.reporter_application_drafts
  where user_id = applicant
  returning draft into saved_draft;
  return jsonb_build_object(
    'documents',
    coalesce(saved_draft -> 'documents', '[]'::jsonb)
  );
end;
$$;
revoke all on function public.chowk_reporter_delete_application_draft()
  from public, anon;
grant execute on function public.chowk_reporter_delete_application_draft()
  to authenticated;

commit;
