begin;

grant execute on function public.chowk_verify_staff_credential(text)
  to authenticated;

commit;
