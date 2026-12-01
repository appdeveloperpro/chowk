begin;

alter table public.reporter_designations
  add column if not exists reporter_type_id bigint
    references public.reporter_types(id) on delete restrict;

update public.reporter_designations designation
set reporter_type_id = reporter_type.id
from public.reporter_types reporter_type
where designation.reporter_type_id is null
  and designation.name = reporter_type.name;

create index if not exists reporter_designations_reporter_type_idx
  on public.reporter_designations(reporter_type_id);

create or replace function public.chowk_admin_review_reporter_application_scoped(
  target_application bigint,
  decision text,
  note text,
  signer_name text,
  signer_designation text,
  signature_accepted boolean,
  requested_fields jsonb,
  target_designation bigint,
  target_type bigint
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid := (select auth.uid());
  mapped_reporter_type bigint;
begin
  if actor is null or not public.chowk_user_can_review_reporter_application(target_application) then
    raise exception 'You are not assigned to review this application location'
      using errcode = '42501';
  end if;
  if decision is null or decision not in ('approved', 'rejected', 'needs_information') then
    raise exception 'Choose a valid review decision' using errcode = '22023';
  end if;

  if decision = 'approved' then
    select designation.reporter_type_id
    into mapped_reporter_type
    from public.reporter_designations designation
    join public.reporter_types reporter_type
      on reporter_type.id = designation.reporter_type_id
      and reporter_type.is_active
    where designation.id = target_designation
      and designation.is_active;

    if mapped_reporter_type is null then
      raise exception 'Choose a reporter designation linked to an active reporter ID category'
        using errcode = '22023';
    end if;
    update public.reporter_applications
    set reporter_type_id = mapped_reporter_type
    where id = target_application
      and status in ('pending', 'needs_information');
    if not found then
      raise exception 'Only an application awaiting review can be approved' using errcode = '23514';
    end if;
  elsif target_type is not null then
    raise exception 'The reporter ID category is assigned by the selected designation'
      using errcode = '22023';
  end if;

  perform public.chowk_admin_review_reporter_application_scoped(
    target_application,
    decision,
    note,
    signer_name,
    signer_designation,
    signature_accepted,
    requested_fields,
    target_designation
  );
end;
$$;

commit;
