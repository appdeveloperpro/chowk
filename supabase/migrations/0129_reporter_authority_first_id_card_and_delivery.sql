begin;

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
      raise exception 'Current agreement and matching reporter assignment are required to activate this authority'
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

update public.staff_credentials id_card
set status = 'superseded'
where id_card.role_snapshot = 'reporter'
  and id_card.credential_type = 'id_card'
  and id_card.status in ('active', 'pending_acceptance')
  and not exists (
    select 1
    from public.staff_credentials authority
    where authority.subject_user_id_snapshot = id_card.subject_user_id_snapshot
      and authority.role_snapshot = 'reporter'
      and authority.credential_type = 'authority_letter'
      and authority.reporter_code_snapshot = id_card.reporter_code_snapshot
      and authority.acknowledged_at is not null
      and authority.acknowledged_at <= id_card.issued_at
      and authority.valid_from <= id_card.issued_at::date
      and authority.valid_until >= id_card.issued_at::date
      and authority.scope_snapshot->>'state_code' = id_card.scope_snapshot->>'state_code'
      and authority.scope_snapshot->>'rto_code' = id_card.scope_snapshot->>'rto_code'
      and coalesce(
        authority.scope_snapshot->>'reporter_position_code',
        authority.scope_snapshot->>'reporter_type_code',
        authority.scope_snapshot->>'reporter_designation_code'
      ) = coalesce(
        id_card.scope_snapshot->>'reporter_position_code',
        id_card.scope_snapshot->>'reporter_type_code',
        id_card.scope_snapshot->>'reporter_designation_code'
      )
      and (authority.revoked_at is null or authority.revoked_at > id_card.issued_at)
  );

drop trigger if exists chowk_activate_reporter_id_cards_after_authority_ack
  on public.staff_credentials;
drop function if exists public.chowk_activate_reporter_id_cards_after_authority_ack();

create or replace function public.chowk_require_reporter_authority_before_id_card()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.credential_type = 'id_card'
      and new.role_snapshot = 'reporter'
      and not exists (
        select 1
        from public.staff_credentials authority
        where authority.subject_user_id_snapshot = new.subject_user_id_snapshot
          and authority.credential_type = 'authority_letter'
          and authority.status = 'active'
          and authority.acknowledged_at is not null
          and authority.valid_from <= current_date
          and authority.valid_until >= current_date
          and public.chowk_verify_staff_credential(authority.verification_token)->>'status' = 'active'
      ) then
    raise exception 'The reporter must acknowledge a current authority letter before an ID card is issued'
      using errcode = '23514';
  end if;
  return new;
end;
$$;
revoke all on function public.chowk_require_reporter_authority_before_id_card()
  from public, anon, authenticated;

drop trigger if exists chowk_require_reporter_authority_before_id_card
  on public.staff_credentials;
create trigger chowk_require_reporter_authority_before_id_card
  before insert on public.staff_credentials
  for each row execute function public.chowk_require_reporter_authority_before_id_card();

create or replace function public.chowk_notify_reporter_credential_issued()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  notification_title text;
  notification_message text;
begin
  if new.role_snapshot is distinct from 'reporter' then
    return new;
  end if;

  if new.credential_type = 'authority_letter' then
    notification_title := 'Reporter authority letter ready';
    notification_message := 'A newsroom administrator issued your authority letter. Sign in to your reporter desk to review and acknowledge it. Your Reporter ID card can be issued after you accept it.';
  elsif new.credential_type = 'id_card' then
    notification_title := 'Reporter ID card ready';
    notification_message := 'Your Reporter ID card has been issued. Sign in to your reporter desk to view or print it.';
  else
    return new;
  end if;

  insert into public.user_notifications(user_id, title, message, action, event_key)
  values (
    new.subject_user_id_snapshot,
    notification_title,
    notification_message,
    '/reporter',
    format('reporter-credential-issued:%s', new.id)
  )
  on conflict (user_id, event_key) do nothing;
  return new;
end;
$$;
revoke all on function public.chowk_notify_reporter_credential_issued()
  from public, anon, authenticated;

drop trigger if exists chowk_notify_reporter_credential_issued
  on public.staff_credentials;
create trigger chowk_notify_reporter_credential_issued
  after insert on public.staff_credentials
  for each row execute function public.chowk_notify_reporter_credential_issued();

commit;
