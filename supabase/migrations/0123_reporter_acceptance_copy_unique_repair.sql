begin;

create unique index if not exists staff_role_agreement_acceptance_copy_unique_idx
  on public.staff_role_agreement_acceptances(
    user_id, role, agreement_version_id, rendered_sha256
  )
  where rendered_sha256 is not null;

alter table public.staff_role_agreement_acceptances
  drop constraint if exists staff_role_agreement_acceptances_user_id_role_agreement_version_id_key;

commit;
