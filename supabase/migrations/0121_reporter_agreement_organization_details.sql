begin;

create or replace function public.chowk_render_staff_role_agreement(
  target_template text,
  target_terms jsonb,
  target_full_name text,
  target_email text,
  target_phone text,
  target_role text,
  target_address text,
  target_address_line1 text,
  target_address_line2 text,
  target_city text,
  target_district text,
  target_state text,
  target_postal_code text,
  target_date_of_birth text
)
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  rendered text := target_template;
  token_match text[];
  token_key text;
  term_key text;
  token_value text;
  organization_profile public.reporter_organization_profile%rowtype;
  organization_verified boolean := false;
begin
  if jsonb_typeof(target_terms) is distinct from 'object' then
    raise exception 'Agreement terms snapshot is invalid' using errcode = '22023';
  end if;

  select *
  into organization_profile
  from public.reporter_organization_profile
  where is_verified is true
  order by updated_at desc
  limit 1;
  organization_verified := found;

  for token_match in
    select regexp_matches(target_template, '\{\{([^{}]+)\}\}', 'g')
  loop
    token_key := token_match[1];
    token_value := case token_key
      when 'staff.full_name' then coalesce(target_full_name, '')
      when 'staff.email' then coalesce(target_email, '')
      when 'staff.phone' then coalesce(target_phone, '')
      when 'staff.role' then coalesce(target_role, '')
      when 'staff.address' then coalesce(target_address, '')
      when 'staff.address_line1' then coalesce(target_address_line1, '')
      when 'staff.address_line2' then coalesce(target_address_line2, '')
      when 'staff.city' then coalesce(target_city, '')
      when 'staff.district' then coalesce(target_district, '')
      when 'staff.state' then coalesce(target_state, '')
      when 'staff.postal_code' then coalesce(target_postal_code, '')
      when 'staff.date_of_birth' then coalesce(target_date_of_birth, '')
      when 'company.legal_name' then
        case when organization_verified and nullif(trim(organization_profile.legal_name), '') is not null
          then trim(organization_profile.legal_name)
          else 'Publisher legal identity pending verification'
        end
      when 'company.trade_name' then
        case when organization_verified and nullif(trim(organization_profile.trade_name), '') is not null
          then trim(organization_profile.trade_name)
          else 'Chowk News (platform brand)'
        end
      when 'company.entity_type' then
        case when organization_verified and nullif(trim(organization_profile.entity_type), '') is not null
          then trim(organization_profile.entity_type)
          else 'Pending verification'
        end
      when 'company.registered_address' then
        case when organization_verified and nullif(trim(organization_profile.registered_address), '') is not null
          then trim(organization_profile.registered_address)
          else 'Pending verification'
        end
      when 'company.registration_number' then
        case when organization_verified and nullif(trim(organization_profile.registration_number), '') is not null
          then trim(organization_profile.registration_number)
          else 'Pending verification'
        end
      when 'company.official_email' then
        case when organization_verified and nullif(trim(organization_profile.official_email), '') is not null
          then trim(organization_profile.official_email)
          else 'Not provided'
        end
      when 'company.official_phone' then
        case when organization_verified and nullif(trim(organization_profile.official_phone), '') is not null
          then trim(organization_profile.official_phone)
          else 'Not provided'
        end
      when 'company.website_url' then
        case when organization_verified and nullif(trim(organization_profile.website_url), '') is not null
          then trim(organization_profile.website_url)
          else 'Not provided'
        end
      when 'company.identity_status' then
        case when organization_verified
          then 'Verified organization profile'
          else 'Organization legal details pending admin verification'
        end
      else null
    end;

    if token_value is null and left(token_key, 6) = 'terms.' then
      term_key := substring(token_key from 7);
      if term_key !~ '^[a-z][a-z0-9_]{0,49}$'
          or not (target_terms ? term_key)
          or jsonb_typeof(target_terms -> term_key) is distinct from 'string'
          or length(trim(target_terms ->> term_key)) = 0 then
        raise exception 'Agreement contains an unknown or unresolved term placeholder: {{%}}', token_key
          using errcode = '23514';
      end if;
      token_value := target_terms ->> term_key;
    end if;

    if token_value is null then
      raise exception 'Agreement contains an unknown placeholder: {{%}}', token_key
        using errcode = '23514';
    end if;
    rendered := replace(rendered, '{{' || token_key || '}}', token_value);
  end loop;

  if position('{{' in rendered) > 0 or position('}}' in rendered) > 0 then
    raise exception 'Agreement contains an unresolved or malformed placeholder'
      using errcode = '23514';
  end if;
  if length(rendered) > 200000 then
    raise exception 'The personalized agreement exceeds the maximum supported size'
      using errcode = '22023';
  end if;
  return rendered;
end;
$$;

revoke all on function public.chowk_render_staff_role_agreement(
  text,jsonb,text,text,text,text,text,text,text,text,text,text,text,text
) from public, anon, authenticated;

commit;
