begin;

create or replace function public.chowk_reporter_dashboard_summary()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  actor uuid := (select auth.uid());
begin
  perform public.chowk_reporter_require_access();
  return jsonb_build_object(
    'profile', coalesce((
      select to_jsonb(preferences) from public.reporter_profile_preferences preferences
      where preferences.user_id = actor
    ), '{}'::jsonb),
    'reporter_profile', (
      select to_jsonb(reporter) from public.reporter_profiles reporter where reporter.user_id = actor
    ),
    'assignment', (
      select to_jsonb(assignment)
        || jsonb_build_object(
          'state_name', state.state_name,
          'rto_code', rto.rto_code,
          'location_name', location.name,
          'position_name', position.name
        )
      from public.reporter_assignments assignment
      left join public.rto_offices rto on rto.id = assignment.rto_office_id
      left join public.states state on state.id = rto.state_id
      left join public.reporter_positions position on position.id = assignment.reporter_position_id
      left join public.locations location on location.id = (
        select details.coverage_area_id
        from public.reporter_applications application
        join public.reporter_application_private_details details
          on details.application_id = application.id
        where application.user_id = actor
        order by application.created_at desc
        limit 1
      )
      where assignment.user_id = actor and assignment.effective_to is null
      order by assignment.effective_from desc
      limit 1
    ),
    'pitches', coalesce((
      select jsonb_agg(to_jsonb(pitch) order by pitch.updated_at desc)
      from public.reporter_pitches pitch where pitch.user_id = actor
    ), '[]'::jsonb),
    'tasks', coalesce((
      select jsonb_agg(to_jsonb(task) order by task.due_at asc nulls last, task.created_at desc)
      from public.reporter_tasks task where task.user_id = actor
    ), '[]'::jsonb),
    'calendar', coalesce((
      select jsonb_agg(to_jsonb(event) order by event.starts_at asc)
      from public.reporter_calendar_events event
      where event.user_id = actor
        and event.starts_at >= now()
        and event.starts_at < now() + interval '30 days'
    ), '[]'::jsonb),
    'availability', coalesce((
      select jsonb_agg(to_jsonb(availability) order by availability.available_from desc)
      from (
        select * from public.reporter_availability
        where user_id = actor order by available_from desc limit 20
      ) availability
    ), '[]'::jsonb),
    'leave', coalesce((
      select jsonb_agg(to_jsonb(leave) order by leave.created_at desc)
      from (
        select * from public.reporter_leave_requests
        where user_id = actor order by created_at desc limit 20
      ) leave
    ), '[]'::jsonb),
    'expenses', coalesce((
      select jsonb_agg(to_jsonb(expense) order by expense.created_at desc)
      from (
        select * from public.reporter_expenses
        where user_id = actor order by created_at desc limit 50
      ) expense
    ), '[]'::jsonb),
    'payouts', coalesce((
      select jsonb_agg(to_jsonb(payout) order by payout.period_end desc)
      from (
        select * from public.reporter_payouts
        where user_id = actor order by period_end desc limit 24
      ) payout
    ), '[]'::jsonb),
    'training', coalesce((
      select jsonb_agg(jsonb_build_object(
        'training', to_jsonb(training),
        'completion', to_jsonb(completion)
      ) order by training.is_required desc, training.title asc)
      from public.reporter_training training
      left join public.reporter_training_completions completion
        on completion.training_id = training.id and completion.user_id = actor
      where training.is_active
    ), '[]'::jsonb),
    'tickets', coalesce((
      select jsonb_agg(jsonb_build_object(
        'ticket', to_jsonb(ticket),
        'messages', coalesce((
          select jsonb_agg(jsonb_build_object(
            'message', message.message,
            'created_at', message.created_at,
            'is_admin', sender.role in ('admin','super_admin')
          ) order by message.created_at asc)
          from public.reporter_support_messages message
          join public.profiles sender on sender.id = message.sender_user_id
          where message.ticket_id = ticket.id
        ), '[]'::jsonb)
      ) order by ticket.updated_at desc)
      from (
        select * from public.reporter_support_tickets
        where user_id = actor order by updated_at desc limit 50
      ) ticket
    ), '[]'::jsonb),
    'safety', coalesce((
      select jsonb_agg(to_jsonb(checkin) order by checkin.created_at desc)
      from (
        select * from public.reporter_safety_checkins
        where user_id = actor order by created_at desc limit 20
      ) checkin
    ), '[]'::jsonb),
    'activity', coalesce((
      select jsonb_agg(to_jsonb(activity) order by activity.created_at desc)
      from (
        select * from public.reporter_activity_events
        where user_id = actor order by created_at desc limit 50
      ) activity
    ), '[]'::jsonb),
    'story_analytics', jsonb_build_object(
      'published_by_month', coalesce((
        select jsonb_agg(jsonb_build_object(
          'label', to_char(month.month_start, 'Mon YY'),
          'count', month.published_count
        ) order by month.month_start)
        from (
          select month.month_start, count(article.id)::integer as published_count
          from generate_series(
            date_trunc('month', now()) - interval '11 months',
            date_trunc('month', now()),
            interval '1 month'
          ) month(month_start)
          left join public.articles article
            on article.author_id = actor
            and article.workflow_status = 'published'
            and article.published_at >= month.month_start
            and article.published_at < month.month_start + interval '1 month'
          group by month.month_start
        ) month
      ), '[]'::jsonb)
    )
  );
end;
$$;

revoke all on function public.chowk_reporter_dashboard_summary() from public, anon;
grant execute on function public.chowk_reporter_dashboard_summary() to authenticated;

commit;
