begin;

drop policy if exists "Reporters read own uploaded newsroom assets"
  on public.newsroom_assets;
create policy "Reporters read own uploaded newsroom assets"
on public.newsroom_assets for select to authenticated
using (
  created_by = (select auth.uid())
  and (select public.chowk_has_any_role(array['reporter']))
);

drop policy if exists "Reporters add own newsroom assets"
  on public.newsroom_assets;
create policy "Reporters add own newsroom assets"
on public.newsroom_assets for insert to authenticated
with check (
  created_by = (select auth.uid())
  and (storage.foldername(storage_path))[1] = (select auth.uid())::text
  and (select public.chowk_has_any_role(array['reporter']))
);

create or replace function public.chow_workspace_create_article_with_asset_thumbnail(
  article_title text,
  article_slug text,
  article_excerpt text default '',
  article_content text default '',
  article_category_id bigint default null,
  article_image_url text default null,
  article_video_url text default null,
  article_audio_url text default null,
  article_reporting_location_id bigint default null,
  article_content_type text default 'news',
  article_news_priority text default 'routine',
  article_reporting_sources text default '',
  article_reporting_evidence text default '',
  article_contact_status text default null,
  article_contact_notes text default '',
  article_author_disclosure text default '',
  article_breaking_review_note text default '',
  article_thumbnail_url text default null
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  saved_id bigint;
begin
  if article_thumbnail_url is not null and not exists (
    select 1
    from public.newsroom_assets asset
    where asset.storage_path = article_thumbnail_url
      and asset.asset_type in ('image', 'video_thumbnail')
      and asset.status = 'active'
      and (
        public.chow_org_user_has_capability('newsroom.media.manage')
        or (
          public.chowk_has_any_role(array['reporter'])
          and asset.created_by = (select auth.uid())
        )
      )
  ) then
    raise exception 'Choose an active image from the Asset Library'
      using errcode = '42501';
  end if;

  saved_id := public.chow_workspace_create_article_with_metadata(
    article_title, article_slug, article_excerpt, article_content, article_category_id,
    article_image_url, article_video_url, article_audio_url, article_reporting_location_id,
    article_content_type, article_news_priority, article_reporting_sources,
    article_reporting_evidence, article_contact_status, article_contact_notes,
    article_author_disclosure, article_breaking_review_note
  );
  update public.articles
  set thumbnail_url = article_thumbnail_url
  where id = saved_id;
  return saved_id;
end;
$$;

create or replace function public.chow_workspace_update_article_with_asset_thumbnail(
  target_article bigint,
  article_title text,
  article_slug text,
  article_excerpt text default '',
  article_content text default '',
  article_category_id bigint default null,
  article_image_url text default null,
  article_video_url text default null,
  article_audio_url text default null,
  article_reporting_location_id bigint default null,
  change_reason text default '',
  article_content_type text default 'news',
  article_news_priority text default 'routine',
  article_reporting_sources text default '',
  article_reporting_evidence text default '',
  article_contact_status text default null,
  article_contact_notes text default '',
  article_author_disclosure text default '',
  article_breaking_review_note text default '',
  article_thumbnail_url text default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  previous_thumbnail_url text;
begin
  select article.thumbnail_url
  into previous_thumbnail_url
  from public.articles article
  where article.id = target_article
  for update;

  if article_thumbnail_url is not null
     and article_thumbnail_url is distinct from previous_thumbnail_url
     and not exists (
       select 1
       from public.newsroom_assets asset
       where asset.storage_path = article_thumbnail_url
         and asset.asset_type in ('image', 'video_thumbnail')
         and asset.status = 'active'
         and (
           public.chowk_org_user_has_capability('newsroom.media.manage')
           or (
             public.chowk_has_any_role(array['reporter'])
             and asset.created_by = (select auth.uid())
           )
         )
     ) then
    raise exception 'Choose an active image from the Asset Library'
      using errcode = '42501';
  end if;

  perform public.chowk_workspace_update_article_with_metadata(
    target_article, article_title, article_slug, article_excerpt, article_content,
    article_category_id, article_image_url, article_video_url, article_audio_url,
    article_reporting_location_id, change_reason, article_content_type,
    article_news_priority, article_reporting_sources, article_reporting_evidence,
    article_contact_status, article_contact_notes, article_author_disclosure,
    article_breaking_review_note
  );
  update public.articles
  set thumbnail_url = article_thumbnail_url
  where id = target_article;
end;
$$;

commit;
