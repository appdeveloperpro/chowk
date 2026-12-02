begin;

drop function if exists public.chowk_accept_current_reporter_agreement_with_document(
  text, text, text, text, text, text
);

drop function if exists public.chowk_submit_reporter_application_with_document(
  bigint, bigint, bigint, text, text, text, text, boolean, text, text
);

create function public.chowk_submit_reporter_application_with_document(
  target_state bigint,
  target_rto bigint,
  target_position bigint,
  accepted_version text,
  accepted_sha256 text,
  signer_name text,
  acceptance_statement text,
  details_confirmed boolean,
  target_document_sha256 text,
  target_document_path text
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
begin
  if nullif(trim(coalesce(accepted_version, '')), '') is not null
      or nullif(trim(coalesce(target_document_sha256, '')), '') is not null
      or nullif(trim(coalesce(target_document_path, '')), '') is not null then
    raise exception 'Reporter agreements are issued after application approval; submit the application without agreement acceptance'
      using errcode = '22023';
  end if;

  return public.chowk_submit_reporter_application(
    target_state,
    target_rto,
    target_position,
    accepted_version,
    accepted_sha256,
    signer_name,
    acceptance_statement,
    details_confirmed
  );
end;
$$;

revoke all on function public.chowk_submit_reporter_application_with_document(
  bigint, bigint, bigint, text, text, text, text, boolean, text, text
) from public, anon;
grant execute on function public.chowk_submit_reporter_application_with_document(
  bigint, bigint, bigint, text, text, text, text, boolean, text, text
) to authenticated;

notify pgrst, 'reload schema';

commit;
