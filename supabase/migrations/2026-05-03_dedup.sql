-- 2026-05-03 (b) — store dedup. Add a normalized-address column + unique index per
-- banner so re-uploads of the same store list don't create duplicate rows. The
-- RPC inserts ON CONFLICT DO NOTHING and returns how many rows were skipped.
--
-- Idempotent: safe to re-run.

begin;

------------------------------------------------------------
-- 1.  normalize_address(text)
--     Lowercase, strip punctuation noise, collapse whitespace, drop ZIP+4 to ZIP5.
------------------------------------------------------------
create or replace function public.normalize_address(p_in text)
returns text
language sql
immutable
as $$
  select nullif(
    regexp_replace(                                               -- collapse whitespace
      regexp_replace(                                             -- ZIP+4 → ZIP5 (drops the "-1234" suffix on a 5-digit ZIP)
        regexp_replace(                                           -- strip "."  ","
          lower(coalesce(p_in, '')),
          '[\.,]', '', 'g'
        ),
        '(\d{5})-\d{4}\b', '\1', 'g'
      ),
      '\s+', ' ', 'g'
    ),
    ''
  );
$$;

------------------------------------------------------------
-- 2.  stores.address_norm (NOT NULL, kept in sync by the RPC + a backfill below)
------------------------------------------------------------
alter table public.stores
  add column if not exists address_norm text not null default '';

update public.stores
set address_norm = coalesce(public.normalize_address(address), '')
where address_norm = '' or address_norm is null;

-- Drop any duplicate rows (keep the earliest by added_at) so the unique index can be created.
with ranked as (
  select id, brand_id, address_norm,
         row_number() over (
           partition by brand_id, address_norm
           order by added_at, id
         ) as rn
  from public.stores
  where address_norm <> ''
)
delete from public.stores s
using ranked r
where s.id = r.id and r.rn > 1;

create unique index if not exists stores_brand_address_unique
  on public.stores (brand_id, address_norm);

------------------------------------------------------------
-- 3.  Replace ingest_confirm_stores RPC to compute address_norm + ON CONFLICT
--     DO NOTHING. Returns { added, skipped, total, batch_id, retailer_id }.
------------------------------------------------------------
drop function if exists public.ingest_confirm_stores(jsonb);

create or replace function public.ingest_confirm_stores(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_batch_id     uuid;
  v_retailer_id  uuid;
  v_retailer     text;
  v_offer        text;
  v_brands       jsonb;
  v_brand_row    jsonb;
  v_brand_name   text;
  v_brand_disp   text;
  v_brand_logo   text;
  v_brand_id     uuid;
  v_added        int := 0;
  v_skipped      int := 0;
  r              jsonb;
  v_store_name   text;
  v_brand_match  text;
  v_brand_lookup jsonb;
  v_addr         text;
  v_addr_norm    text;
  v_inserted_id  uuid;
begin
  if p_payload->>'batch_id' is null or btrim(p_payload->>'batch_id') = '' then
    raise exception 'batch_id is required in payload';
  end if;
  v_batch_id := (p_payload->>'batch_id')::uuid;
  if not exists (select 1 from public.batches where id = v_batch_id) then
    raise exception 'batch_id % not found in public.batches', v_batch_id;
  end if;

  v_retailer := nullif(btrim(p_payload->>'retailer_label'), '');
  if v_retailer is null then
    v_retailer := nullif(btrim(p_payload->>'brand_label'), '');
  end if;
  if v_retailer is null then
    raise exception 'retailer_label is required';
  end if;

  v_offer := coalesce(
    nullif(btrim(p_payload->>'retailer_offer'), ''),
    nullif(btrim(p_payload->>'umbrella_offer'), '')
  );

  insert into public.retailers (name, offer)
  values (v_retailer, v_offer)
  on conflict (name) do update set
    offer      = coalesce(nullif(excluded.offer, ''), retailers.offer),
    updated_at = now()
  returning id into v_retailer_id;

  update public.batches
  set retailer_id = v_retailer_id
  where id = v_batch_id and retailer_id is distinct from v_retailer_id;

  v_brands := coalesce(p_payload->'brands', '[]'::jsonb);
  if jsonb_array_length(v_brands) = 0 then
    v_brands := jsonb_build_array(
      jsonb_build_object(
        'name',         v_retailer,
        'display_name', v_retailer,
        'logo_url',     coalesce(
          nullif(btrim(p_payload->>'umbrella_logo_url'), ''),
          nullif(btrim(p_payload->>'logo_url'), '')
        )
      )
    );
  end if;

  for v_brand_row in select * from jsonb_array_elements(v_brands)
  loop
    v_brand_name := nullif(btrim(v_brand_row->>'name'), '');
    if v_brand_name is null then
      continue;
    end if;
    v_brand_disp := coalesce(nullif(btrim(v_brand_row->>'display_name'), ''), v_brand_name);
    v_brand_logo := nullif(btrim(v_brand_row->>'logo_url'), '');

    insert into public.brands (retailer_id, name, display_name, logo_url)
    values (v_retailer_id, v_brand_name, v_brand_disp, v_brand_logo)
    on conflict (retailer_id, name) do update set
      display_name = coalesce(nullif(excluded.display_name, ''), brands.display_name),
      logo_url     = coalesce(excluded.logo_url, brands.logo_url),
      updated_at   = now();
  end loop;

  select jsonb_object_agg(lower(name), id)
  into v_brand_lookup
  from public.brands
  where retailer_id = v_retailer_id;

  for r in select * from jsonb_array_elements(coalesce(p_payload->'stores', '[]'::jsonb))
  loop
    v_brand_match := lower(coalesce(
      nullif(btrim(r->>'brand_name'), ''),
      nullif(btrim(r->>'banner'), ''),
      v_retailer
    ));

    v_brand_id := nullif(v_brand_lookup->>v_brand_match, '')::uuid;

    if v_brand_id is null then
      insert into public.brands (retailer_id, name, display_name)
      values (v_retailer_id, coalesce(nullif(btrim(r->>'brand_name'), ''), v_retailer),
              coalesce(nullif(btrim(r->>'brand_name'), ''), v_retailer))
      on conflict (retailer_id, name) do update set updated_at = now()
      returning id into v_brand_id;

      v_brand_lookup := v_brand_lookup
        || jsonb_build_object(v_brand_match, to_jsonb(v_brand_id));
    end if;

    v_store_name := trim(coalesce(
      nullif(r->>'name', ''),
      nullif(r->>'site_label', ''),
      r->>'brand_name'
    ));
    if position('#' in coalesce(v_store_name, '')) > 0 then
      v_store_name := trim(substring(v_store_name from 1 for position('#' in v_store_name) - 1));
    end if;
    v_store_name := regexp_replace(coalesce(v_store_name, ''), '\s+', ' ', 'g');

    v_addr := nullif(r->>'address', '');
    v_addr_norm := coalesce(public.normalize_address(v_addr), '');

    insert into public.stores (
      id, name, site_label, site_number,
      address, address_norm, city, state, zip,
      lat, lon, brand_id, batch_id,
      geocoded_address, added_at
    )
    values (
      coalesce(case when r->>'id' is not null and r->>'id' != '' then (r->>'id')::uuid end,
               gen_random_uuid()),
      coalesce(v_store_name, ''),
      nullif(r->>'site_label', ''),
      nullif(r->>'site_number', ''),
      v_addr,
      v_addr_norm,
      nullif(r->>'city', ''),
      nullif(r->>'state', ''),
      nullif(r->>'zip', ''),
      case when r->>'lat' is not null and r->>'lat' <> '' then (r->>'lat')::double precision end,
      case when r->>'lon' is not null and r->>'lon' <> '' then (r->>'lon')::double precision end,
      v_brand_id,
      v_batch_id,
      nullif(coalesce(r->>'geocoded_address', r->>'geocodedAddress'), ''),
      coalesce((r->>'added_at')::timestamptz, (r->>'addedAt')::timestamptz, now())
    )
    on conflict (brand_id, address_norm) do nothing
    returning id into v_inserted_id;

    if v_inserted_id is null then
      v_skipped := v_skipped + 1;
    else
      v_added := v_added + 1;
    end if;
    v_inserted_id := null;
  end loop;

  return jsonb_build_object(
    'added',       v_added,
    'skipped',     v_skipped,
    'total',       (select count(*)::int from public.stores),
    'batch_id',    v_batch_id,
    'retailer_id', v_retailer_id
  );
end;
$$;

grant execute on function public.ingest_confirm_stores(jsonb) to service_role;
grant execute on function public.ingest_confirm_stores(jsonb) to postgres;

commit;
