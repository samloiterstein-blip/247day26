-- 2026-05-03 (c) — per-banner offers.
-- Each banner can carry its own offer (e.g. Hele's promo ≠ nomnom's promo, even though
-- both sit under "Par Pacific"). Offer moves from retailers → brands. retailer.offer is
-- dropped after backfill so there is one canonical place per (retailer, banner) for the
-- offer text — no transitive dependency reintroduced.
--
-- Idempotent: safe to re-run.

begin;

------------------------------------------------------------
-- 1.  brands.offer (new) — backfill from retailers.offer
------------------------------------------------------------
alter table public.brands
  add column if not exists offer text;

update public.brands b
set offer = r.offer
from public.retailers r
where b.retailer_id = r.id
  and b.offer is null
  and r.offer is not null;

------------------------------------------------------------
-- 2.  Drop retailers.offer (the column is now vestigial)
------------------------------------------------------------
alter table public.retailers
  drop column if exists offer;

------------------------------------------------------------
-- 3.  Replace ingest_confirm_stores RPC.
--
-- Payload changes (vs. the prior version):
--   • `brands[]` may include an `offer` field per banner.
--   • The legacy top-level `retailer_offer` is still accepted for backwards
--     compat — when present it's used as the default for any banner that
--     doesn't supply its own `offer`.
--   • retailers.offer is no longer set (the column was dropped).
------------------------------------------------------------
drop function if exists public.ingest_confirm_stores(jsonb);

create or replace function public.ingest_confirm_stores(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_batch_id      uuid;
  v_retailer_id   uuid;
  v_retailer      text;
  v_default_offer text;
  v_brands        jsonb;
  v_brand_row     jsonb;
  v_brand_name    text;
  v_brand_disp    text;
  v_brand_logo    text;
  v_brand_offer   text;
  v_brand_id      uuid;
  v_added         int := 0;
  v_skipped       int := 0;
  r               jsonb;
  v_store_name    text;
  v_brand_match   text;
  v_brand_lookup  jsonb;
  v_addr          text;
  v_addr_norm     text;
  v_inserted_id   uuid;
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

  -- Default offer applied to any banner without its own `offer` value.
  v_default_offer := coalesce(
    nullif(btrim(p_payload->>'retailer_offer'), ''),
    nullif(btrim(p_payload->>'umbrella_offer'), '')
  );

  insert into public.retailers (name)
  values (v_retailer)
  on conflict (name) do update set updated_at = now()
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
        ),
        'offer',        v_default_offer
      )
    );
  end if;

  for v_brand_row in select * from jsonb_array_elements(v_brands)
  loop
    v_brand_name := nullif(btrim(v_brand_row->>'name'), '');
    if v_brand_name is null then
      continue;
    end if;
    v_brand_disp  := coalesce(nullif(btrim(v_brand_row->>'display_name'), ''), v_brand_name);
    v_brand_logo  := nullif(btrim(v_brand_row->>'logo_url'), '');
    v_brand_offer := coalesce(nullif(btrim(v_brand_row->>'offer'), ''), v_default_offer);

    insert into public.brands (retailer_id, name, display_name, logo_url, offer)
    values (v_retailer_id, v_brand_name, v_brand_disp, v_brand_logo, v_brand_offer)
    on conflict (retailer_id, name) do update set
      display_name = coalesce(nullif(excluded.display_name, ''), brands.display_name),
      logo_url     = coalesce(excluded.logo_url, brands.logo_url),
      offer        = coalesce(nullif(excluded.offer, ''), brands.offer),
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
      insert into public.brands (retailer_id, name, display_name, offer)
      values (
        v_retailer_id,
        coalesce(nullif(btrim(r->>'brand_name'), ''), v_retailer),
        coalesce(nullif(btrim(r->>'brand_name'), ''), v_retailer),
        v_default_offer
      )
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
