begin;

do $$
declare
  review_function regprocedure :=
    'public.chowk_admin_review_reporter_application_scoped(bigint,text,text,text,text,boolean,jsonb,bigint)'::regprocedure;
  function_definition text;
  old_fragment text := $old$
    select 1 from jsonb_array_elements(requested_fields) as request(item)
    group by item ->> 'field' having count(*) > 1
$old$;
  new_fragment text := $new$
    select 1
    from jsonb_array_elements(requested_fields) as request_value(value)
    group by request_value.value ->> 'field'
    having count(*) > 1
$new$;
begin
  function_definition := pg_catalog.pg_get_functiondef(review_function);

  if position(new_fragment in function_definition) > 0 then
    null;
  elsif position(old_fragment in function_definition) = 0 then
    raise exception 'Could not find the ambiguous review-request validation in the reporter review function';
  else
    execute replace(function_definition, old_fragment, new_fragment);
  end if;
end;
$$;

commit;
