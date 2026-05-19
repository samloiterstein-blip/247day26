-- 2026-05-03 — 3NF retailer/banner refactor.
-- Run in Supabase SQL Editor. Idempotent: safe to re-run.
--
-- Before this migration:
--   batches (id, source)
--   brands  (id, name UNIQUE, logo_url, offer, updated_at)            ← brand was both retailer and banner
--   stores  (id, name, address, …, brand_id, batch_id, …)
--
-- After this migration:
--   retailers (id, name UNIQUE, offer, notes, updated_at)              ← parent: one umbrella + one offer
--   brands    (id, retailer_id, name, display_name, logo_url, …)       ← banner under a retailer
--               UNIQUE (retailer_id, name)
--   stores    (id, brand_id, batch_id, name, site_label, site_number,
--              address, city, state, zip, lat, lon, geocoded_address, added_at)
--   batches   (id, retailer_id NULLABLE, source, uploaded_at)
--
-- 3NF rationale:
--   • brands.offer was functionally dependent on the umbrella retailer, not on the
--     banner — multi-banner retailers (e.g. Par Pacific → Hele/76/nomnom) duplicated
--     the same offer across rows. offer now lives on retailers.
--   • brands.logo_url is functionally dependent only on the banner — stays here.

begin;

------------------------------------------------------------
-- 1.  retailers (new parent table)
------------------------------------------------------------
create table if not exists public.retailers (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  offer       text,
  notes       text,
  updated_at  timestamptz not null default now()
);

create unique index if not exists retailers_name_unique
  on public.retailers (name);

alter table public.retailers enable row level security;

------------------------------------------------------------
-- 2.  brands: add retailer_id + display_name; relax name uniqueness
------------------------------------------------------------
alter table public.brands
  add column if not exists retailer_id  uuid,
  add column if not exists display_name text;

-- Backfill: every existing brand becomes its own retailer (single-banner case).
-- Copy each brand's offer to the new retailer; brand.offer will be dropped at the end.
insert into public.retailers (id, name, offer, updated_at)
select gen_random_uuid(), b.name, b.offer, coalesce(b.updated_at, now())
from public.brands b
where not exists (
  select 1 from public.retailers r where r.name = b.name
);

update public.brands b
set retailer_id = r.id
from public.retailers r
where r.name = b.name and b.retailer_id is null;

update public.brands
set display_name = name
where display_name is null;

alter table public.brands
  alter column retailer_id set not null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'brands_retailer_id_fkey'
  ) then
    alter table public.brands
      add constraint brands_retailer_id_fkey
      foreign key (retailer_id) references public.retailers(id) on delete restrict;
  end if;
end$$;

-- Replace global brands.name unique with per-retailer uniqueness.
drop index if exists public.brands_name_unique;

create unique index if not exists brands_retailer_name_unique
  on public.brands (retailer_id, name);

create index if not exists brands_retailer_id_idx
  on public.brands (retailer_id);

-- offer now lives on retailers. Drop the column after backfill.
alter table public.brands
  drop column if exists offer;

------------------------------------------------------------
-- 3.  stores: add per-location label fields
------------------------------------------------------------
alter table public.stores
  add column if not exists site_label  text,
  add column if not exists site_number text;

------------------------------------------------------------
-- 4.  batches: link to retailer; track upload time
------------------------------------------------------------
alter table public.batches
  add column if not exists retailer_id uuid,
  add column if not exists uploaded_at timestamptz not null default now();

-- Backfill batches.retailer_id from any store in the batch (deterministic: pick the
-- brand that appears most often in that batch, fall back to first).
update public.batches bat
set retailer_id = sub.retailer_id
from (
  select s.batch_id, b.retailer_id, count(*) as n,
         row_number() over (partition by s.batch_id order by count(*) desc, b.retailer_id) as rn
  from public.stores s
  join public.brands b on b.id = s.brand_id
  group by s.batch_id, b.retailer_id
) sub
where sub.batch_id = bat.id and sub.rn = 1 and bat.retailer_id is null;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conname = 'batches_retailer_id_fkey'
  ) then
    alter table public.batches
      add constraint batches_retailer_id_fkey
      foreign key (retailer_id) references public.retailers(id) on delete restrict;
  end if;
end$$;

create index if not exists batches_retailer_id_idx
  on public.batches (retailer_id);

------------------------------------------------------------
-- 5.  ingest_confirm_stores RPC — new payload (retailer + banners + stores)
------------------------------------------------------------
-- Payload shape:
-- {
--   "batch_id":        "<uuid>",
--   "retailer_label":  "Par Pacific",
--   "retailer_offer":  "Free coffee for first responders",            (optional)
--   "brands": [                                                       (1..N banners)
--     { "name": "Hele",   "display_name": "Hele",   "logo_url": "https://…" },
--     { "name": "76",     "display_name": "76",     "logo_url": "https://…" },
--     { "name": "nomnom", "display_name": "nomnom", "logo_url": "https://…" }
--   ],
--   "stores": [
--     {
--       "id":           "<uuid>",            (optional; generated if absent)
--       "brand_name":   "Hele",              (must match a brands[].name)
--       "site_label":   "Kapahulu",          (optional)
--       "site_number":  "61081",             (optional)
--       "name":         "Hele · Kapahulu",   (display name; defaults to site_label/banner)
--       "address":      "707 Kapahulu Ave, Honolulu, HI 96816",
--       "city": "...", "state": "...", "zip": "...",
--       "lat": 21.27, "lon": -157.81,
--       "geocoded_address": "...", "added_at": "2026-05-03T..."
--     }
--   ]
-- }
--
-- Single-banner uploads: caller passes brands = [{ name: retailer_label, … }]
-- and every store has brand_name = retailer_label.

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
  r              jsonb;
  v_store_name   text;
  v_brand_match  text;
  v_brand_lookup jsonb;
begin
  -- Validate batch
  if p_payload->>'batch_id' is null or btrim(p_payload->>'batch_id') = '' then
    raise exception 'batch_id is required in payload';
  end if;
  v_batch_id := (p_payload->>'batch_id')::uuid;
  if not exists (select 1 from public.batches where id = v_batch_id) then
    raise exception 'batch_id % not found in public.batches', v_batch_id;
  end if;

  -- Retailer (required)
  v_retailer := nullif(btrim(p_payload->>'retailer_label'), '');
  if v_retailer is null then
    -- Backward compatibility: accept legacy brand_label as retailer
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

  -- Link this batch to the retailer (idempotent — same retailer if rerun)
  update public.batches
  set retailer_id = v_retailer_id
  where id = v_batch_id and retailer_id is distinct from v_retailer_id;

  -- Brands array; build a default single-banner if not provided (legacy single-brand mode)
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

  -- Upsert all banners under this retailer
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

  -- Build a name->id lookup of banners under this retailer so each store can
  -- be linked to the correct brand_id (case-insensitive match by name).
  select jsonb_object_agg(lower(name), id)
  into v_brand_lookup
  from public.brands
  where retailer_id = v_retailer_id;

  -- Insert stores
  for r in select * from jsonb_array_elements(coalesce(p_payload->'stores', '[]'::jsonb))
  loop
    v_brand_match := lower(coalesce(
      nullif(btrim(r->>'brand_name'), ''),
      nullif(btrim(r->>'banner'), ''),
      v_retailer
    ));

    v_brand_id := nullif(v_brand_lookup->>v_brand_match, '')::uuid;

    if v_brand_id is null then
      -- Banner referenced by store wasn't in p_payload.brands — auto-create it
      -- under the retailer so the row isn't dropped.
      insert into public.brands (retailer_id, name, display_name)
      values (v_retailer_id, coalesce(nullif(btrim(r->>'brand_name'), ''), v_retailer),
              coalesce(nullif(btrim(r->>'brand_name'), ''), v_retailer))
      on conflict (retailer_id, name) do update set updated_at = now()
      returning id into v_brand_id;

      v_brand_lookup := v_brand_lookup
        || jsonb_build_object(v_brand_match, to_jsonb(v_brand_id));
    end if;

    -- Display name fallback chain: explicit name → "{site_label}" → banner
    v_store_name := trim(coalesce(
      nullif(r->>'name', ''),
      nullif(r->>'site_label', ''),
      r->>'brand_name'
    ));
    -- Strip embedded #NN store numbers from legacy/mixed inputs
    if position('#' in coalesce(v_store_name, '')) > 0 then
      v_store_name := trim(substring(v_store_name from 1 for position('#' in v_store_name) - 1));
    end if;
    v_store_name := regexp_replace(coalesce(v_store_name, ''), '\s+', ' ', 'g');

    insert into public.stores (
      id, name, site_label, site_number,
      address, city, state, zip,
      lat, lon, brand_id, batch_id,
      geocoded_address, added_at
    )
    values (
      coalesce(case when r->>'id' is not null and r->>'id' != '' then (r->>'id')::uuid end,
               gen_random_uuid()),
      coalesce(v_store_name, ''),
      nullif(r->>'site_label', ''),
      nullif(r->>'site_number', ''),
      nullif(r->>'address', ''),
      nullif(r->>'city', ''),
      nullif(r->>'state', ''),
      nullif(r->>'zip', ''),
      case when r->>'lat' is not null and r->>'lat' <> '' then (r->>'lat')::double precision end,
      case when r->>'lon' is not null and r->>'lon' <> '' then (r->>'lon')::double precision end,
      v_brand_id,
      v_batch_id,
      nullif(coalesce(r->>'geocoded_address', r->>'geocodedAddress'), ''),
      coalesce((r->>'added_at')::timestamptz, (r->>'addedAt')::timestamptz, now())
    );

    v_added := v_added + 1;
  end loop;

  return jsonb_build_object(
    'added',       v_added,
    'total',       (select count(*)::int from public.stores),
    'batch_id',    v_batch_id,
    'retailer_id', v_retailer_id
  );
end;
$$;

grant execute on function public.ingest_confirm_stores(jsonb) to service_role;
grant execute on function public.ingest_confirm_stores(jsonb) to postgres;

commit;
