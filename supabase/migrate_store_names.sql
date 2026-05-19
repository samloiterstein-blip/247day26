-- Run these 3 blocks in Supabase SQL Editor ONE AT A TIME.
-- Do NOT run schema.sql — that drops all your tables.

-- ── Block 1: normalize functions ─────────────────────────────────────────────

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
    and  s.name is distinct from coalesce(nullif(trim(b.display_name), ''), nullif(trim(b.name), ''), '');
  get diagnostics v_updated = row_count;
  return v_updated;
end;
$$;

create or replace function public.normalize_bad_store_names()
returns int language sql security definer set search_path = public
as $$ select public.normalize_all_store_names(); $$;

grant execute on function public.normalize_all_store_names() to service_role;
grant execute on function public.normalize_all_store_names() to postgres;
grant execute on function public.normalize_bad_store_names() to service_role;
grant execute on function public.normalize_bad_store_names() to postgres;


-- ── Block 2: trigger (keeps store name in sync when banner name changes) ─────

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


-- ── Block 3: one-time sync of all existing stores ────────────────────────────
-- Returns the number of store names that were updated.

select public.normalize_all_store_names();
