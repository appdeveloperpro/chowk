-- PostgreSQL checks EXECUTE permission on RLS helper functions even when the
-- published-article policy branch would otherwise allow an anonymous read.
grant execute on function public.chowk_org_can_access_article(text, uuid, uuid, text, bigint)
  to anon;
