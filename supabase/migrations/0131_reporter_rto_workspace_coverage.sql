begin;

create or replace function public.chowk_user_covers_location(target_user uuid, target_location bigint)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  with recursive latest_zone_mappings as (
    select distinct on (district_id) zone_id, district_id
    from public.zone_districts
    order by district_id, valid_from desc, id desc
  ),
  target_path(id, parent_id, visited) as (
    select location.id, location.parent_id, array[location.id]
    from public.locations location
    where location.id = target_location and location.is_active
    union all
    select parent.id, parent.parent_id, target_path.visited || parent.id
    from target_path
    join public.locations parent on parent.id = target_path.parent_id and parent.is_active
    where not parent.id = any(target_path.visited)
  )
  select exists (
    select 1
    from public.user_coverage_assignments coverage
    where target_user = (select auth.uid())
      and coverage.user_id = target_user
      and coverage.valid_from <= now()
      and (coverage.valid_to is null or coverage.valid_to > now())
      and (
        (
          coalesce(coverage.region_id, coverage.zone_id, coverage.district_id, coverage.city_id, coverage.coverage_area_id)
            = target_location
          and target_location in (select id from target_path)
        )
        or (
          coverage.include_descendants
          and coalesce(coverage.region_id, coverage.zone_id, coverage.district_id, coverage.city_id, coverage.coverage_area_id)
            in (select id from target_path)
        )
        or (
          coverage.include_descendants
          and (coverage.region_id is not null or coverage.zone_id is not null)
          and exists (
            select 1
            from target_path
            join public.locations district
              on district.id = target_path.id
             and district.location_type = 'district'
             and district.is_active
            join latest_zone_mappings zone_mapping on zone_mapping.district_id = district.id
            join public.locations mapped_zone
              on mapped_zone.id = zone_mapping.zone_id
             and mapped_zone.location_type = 'zone'
             and mapped_zone.is_active
            where (
              zone_mapping.zone_id = coverage.zone_id
              or (
                coverage.region_id is not null
                and mapped_zone.parent_id = coverage.region_id
              )
            )
              and not exists (
                select 1
                from public.locations range_location
                where range_location.id = district.parent_id
                  and range_location.location_type = 'range'
              )
          )
        )
      )
  ) or exists (
    select 1
    from public.reporter_assignments assignment
    join public.rto_offices office on office.id = assignment.rto_office_id
    where target_user = (select auth.uid())
      and assignment.user_id = target_user
      and assignment.effective_from <= now()
      and assignment.effective_to is null
      and public.chowk_user_has_active_reporter_assignment(target_user)
      and office.is_active
      and office.location_id in (select id from target_path)
  );
$$;

revoke all on function public.chowk_user_covers_location(uuid,bigint) from public, anon;
grant execute on function public.chowk_user_covers_location(uuid,bigint) to anon, authenticated;

commit;
