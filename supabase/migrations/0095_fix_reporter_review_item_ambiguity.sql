begin;

do $$
declare
  review_function regprocedure :=
    'public.chowk_admin_review_reporter_application_scoped(bigint,text,text,text,text,boolean,jsonb,bigint)'::regprocedure;
  function_definition text;
  old_alias_pattern constant text := $pattern$
    [[:space:]]*as[[:space:]]+request[[:space:]]*[(][[:space:]]*item[[:space:]]*[)]
$pattern$;
  new_alias_pattern constant text := $pattern$
    [[:space:]]*as[[:space:]]+request_value[[:space:]]*[(][[:space:]]*value[[:space:]]*[)]
$pattern$;
  old_group_pattern constant text := $pattern$
    [[:space:]]*group[[:space:]]+by[[:space:]]+item[[:space:]]*->[[:space:]]*>[[:space:]]*'field'
$pattern$;
  new_group_pattern constant text := $pattern$
    [[:space:]]*group[[:space:]]+by[[:space:]]+request_value[.]value[[:space:]]*->[[:space:]]*>[[:space:]]*'field'
$pattern$;
  alias_replaced boolean := false;
  group_replaced boolean := false;
begin
  function_definition := pg_catalog.pg_get_functiondef(review_function);

  if function_definition ~* old_alias_pattern then
    function_definition := pg_catalog.regexp_replace(
      function_definition,
      old_alias_pattern,
      $replacement$ as request_value(value)$replacement$,
      'i'
    );
    alias_replaced := true;
  elsif function_definition !~* new_alias_pattern then
    raise exception 'Could not find the reporter review request alias to repair';
  end if;

  if function_definition ~* old_group_pattern then
    function_definition := pg_catalog.regexp_replace(
      function_definition,
      old_group_pattern,
      $replacement$ group by request_value.value ->> 'field'$replacement$,
      'i'
    );
    group_replaced := true;
  elsif function_definition !~* new_group_pattern then
    raise exception 'Could not find the reporter review request grouping to repair';
  end if;

  if alias_replaced or group_replaced then
    execute function_definition;
  end if;
end;
$$;

commit;
