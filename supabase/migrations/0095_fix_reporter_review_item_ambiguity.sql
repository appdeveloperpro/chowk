begin;

do $$
declare
  review_function regprocedure :=
    'public.chowk_admin_review_reporter_application_scoped(bigint,text,text,text,text,boolean,jsonb,bigint)'::regprocedure;
  function_definition text;
  old_pattern constant text := $pattern$
    [[:space:]]*select[[:space:]]+1[[:space:]]+from[[:space:]]+jsonb_array_elements[[:space:]]*\([[:space:]]*requested_fields[[:space:]]*\)[[:space:]]+as[[:space:]]+request[[:space:]]*\([[:space:]]*item[[:space:]]*\)[[:space:]]+group[[:space:]]+by[[:space:]]+item[[:space:]]*->[[:space:]]*>[[:space:]]*'field'[[:space:]]+having[[:space:]]+count\(\*\)[[:space:]]*>[[:space:]]*1
$pattern$;
  new_pattern constant text := $pattern$
    [[:space:]]*request_value[[:space:]]*\([[:space:]]*value[[:space:]]*\)[[:space:]]+group[[:space:]]+by[[:space:]]+request_value\.value[[:space:]]*->[[:space:]]*>[[:space:]]*'field'[[:space:]]+having[[:space:]]+count\(\*\)[[:space:]]*>[[:space:]]*1
$pattern$;
  new_fragment text := $new$
    select 1
    from jsonb_array_elements(requested_fields) as request_value(value)
    group by request_value.value ->> 'field'
    having count(*) > 1
$new$;
begin
  function_definition := pg_catalog.pg_get_functiondef(review_function);

  if function_definition ~* new_pattern then
    null;
  elsif function_definition !~* old_pattern then
    raise exception 'Could not find the ambiguous review-request validation in the reporter review function';
  else
    function_definition := pg_catalog.regexp_replace(
      function_definition, old_pattern, new_fragment, 'i'
    );
    execute function_definition;
  end if;
end;
$$;

commit;
