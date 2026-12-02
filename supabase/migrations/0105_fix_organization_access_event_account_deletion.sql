begin;

alter table public.organization_people_access_events
  alter column relationship_id drop not null;

do $$
declare
  existing_constraint record;
begin
  for existing_constraint in
    select constraint_row.conname
    from pg_constraint constraint_row
    where constraint_row.contype = 'f'
      and constraint_row.conrelid = 'public.organization_people_access_events'::regclass
      and constraint_row.confrelid = 'public.organization_people'::regclass
  loop
    execute format(
      'alter table public.organization_people_access_events drop constraint %I',
      existing_constraint.conname
    );
  end loop;
end;
$$;

alter table public.organization_people_access_events
  add constraint organization_people_access_events_relationship_scope_fkey
  foreign key (relationship_id, organization_id)
  references public.organization_people(id, organization_id)
  on delete set null (relationship_id);

commit;
