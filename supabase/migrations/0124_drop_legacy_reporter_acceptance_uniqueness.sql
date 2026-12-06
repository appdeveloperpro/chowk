begin;

do $$
declare
  legacy_constraint text;
begin
  for legacy_constraint in
    select constraint_row.conname
    from pg_catalog.pg_constraint constraint_row
    where constraint_row.conrelid =
        'public.staff_role_agreement_acceptances'::regclass
      and constraint_row.contype = 'u'
      and pg_catalog.pg_get_constraintdef(constraint_row.oid) =
        'UNIQUE (user_id, role, agreement_version_id)'
  loop
    execute pg_catalog.format(
      'alter table public.staff_role_agreement_acceptances drop constraint %I',
      legacy_constraint
    );
  end loop;
end;
$$;

commit;
