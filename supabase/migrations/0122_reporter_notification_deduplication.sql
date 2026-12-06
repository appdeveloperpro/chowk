begin;

create or replace function public.chowk_canonicalize_reporter_agreement_notification()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  assignment_id_value bigint;
  agreement_version_id_value uuid;
begin
  if new.action is distinct from '/reporter'
      or new.title is distinct from 'Reporter job agreement ready'
      or new.event_key is null
      or new.event_key !~ '^reporter-job-agreement-assignment:[0-9]+$' then
    return new;
  end if;

  assignment_id_value := substring(
    new.event_key from '^reporter-job-agreement-assignment:([0-9]+)$'
  )::bigint;
  select assignment.agreement_version_id
    into agreement_version_id_value
  from public.reporter_job_agreement_assignments assignment
  where assignment.id = assignment_id_value
    and assignment.user_id = new.user_id;

  if agreement_version_id_value is not null then
    new.event_key := format(
      'reporter-job-agreement-version:%s',
      agreement_version_id_value
    );
  end if;
  return new;
end;
$$;
revoke all on function public.chowk_canonicalize_reporter_agreement_notification()
  from public, anon, authenticated;

drop trigger if exists chowk_canonicalize_reporter_agreement_notification
  on public.user_notifications;
create trigger chowk_canonicalize_reporter_agreement_notification
  before insert on public.user_notifications
  for each row execute function public.chowk_canonicalize_reporter_agreement_notification();

commit;
