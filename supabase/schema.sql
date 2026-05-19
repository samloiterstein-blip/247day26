-- NACS Map — bootstrap for an empty database. Canonical documentation: ../data/schema.md
-- Requires: pgcrypto
--
-- Hierarchy (3NF):
--   retailers ─< brands (= banner) ─< stores
--                                     batches ─< stores
--   • retailers.offer  is shared across all banners (single offer per retailer)
--   • brands.logo_url  is per-banner (Hele logo ≠ nomnom logo)

create extension if not exists "pgcrypto";

drop function if exists public.ingest_confirm_stores(jsonb);
drop function if exists public.normalize_address(text);
drop table if exists public.stores    cascade;
drop table if exists public.brands    cascade;
drop table if exists public.batches   cascade;
drop table if exists public.retailers cascade;

-- normalize_address: used to dedup stores by address (lowercase, strip
-- punctuation noise, collapse whitespace, trim ZIP+4 → ZIP5).
create or replace function public.normalize_address(p_in text)
returns text
language sql
immutable
as $$
  select nullif(
    regexp_replace(
      regexp_replace(
        regexp_replace(lower(coalesce(p_in, '')), '[\.,]', '', 'g'),
        '(\d{5})-\d{4}\b', '\1', 'g'
      ),
      '\s+', ' ', 'g'
    ),
    ''
  );
$$;

------------------------------------------------------------
-- retailers — umbrella org (e.g. "Par Pacific", "Casey's")
------------------------------------------------------------
create table public.retailers (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  notes       text,
  updated_at  timestamptz not null default now()
);
create unique index retailers_name_unique on public.retailers (name);
alter table public.retailers enable row level security;

------------------------------------------------------------
-- batches — one row per ingest/confirm upload
------------------------------------------------------------
create table public.batches (
  id           uuid primary key default gen_random_uuid(),
  retailer_id  uuid references public.retailers(id) on delete restrict,
  source       text,
  uploaded_at  timestamptz not null default now()
);
create index batches_retailer_id_idx on public.batches (retailer_id);
alter table public.batches enable row level security;

------------------------------------------------------------
-- brands — banner under a retailer (Hele, 76, nomnom; for single-banner
-- retailers the row's name simply matches the retailer's name).
------------------------------------------------------------
create table public.brands (
  id            uuid primary key default gen_random_uuid(),
  retailer_id   uuid not null references public.retailers(id) on delete restrict,
  name          text not null,
  display_name  text,
  logo_url      text,
  offer         text,
  updated_at    timestamptz not null default now()
);
create unique index brands_retailer_name_unique on public.brands (retailer_id, name);
create index        brands_retailer_id_idx       on public.brands (retailer_id);
alter table public.brands enable row level security;

------------------------------------------------------------
-- stores — individual locations
------------------------------------------------------------
create table public.stores (
  id               uuid primary key default gen_random_uuid(),
  brand_id         uuid not null references public.brands(id)  on delete restrict,
  batch_id         uuid not null references public.batches(id) on delete restrict,
  name             text not null default '',
  site_label       text,
  site_number      text,
  address          text,
  address_norm     text not null default '',
  city             text,
  state            text,
  zip              text,
  lat              double precision,
  lon              double precision,
  geocoded_address text,
  added_at         timestamptz not null default now()
);
create index        stores_brand_id_idx           on public.stores (brand_id);
create index        stores_batch_id_idx           on public.stores (batch_id);
create index        stores_state_idx              on public.stores (state);
create index        stores_added_at_idx           on public.stores (added_at);
-- Dedup: two stores under the same banner can't share the same normalized address.
create unique index stores_brand_address_unique  on public.stores (brand_id, address_norm);
alter table public.stores enable row level security;

------------------------------------------------------------
-- Storage bucket for brand/banner logos
------------------------------------------------------------
insert into storage.buckets (id, name, public)
select 'brand-logos', 'brand-logos', true
where not exists (select 1 from storage.buckets where id = 'brand-logos');

drop policy if exists "brand_logos_select_public" on storage.objects;
create policy "brand_logos_select_public"
  on storage.objects for select
  using (bucket_id = 'brand-logos');

------------------------------------------------------------
-- ingest_confirm_stores RPC
-- Payload shape:
-- {
--   "batch_id":        "<uuid>",
--   "retailer_label":  "Par Pacific",
--   "retailer_offer":  "Default offer for any banner without its own",  (optional, legacy)
--   "brands": [
--     { "name": "Hele",   "display_name": "Hele",   "logo_url": "...", "offer": "Free coffee" },
--     { "name": "76",     "display_name": "76",     "logo_url": "...", "offer": "$1 fountain drink" },
--     { "name": "nomnom", "display_name": "nomnom", "logo_url": "...", "offer": null }
--   ],
--   "stores": [
--     {
--       "id":          "<uuid>",                       (optional)
--       "brand_name":  "Hele",                         (must match brands[].name)
--       "site_label":  "Kapahulu",                     (optional)
--       "site_number": "61081",                        (optional)
--       "name":        "Hele · Kapahulu",              (optional display name)
--       "address":     "707 Kapahulu Ave, Honolulu, HI 96816",
--       "city": "...", "state": "...", "zip": "...",
--       "lat": 21.27, "lon": -157.81,
--       "geocoded_address": "...", "added_at": "..."
--     }
--   ]
-- }
--
-- Single-banner uploads:  brands = [{ name: retailer_label, ... }] and every
-- store's brand_name = retailer_label. Legacy `brand_label` field is also
-- accepted in place of `retailer_label` for backwards compatibility.
------------------------------------------------------------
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

    -- Store name always equals the brand display name so banner and store name stay in sync.
    select coalesce(nullif(trim(display_name), ''), nullif(trim(name), ''), '')
    into   v_store_name
    from   public.brands
    where  id = v_brand_id;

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

------------------------------------------------------------
-- normalize_all_store_names
-- Set EVERY store's name to its banner's display_name (or name).
-- Replaces normalize_bad_store_names — we no longer keep separate store
-- names; banner name IS the store name.
-- Returns the count of rows updated.
------------------------------------------------------------
create or replace function public.normalize_all_store_names()
returns int
language plpgsql
security definer
set search_path = public
as $$
declare
  v_updated int;
begin
  update public.stores s
  set    name = coalesce(nullif(trim(b.display_name), ''), nullif(trim(b.name), ''), '')
  from   public.brands b
  where  s.brand_id = b.id
    and  s.name is distinct from coalesce(nullif(trim(b.display_name), ''), nullif(trim(b.name), ''), '')
  ;
  get diagnostics v_updated = row_count;
  return v_updated;
end;
$$;

-- Keep the old name as an alias so any existing callers don't break.
create or replace function public.normalize_bad_store_names()
returns int language sql security definer set search_path = public
as $$ select public.normalize_all_store_names(); $$;

grant execute on function public.normalize_all_store_names()   to service_role;
grant execute on function public.normalize_all_store_names()   to postgres;
grant execute on function public.normalize_bad_store_names()   to service_role;
grant execute on function public.normalize_bad_store_names()   to postgres;

------------------------------------------------------------
-- Trigger: keep stores.name in sync whenever a brand's
-- display_name or name changes.
------------------------------------------------------------
create or replace function public.sync_store_names_from_brand()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  v_new_name text;
begin
  v_new_name := coalesce(nullif(trim(NEW.display_name), ''), nullif(trim(NEW.name), ''), '');
  update public.stores
  set    name = v_new_name
  where  brand_id = NEW.id
    and  name is distinct from v_new_name;
  return NEW;
end;
$$;

drop trigger if exists brands_sync_store_names on public.brands;
create trigger brands_sync_store_names
  after update of name, display_name on public.brands
  for each row execute function public.sync_store_names_from_brand();

grant execute on function public.sync_store_names_from_brand() to service_role;
grant execute on function public.sync_store_names_from_brand() to postgres;
