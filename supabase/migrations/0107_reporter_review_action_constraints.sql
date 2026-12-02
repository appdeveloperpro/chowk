do $migration$
declare
  review_function regprocedure :=
    'public.chowk_admin_review_reporter_application_scoped(bigint,text,text,text,text,boolean,jsonb,bigint)'::regprocedure;
  definition text;
  original_action constant text :=
    $original$or coalesce(requested_field ->> 'kind', '') not in ('correction', 'reupload', 'other')$original$;
  replacement_action constant text :=
    $replacement$or coalesce(requested_field ->> 'kind', '') not in ('correction', 'reupload')$replacement$;
  original_note constant text :=
    $original$if decision in ('rejected', 'needs_information')$original$;
  replacement_note constant text :=
    $replacement$if decision = 'rejected'$replacement$;
  original_note_message constant text :=
    $original$A clear applicant-facing note is required for this decision$original$;
  replacement_note_message constant text :=
    $replacement$A clear applicant-facing note is required for a rejection$replacement$;
begin
  definition := pg_get_functiondef(review_function);
  if position(original_action in definition) > 0 then
    perform public.chowk_org_patch_newsroom_function(
      review_function,
      original_action,
      replacement_action
    );
    definition := pg_get_functiondef(review_function);
  elsif position(replacement_action in definition) = 0 then
    raise exception 'Reporter review action validation could not be located';
  end if;

  if position(original_note in definition) > 0 then
    perform public.chowk_org_patch_newsroom_function(
      review_function,
      original_note,
      replacement_note
    );
    definition := pg_get_functiondef(review_function);
  elsif position(replacement_note in definition) = 0 then
    raise exception 'Reporter review note validation could not be located';
  end if;

  if position(original_note_message in definition) > 0 then
    perform public.chowk_org_patch_newsroom_function(
      review_function,
      original_note_message,
      replacement_note_message
    );
    definition := pg_get_functiondef(review_function);
  elsif position(replacement_note_message in definition) = 0 then
    raise exception 'Reporter review note message could not be located';
  end if;
end;
$migration$;

do $migration$
declare
  resubmit_function regprocedure :=
    'public.chowk_resubmit_reporter_application(bigint,bigint,bigint,jsonb,jsonb)'::regprocedure;
  definition text;
  original text := $original$  requested_names := array($original$;
  replacement text := $replacement$  if exists (
    select 1
    from jsonb_array_elements(request_row.review_requests) as request(value)
    where (
      coalesce(request.value ->> 'field', '') in (
        'profile_photo', 'aadhaar_front', 'aadhaar_back', 'pan_card', 'bank_proof'
      )
      and request.value ->> 'kind' is distinct from 'reupload'
    ) or (
      coalesce(request.value ->> 'field', '') not in (
        'profile_photo', 'aadhaar_front', 'aadhaar_back', 'pan_card', 'bank_proof'
      )
      and request.value ->> 'kind' is distinct from 'correction'
    )
  ) then
    raise exception 'This request contains an unsupported action. Contact the reviewer to submit a correction or reupload request.'
      using errcode = '22023';
  end if;
  requested_names := array($replacement$;
  replacement_marker constant text := $marker$This request contains an unsupported action.$marker$;
begin
  definition := pg_get_functiondef(resubmit_function);
  if position(replacement_marker in definition) = 0 then
    if position(original in definition) > 0 then
      perform public.chowk_org_patch_newsroom_function(
        resubmit_function,
        original,
        replacement
      );
    else
      raise exception 'Reporter resubmission action validation could not be located';
    end if;
  end if;
end;
$migration$;
