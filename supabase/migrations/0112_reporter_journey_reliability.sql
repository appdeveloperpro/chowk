begin;

alter table public.reporter_application_drafts
  add column if not exists expires_at timestamptz;

update public.reporter_application_drafts
set expires_at = updated_at + interval '90 days'
where expires_at is null;

alter table public.reporter_application_drafts
  alter column expires_at set default (now() + interval '90 days'),
  alter column expires_at set not null;

create index if not exists reporter_application_drafts_expiry_idx
  on public.reporter_application_drafts(expires_at);

alter table public.user_notifications
  add column if not exists event_key text;

create unique index if not exists user_notifications_user_event_key_key
  on public.user_notifications(user_id, event_key);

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

  perform public.chowk_cleanup_expired_reporter_application_drafts();

  select draft into saved_draft
  from public.reporter_application_drafts
  where user_id = applicant and expires_at > now();
  return saved_draft;
end;
$$;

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

  insert into public.reporter_application_drafts(user_id, draft, updated_at, expires_at)
  values (applicant, target_draft, now(), now() + interval '90 days')
  on conflict (user_id) do update
  set draft = excluded.draft,
      updated_at = excluded.updated_at,
      expires_at = excluded.expires_at;
end;
$$;

create or replace function public.chowk_cleanup_expired_reporter_application_drafts()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  expired_draft record;
  document_record jsonb;
  document_path text;
  draft_value jsonb;
  deleted_count integer;
begin
  deleted_count := 0;
  for expired_draft in
    select user_id
    from public.reporter_application_drafts
    where expires_at <= now()
    order by expires_at, user_id
    limit 100
  loop
    perform pg_catalog.pg_advisory_xact_lock(
      pg_catalog.hashtext(expired_draft.user_id::text)::bigint
    );
    select draft into draft_value
    from public.reporter_application_drafts
    where user_id = expired_draft.user_id
      and expires_at <= now()
    for update;
    if not found then
      continue;
    end if;

    if not exists (
      select 1 from public.reporter_applications
      where user_id = expired_draft.user_id
    ) then
      for document_record in
        select value
        from jsonb_array_elements(
          case
            when jsonb_typeof(draft_value -> 'documents') = 'array'
              then draft_value -> 'documents'
            else '[]'::jsonb
          end
        )
      loop
        document_path := document_record ->> 'storage_path';
        if document_path ~ (
          '^applications/' || expired_draft.user_id::text
            || '/(profile_photo|masked_aadhaar|aadhaar_front|aadhaar_back|pan_card|bank_proof)/[0-9a-f-]{36}\.(jpg|png|pdf)$'
        ) and not exists (
          select 1 from public.reporter_application_documents
          where storage_path = document_path
        ) then
          insert into public.reporter_application_document_cleanup(
            owner_user_id, storage_path, reason
          )
          values (expired_draft.user_id, document_path, 'upload_abandoned')
          on conflict (storage_path) do nothing;
        end if;
      end loop;
    end if;

    delete from public.reporter_application_drafts
    where user_id = expired_draft.user_id
      and expires_at <= now();
    deleted_count := deleted_count + 1;
  end loop;
  return deleted_count;
end;
$$;
revoke all on function public.chowk_cleanup_expired_reporter_application_drafts()
  from public, anon, authenticated;

alter table public.reporter_application_document_cleanup
  drop constraint if exists reporter_application_document_cleanup_status_check;
alter table public.reporter_application_document_cleanup
  add constraint reporter_application_document_cleanup_status_check
  check (status in ('pending', 'failed', 'processing', 'completed'));

create or replace function public.chow_claim_reporter_document_cleanup_jobs()
returns table(cleanup_id bigint, owner_user_id uuid, storage_path text)
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.reporter_application_document_cleanup cleanup
  set status = case
        when exists (
          select 1 from public.reporter_application_documents document
          where document.storage_path = cleanup.storage_path
        ) then 'completed'
        else 'failed'
      end,
      last_error = case
        when exists (
          select 1 from public.reporter_application_documents document
          where document.storage_path = cleanup.storage_path
        ) then 'Skipped because the document is attached to an application.'
        else 'The cleanup worker lease expired; the task will be retried.'
      end,
      updated_at = now(),
      completed_at = case
        when exists (
          select 1 from public.reporter_application_documents document
          where document.storage_path = cleanup.storage_path
        ) then now()
        else null
      end
  where cleanup.status = 'processing'
    and cleanup.updated_at <= now() - interval '30 minutes';

  update public.reporter_application_document_cleanup cleanup
  set status = 'completed',
      last_error = 'Skipped because the document is attached to an application.',
      updated_at = now(),
      completed_at = now()
  where cleanup.status in ('pending', 'failed')
    and exists (
      select 1 from public.reporter_application_documents document
      where document.storage_path = cleanup.storage_path
    );

  return query
  with candidates as (
    select cleanup.id
    from public.reporter_application_document_cleanup cleanup
    where cleanup.status in ('pending', 'failed')
      and not exists (
        select 1 from public.reporter_application_documents document
        where document.storage_path = cleanup.storage_path
      )
    order by cleanup.requested_at, cleanup.id
    limit 3
    for update skip locked
  )
  update public.reporter_application_document_cleanup cleanup
  set status = 'processing',
      attempt_count = attempt_count + 1,
      last_error = '',
      updated_at = now(),
      completed_at = null
  from candidates
  where cleanup.id = candidates.id
  returning cleanup.id, cleanup.owner_user_id, cleanup.storage_path;
end;
$$;
revoke all on function public.chow_claim_reporter_document_cleanup_jobs()
  from public, anon, authenticated;

create or replace function public.chowk_protect_reporter_application_document_cleanup()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext(new.user_id::text)::bigint
  );
  if exists (
    select 1
    from public.reporter_application_document_cleanup cleanup
    where cleanup.storage_path = new.storage_path
      and cleanup.status in ('pending', 'failed', 'processing')
  ) then
    raise exception 'This document is queued for cleanup. Upload it again before submitting.'
      using errcode = '23514';
  end if;
  return new;
end;
$$;
revoke all on function public.chowk_protect_reporter_application_document_cleanup()
  from public, anon, authenticated;

drop trigger if exists chowk_protect_reporter_application_document_cleanup
  on public.reporter_application_documents;
create trigger chowk_protect_reporter_application_document_cleanup
  before insert on public.reporter_application_documents
  for each row execute function public.chowk_protect_reporter_application_document_cleanup();

create or replace function public.chowk_notify_reporter_application_status()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  notice_title text;
  notice_message text;
begin
  if old.status is not distinct from new.status then
    return new;
  end if;

  case new.status
    when 'needs_information' then
      notice_title := 'More information is needed';
      notice_message := 'An administrator requested updates to your reporter application. Sign in to review the requested fields.';
    when 'approved' then
      notice_title := 'Reporter application approved';
      notice_message := 'Your application was approved. Sign in to review and accept the current Reporter job agreement.';
    when 'rejected' then
      notice_title := 'Reporter application decision';
      notice_message := 'Your application was not approved. Sign in to review the decision note.';
    when 'active' then
      notice_title := 'Reporter access is active';
      notice_message := 'Your reporter onboarding is complete. Sign in to review your reporter desk.';
    else
      return new;
  end case;

  insert into public.user_notifications(
    user_id, title, message, action, event_key
  )
  values (
    new.user_id,
    notice_title,
    notice_message,
    '/reporter',
    format(
      'reporter-application:%s:%s:%s',
      new.id,
      new.status,
      coalesce(new.updated_at, now())
    )
  )
  on conflict (user_id, event_key) do nothing;
  return new;
end;
$$;
revoke all on function public.chowk_notify_reporter_application_status()
  from public, anon, authenticated;

drop trigger if exists chowk_reporter_application_status_notification
  on public.reporter_applications;
create trigger chowk_reporter_application_status_notification
  after update of status on public.reporter_applications
  for each row execute function public.chowk_notify_reporter_application_status();

create or replace function public.chowk_reporter_update_own_name(target_name text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  applicant uuid := (select auth.uid());
  current_role text;
  normalized_name text := trim(coalesce(target_name, ''));
begin
  if applicant is null then
    raise exception 'Sign in required' using errcode = '42501';
  end if;
  if length(normalized_name) not between 2 and 120 then
    raise exception 'Enter a name between 2 and 120 characters' using errcode = '22023';
  end if;

  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtext('chowk_staff_role_agreement_publish')::bigint
  );
  select role into current_role
  from public.profiles
  where id = applicant
  for update;
  if not found or current_role <> 'subscriber' then
    raise exception 'Only a subscriber can update this account name' using errcode = '42501';
  end if;
  if exists (
    select 1 from public.staff_role_agreement_acceptances
    where user_id = applicant and role = 'reporter'
  ) then
    raise exception 'The account name cannot be changed after accepting a Reporter job agreement'
      using errcode = '23514';
  end if;

  update public.profiles
  set full_name = normalized_name
  where id = applicant;
end;
$$;
revoke all on function public.chowk_reporter_update_own_name(text)
  from public, anon;
grant execute on function public.chowk_reporter_update_own_name(text)
  to authenticated;

commit;
