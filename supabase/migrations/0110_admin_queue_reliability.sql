alter table public.admin_notifications
  drop constraint if exists admin_notifications_event_type_check;

alter table public.admin_notifications
  add constraint admin_notifications_event_type_check
  check (event_type in (
    'reporter_application_submitted',
    'reporter_application_resubmitted',
    'staff_onboarding_submitted',
    'article_submitted',
    'opinion_submitted',
    'comment_submitted',
    'article_report_submitted',
    'stale_item_reminder'
  ));

create table if not exists public.admin_queue_refresh_state (
  recipient_id uuid not null references public.profiles(id) on delete cascade,
  section_key text not null check (section_key in (
    'applications', 'articles', 'opinion-submissions', 'comments', 'reports'
  )),
  generation bigint not null default 0 check (generation >= 0),
  updated_at timestamptz not null default now(),
  primary key (recipient_id, section_key)
);

alter table public.admin_queue_refresh_state enable row level security;
revoke all on public.admin_queue_refresh_state from public, anon, authenticated;
grant select on public.admin_queue_refresh_state to authenticated;

drop policy if exists "Admins read their queue refresh state"
  on public.admin_queue_refresh_state;
create policy "Admins read their queue refresh state"
  on public.admin_queue_refresh_state for select to authenticated
  using (recipient_id = (select auth.uid()));

create or replace function public.chowk_bump_admin_queue_refresh(
  target_recipient uuid,
  target_section text
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  next_generation bigint;
begin
  insert into public.admin_queue_refresh_state as current_state (
    recipient_id, section_key, generation, updated_at
  )
  values (target_recipient, target_section, 1, now())
  on conflict (recipient_id, section_key) do update
    set generation = current_state.generation + 1,
        updated_at = now()
  returning generation into next_generation;

  perform pg_notify(
    'chowk_admin_notifications',
    jsonb_build_object(
      'type', 'queue_changed',
      'recipient_id', target_recipient,
      'section_key', target_section,
      'generation', next_generation
    )::text
  );
  return next_generation;
end;
$$;

create or replace function public.chowk_reporter_application_location_path(
  target_application_id bigint
)
returns bigint[]
language sql
stable
security definer
set search_path = ''
as $$
  with recursive target_locations(location_id) as (
    select details.coverage_area_id
    from public.reporter_applications application
    join public.reporter_application_private_details details
      on details.application_id = application.id
    join public.rto_offices office on office.id = application.rto_office_id
    where application.id = target_application_id
      and details.coverage_area_id is not null
      and exists (
        with recursive ancestors(id, parent_id, visited) as (
          select location.id, location.parent_id, array[location.id]
          from public.locations location
          where location.id = details.coverage_area_id
          union all
          select parent.id, parent.parent_id, ancestors.visited || parent.id
          from ancestors
          join public.locations parent on parent.id = ancestors.parent_id
          where not parent.id = any(ancestors.visited)
        )
        select 1 from ancestors where id = office.location_id
      )
    union
    select office.location_id
    from public.reporter_applications application
    join public.rto_offices office on office.id = application.rto_office_id
    where application.id = target_application_id
      and office.location_id is not null
      and not exists (
        select 1
        from public.reporter_application_private_details details
        where details.application_id = application.id
          and details.coverage_area_id is not null
      )
  ),
  location_path(id, parent_id, visited) as (
    select location.id, location.parent_id, array[location.id]
    from target_locations target
    join public.locations location on location.id = target.location_id
    union all
    select parent.id, parent.parent_id, path.visited || parent.id
    from location_path path
    join public.locations parent on parent.id = path.parent_id
    where not parent.id = any(path.visited)
  )
  select array_agg(distinct id) from location_path;
$$;

create or replace function public.chowk_refresh_reporter_application_queue()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  target_location_path bigint[];
  recipient record;
begin
  if tg_op = 'INSERT' then
    if new.status <> 'pending' then return new; end if;
  elsif old.status is not distinct from new.status then
    return new;
  end if;

  target_location_path :=
    public.chowk_reporter_application_location_path(new.id);

  for recipient in
    select eligible.recipient_id
    from public.chowk_admin_notification_recipients(
      array['reporters.applications.review']::text[],
      new.user_id,
      target_location_path
    ) eligible
  loop
    perform public.chowk_bump_admin_queue_refresh(
      recipient.recipient_id,
      'applications'
    );
  end loop;

  return new;
end;
$$;

drop trigger if exists chowk_admin_refresh_reporter_application_queue
  on public.reporter_applications;
create constraint trigger chowk_admin_refresh_reporter_application_queue
after insert or update on public.reporter_applications
deferrable initially deferred
for each row execute function public.chowk_refresh_reporter_application_queue();

create or replace function public.chowk_refresh_staff_onboarding_queue()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  recipient record;
begin
  if tg_op = 'INSERT' then
    if new.status <> 'submitted' then return new; end if;
  elsif old.status is not distinct from new.status then
    return new;
  end if;

  for recipient in
    select eligible.recipient_id
    from public.chowk_admin_notification_recipients(
      array['reporters.manage', 'newsroom.people.manage']::text[],
      new.user_id
    ) eligible
  loop
    perform public.chowk_bump_admin_queue_refresh(
      recipient.recipient_id,
      'applications'
    );
  end loop;

  return new;
end;
$$;

drop trigger if exists chowk_admin_refresh_staff_onboarding_queue
  on public.staff_onboarding;
create trigger chowk_admin_refresh_staff_onboarding_queue
after insert or update of status on public.staff_onboarding
for each row execute function public.chowk_refresh_staff_onboarding_queue();

create or replace function public.chowk_refresh_article_review_queue()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  recipient record;
begin
  if tg_op = 'INSERT' then
    if new.workflow_status not in ('submitted', 'moderator_review', 'editor_review') then
      return new;
    end if;
  else
    if old.workflow_status is not distinct from new.workflow_status
        and old.assigned_to is not distinct from new.assigned_to
        and old.reporting_location_id is not distinct from new.reporting_location_id then
      return new;
    end if;
    if old.workflow_status not in ('submitted', 'moderator_review', 'editor_review')
        and new.workflow_status not in ('submitted', 'moderator_review', 'editor_review') then
      return new;
    end if;
  end if;

  for recipient in
    select eligible.recipient_id
    from public.chowk_admin_notification_recipients(
      array['newsroom.articles.read']::text[]
    ) eligible
  loop
    perform public.chowk_bump_admin_queue_refresh(
      recipient.recipient_id,
      'articles'
    );
  end loop;
  return new;
end;
$$;

drop trigger if exists chowk_admin_refresh_article_review_queue
  on public.article_workflow_events;
drop trigger if exists chowk_admin_refresh_article_review_queue
  on public.articles;
create trigger chowk_admin_refresh_article_review_queue
after insert or update of workflow_status, assigned_to, reporting_location_id on public.articles
for each row execute function public.chowk_refresh_article_review_queue();

create or replace function public.chowk_refresh_opinion_review_queue()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  recipient record;
begin
  if tg_op = 'INSERT' then
    if new.status <> 'submitted' then return new; end if;
  elsif old.status is not distinct from new.status then
    return new;
  end if;

  for recipient in
    select eligible.recipient_id
    from public.chowk_admin_notification_recipients(
      array['newsroom.opinion.review']::text[]
    ) eligible
  loop
    perform public.chowk_bump_admin_queue_refresh(
      recipient.recipient_id,
      'opinion-submissions'
    );
  end loop;
  return new;
end;
$$;

drop trigger if exists chowk_admin_refresh_opinion_review_queue
  on public.opinion_submissions;
create trigger chowk_admin_refresh_opinion_review_queue
after insert or update of status on public.opinion_submissions
for each row execute function public.chowk_refresh_opinion_review_queue();

create or replace function public.chowk_refresh_comment_review_queue()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  recipient record;
begin
  if tg_op = 'INSERT' then
    if new.is_approved then return new; end if;
  elsif old.is_approved is not distinct from new.is_approved then
    return new;
  end if;

  for recipient in
    select eligible.recipient_id
    from public.chowk_admin_notification_recipients(
      array['newsroom.comments.moderate']::text[],
      new.user_id
    ) eligible
  loop
    perform public.chowk_bump_admin_queue_refresh(
      recipient.recipient_id,
      'comments'
    );
  end loop;
  return new;
end;
$$;

drop trigger if exists chowk_admin_refresh_comment_review_queue
  on public.comments;
create trigger chowk_admin_refresh_comment_review_queue
after insert or update of is_approved on public.comments
for each row execute function public.chowk_refresh_comment_review_queue();

create or replace function public.chowk_refresh_article_report_queue()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  recipient record;
begin
  if tg_op = 'INSERT' then
    if new.status <> 'open' then return new; end if;
  elsif old.status is not distinct from new.status then
    return new;
  end if;

  for recipient in
    select eligible.recipient_id
    from public.chowk_admin_notification_recipients(
      array['newsroom.reports.manage']::text[],
      new.reporter_id
    ) eligible
  loop
    perform public.chowk_bump_admin_queue_refresh(
      recipient.recipient_id,
      'reports'
    );
  end loop;
  return new;
end;
$$;

drop trigger if exists chowk_admin_refresh_article_report_queue
  on public.article_reports;
create trigger chowk_admin_refresh_article_report_queue
after insert or update of status on public.article_reports
for each row execute function public.chowk_refresh_article_report_queue();

create or replace function public.chowk_try_emit_admin_notification(
  target_recipient uuid,
  target_event_key text,
  target_title text,
  target_message text,
  target_section text,
  target_workflow_tab text,
  target_entity_type text,
  target_entity_id text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  inserted_id bigint;
begin
  insert into public.admin_notifications (
    recipient_id, event_key, event_type, title, message,
    section_key, workflow_tab, entity_type, entity_id
  )
  values (
    target_recipient, target_event_key, 'stale_item_reminder', target_title,
    target_message, target_section, target_workflow_tab, target_entity_type,
    target_entity_id
  )
  on conflict (recipient_id, event_key) do nothing
  returning id into inserted_id;

  if inserted_id is null then return false; end if;

  perform pg_notify(
    'chowk_admin_notifications',
    jsonb_build_object(
      'type', 'notification',
      'notification_id', inserted_id,
      'recipient_id', target_recipient
    )::text
  );
  return true;
end;
$$;

create or replace function public.chowk_enqueue_stale_admin_notification_reminders()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  item record;
  recipient record;
  target_location_path bigint[];
  inserted_count integer := 0;
begin
  for item in
    select application.id, application.user_id, application.updated_at
    from public.reporter_applications application
    where application.status = 'pending'
      and application.updated_at <= now() - interval '24 hours'
  loop
    target_location_path :=
      public.chowk_reporter_application_location_path(item.id);
    for recipient in
      select eligible.recipient_id
      from public.chowk_admin_notification_recipients(
        array['reporters.applications.review']::text[],
        item.user_id,
        target_location_path
      ) eligible
    loop
      if public.chowk_try_emit_admin_notification(
        recipient.recipient_id,
        format('stale:reporter-application:%s', item.id),
        'Reporter application still awaiting review',
        format('Reporter application #%s has been waiting for review for over 24 hours.', item.id),
        'applications',
        'reporter',
        'reporter_application',
        item.id::text
      ) then
        inserted_count := inserted_count + 1;
      end if;
    end loop;
  end loop;

  if public.chowk_org_module_is_enabled('newsroom') then
    for item in
      select onboarding.user_id, coalesce(onboarding.submitted_at, onboarding.updated_at) as submitted_at
      from public.staff_onboarding onboarding
      where onboarding.status = 'submitted'
        and coalesce(onboarding.submitted_at, onboarding.updated_at)
          <= now() - interval '24 hours'
    loop
      for recipient in
        select eligible.recipient_id
        from public.chowk_admin_notification_recipients(
          array['reporters.manage', 'newsroom.people.manage']::text[],
          item.user_id
        ) eligible
      loop
        if public.chowk_try_emit_admin_notification(
          recipient.recipient_id,
          format('stale:staff-onboarding:%s', item.user_id),
          'Staff onboarding still awaiting review',
          'A newsroom staff profile has been waiting for review for over 24 hours.',
          'applications',
          'newsroom',
          'staff_onboarding',
          item.user_id::text
        ) then
          inserted_count := inserted_count + 1;
        end if;
      end loop;
    end loop;
  end if;

  for item in
    select article.id, article.author_id, article.workflow_status,
      coalesce(article.workflow_updated_at, article.submitted_at, article.updated_at) as waiting_since
    from public.articles article
    where article.workflow_status in ('submitted', 'moderator_review', 'editor_review')
      and coalesce(article.workflow_updated_at, article.submitted_at, article.updated_at)
        <= now() - interval '24 hours'
  loop
    for recipient in
      select eligible.recipient_id
      from public.chowk_admin_notification_recipients(
        array['newsroom.articles.read']::text[],
        item.author_id
      ) eligible
    loop
      if public.chowk_try_emit_admin_notification(
        recipient.recipient_id,
        format('stale:article:%s', item.id),
        'Story still awaiting editorial review',
        format('Story #%s has been waiting in the editorial queue for over 24 hours.', item.id),
        'articles',
        null,
        'article',
        item.id::text
      ) then
        inserted_count := inserted_count + 1;
      end if;
    end loop;
  end loop;

  if public.chowk_org_module_is_enabled('newsroom') then
    for item in
      select submission.id, submission.updated_at
      from public.opinion_submissions submission
      where submission.status = 'submitted'
        and submission.updated_at <= now() - interval '24 hours'
    loop
      for recipient in
        select eligible.recipient_id
        from public.chowk_admin_notification_recipients(
          array['newsroom.opinion.review']::text[]
        ) eligible
      loop
        if public.chowk_try_emit_admin_notification(
          recipient.recipient_id,
          format('stale:opinion-submission:%s', item.id),
          'Reader opinion still awaiting review',
          format('Reader contribution #%s has been waiting for review for over 24 hours.', item.id),
          'opinion-submissions',
          null,
          'opinion_submission',
          item.id::text
        ) then
          inserted_count := inserted_count + 1;
        end if;
      end loop;
    end loop;

    for item in
      select comment_row.id, comment_row.user_id, comment_row.created_at
      from public.comments comment_row
      where not comment_row.is_approved
        and comment_row.created_at <= now() - interval '24 hours'
    loop
      for recipient in
        select eligible.recipient_id
        from public.chowk_admin_notification_recipients(
          array['newsroom.comments.moderate']::text[],
          item.user_id
        ) eligible
      loop
        if public.chowk_try_emit_admin_notification(
          recipient.recipient_id,
          format('stale:comment:%s', item.id),
          'Comment still awaiting moderation',
          format('Comment #%s has been waiting for moderation for over 24 hours.', item.id),
          'comments',
          null,
          'comment',
          item.id::text
        ) then
          inserted_count := inserted_count + 1;
        end if;
      end loop;
    end loop;

    for item in
      select report.id, report.reporter_id, report.created_at
      from public.article_reports report
      where report.status = 'open'
        and report.created_at <= now() - interval '24 hours'
    loop
      for recipient in
        select eligible.recipient_id
        from public.chowk_admin_notification_recipients(
          array['newsroom.reports.manage']::text[],
          item.reporter_id
        ) eligible
      loop
        if public.chowk_try_emit_admin_notification(
          recipient.recipient_id,
          format('stale:article-report:%s', item.id),
          'Story report still awaiting review',
          format('Story report #%s has been waiting for review for over 24 hours.', item.id),
          'reports',
          null,
          'article_report',
          item.id::text
        ) then
          inserted_count := inserted_count + 1;
        end if;
      end loop;
    end loop;
  end if;

  return inserted_count;
end;
$$;

create or replace function public.chowk_admin_notification_inbox(target_limit integer default 40)
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select jsonb_build_object(
    'notifications',
    coalesce((
      select jsonb_agg(to_jsonb(notification_row) order by notification_row.created_at desc, notification_row.id desc)
      from (
        select id, event_type, title, message, section_key, workflow_tab,
          entity_type, entity_id, created_at, read_at
        from public.admin_notifications
        where recipient_id = (select auth.uid())
        order by created_at desc, id desc
        limit greatest(1, least(coalesce(target_limit, 40), 100))
      ) notification_row
    ), '[]'::jsonb),
    'unread_count',
    (
      select count(*)
      from public.admin_notifications
      where recipient_id = (select auth.uid()) and read_at is null
    ),
    'queue_versions',
    coalesce((
      select jsonb_object_agg(state.section_key, state.generation)
      from public.admin_queue_refresh_state state
      where state.recipient_id = (select auth.uid())
    ), '{}'::jsonb)
  );
$$;

revoke all on function public.chowk_bump_admin_queue_refresh(uuid, text)
  from public, anon, authenticated;
revoke all on function public.chowk_reporter_application_location_path(bigint)
  from public, anon, authenticated;
revoke all on function public.chowk_refresh_reporter_application_queue()
  from public, anon, authenticated;
revoke all on function public.chowk_refresh_staff_onboarding_queue()
  from public, anon, authenticated;
revoke all on function public.chowk_refresh_article_review_queue()
  from public, anon, authenticated;
revoke all on function public.chowk_refresh_opinion_review_queue()
  from public, anon, authenticated;
revoke all on function public.chowk_refresh_comment_review_queue()
  from public, anon, authenticated;
revoke all on function public.chowk_refresh_article_report_queue()
  from public, anon, authenticated;
revoke all on function public.chowk_try_emit_admin_notification(uuid, text, text, text, text, text, text, text)
  from public, anon, authenticated;
revoke all on function public.chowk_enqueue_stale_admin_notification_reminders()
  from public, anon, authenticated;
revoke all on function public.chowk_admin_notification_inbox(integer)
  from public, anon;

grant execute on function public.chowk_admin_notification_inbox(integer)
  to authenticated;

notify pgrst, 'reload schema';
