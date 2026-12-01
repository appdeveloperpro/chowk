create table if not exists public.article_likes (
  article_id bigint not null references public.articles(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (article_id, user_id)
);

alter table public.article_likes enable row level security;
grant select, insert, delete on public.article_likes to authenticated;

drop policy if exists "Users read own article likes" on public.article_likes;
create policy "Users read own article likes"
on public.article_likes for select to authenticated
using (user_id = (select auth.uid()));

drop policy if exists "Users like articles as themselves" on public.article_likes;
create policy "Users like articles as themselves"
on public.article_likes for insert to authenticated
with check (user_id = (select auth.uid()));

drop policy if exists "Users remove own article likes" on public.article_likes;
create policy "Users remove own article likes"
on public.article_likes for delete to authenticated
using (user_id = (select auth.uid()));

alter table public.article_reports
  add column if not exists attachment_path text;

alter table public.article_reports
  add column if not exists reporter_name text not null default '',
  add column if not exists reporter_email text not null default '',
  add column if not exists reporter_phone text not null default '';

create index if not exists comments_article_approved_created_idx
  on public.comments(article_id, created_at desc)
  where is_approved;

create or replace function public.chowk_article_feedback(target_article bigint)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  result jsonb;
begin
  if not exists (
    select 1 from public.articles
    where id = target_article
      and status = 'published'
      and published_at <= now()
  ) then
    raise exception 'Published article not found' using errcode = 'P0002';
  end if;

  select jsonb_build_object(
    'likes_count', (
      select count(*) from public.article_likes
      where article_id = target_article
    ),
    'liked', exists (
      select 1 from public.article_likes
      where article_id = target_article
        and user_id = (select auth.uid())
    ),
    'comments_count', (
      select count(*) from public.comments
      where article_id = target_article
        and is_approved
    ),
    'comments', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', recent.id,
        'content', recent.content,
        'created_at', recent.created_at,
        'name', recent.name
      ) order by recent.created_at asc)
      from (
        select comment.id, comment.content, comment.created_at,
          coalesce(nullif(profile.full_name, ''), 'Reader') as name
        from public.comments comment
        left join public.profiles profile on profile.id = comment.user_id
        where comment.article_id = target_article
          and comment.is_approved
        order by comment.created_at desc, comment.id desc
        limit 50
      ) recent
    ), '[]'::jsonb)
  ) into result;

  return result;
end;
$$;

revoke all on function public.chowk_article_feedback(bigint) from public;
grant execute on function public.chowk_article_feedback(bigint) to anon, authenticated;

create or replace function public.chowk_set_article_like(target_article bigint, target_liked boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor uuid;
begin
  actor := (select auth.uid());
  if actor is null then
    raise exception 'Sign in to like articles' using errcode = '42501';
  end if;
  if target_liked is null then
    raise exception 'Choose whether to like the article' using errcode = '22023';
  end if;
  if not exists (
    select 1 from public.articles
    where id = target_article
      and status = 'published'
      and published_at <= now()
  ) then
    raise exception 'Published article not found' using errcode = 'P0002';
  end if;

  if target_liked then
    insert into public.article_likes(article_id, user_id)
    values (target_article, actor)
    on conflict (article_id, user_id) do nothing;
  else
    delete from public.article_likes
    where article_id = target_article
      and user_id = actor;
  end if;

  return jsonb_build_object(
    'liked', target_liked,
    'likes_count', (
      select count(*) from public.article_likes
      where article_id = target_article
    )
  );
end;
$$;

revoke all on function public.chowk_set_article_like(bigint, boolean) from public, anon;
grant execute on function public.chowk_set_article_like(bigint, boolean) to authenticated;

drop policy if exists "Staff review reports" on public.article_reports;
create policy "Staff review reports"
on public.article_reports for select to authenticated
using (
  (select public.chowk_has_any_role(array['moderator', 'editor', 'admin', 'super_admin']))
  or (select public.chowk_org_user_has_capability('newsroom.reports.manage'))
);

drop policy if exists "Staff update reports" on public.article_reports;
create policy "Staff update reports"
on public.article_reports for update to authenticated
using (
  (select public.chowk_has_any_role(array['moderator', 'editor', 'admin', 'super_admin']))
  or (select public.chowk_org_user_has_capability('newsroom.reports.manage'))
)
with check (
  (select public.chowk_has_any_role(array['moderator', 'editor', 'admin', 'super_admin']))
  or (select public.chowk_org_user_has_capability('newsroom.reports.manage'))
);

insert into storage.buckets(id, name, public, file_size_limit, allowed_mime_types)
values (
  'chowk-article-reports',
  'chowk-article-reports',
  false,
  5242880,
  array['image/jpeg', 'image/png', 'image/webp', 'application/pdf']
)
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Users upload their own article report proof"
  on storage.objects;
create policy "Users upload their own article report proof"
on storage.objects for insert to authenticated
with check (
  bucket_id = 'chowk-article-reports'
  and (storage.foldername(name))[1] = 'reports'
  and (storage.foldername(name))[2] = (select auth.uid())::text
);

drop policy if exists "Reporters and moderators view article report proof"
  on storage.objects;
create policy "Reporters and moderators view article report proof"
on storage.objects for select to authenticated
using (
  bucket_id = 'chowk-article-reports'
  and (
    (storage.foldername(name))[2] = (select auth.uid())::text
    or (select public.chowk_has_any_role(array['moderator', 'editor', 'admin', 'super_admin']))
    or (select public.chowk_org_user_has_capability('newsroom.reports.manage'))
  )
);

drop policy if exists "Users remove their own article report proof"
  on storage.objects;
create policy "Users remove their own article report proof"
on storage.objects for delete to authenticated
using (
  bucket_id = 'chowk-article-reports'
  and (storage.foldername(name))[2] = (select auth.uid())::text
);
