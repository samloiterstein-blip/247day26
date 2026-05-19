-- Public SELECT for map/dashboard reads via anon key (local dev without service_role in .env).
-- Writes still require service_role on the server.

drop policy if exists "stores_select_public" on public.stores;
create policy "stores_select_public"
  on public.stores for select to anon, authenticated using (true);

drop policy if exists "brands_select_public" on public.brands;
create policy "brands_select_public"
  on public.brands for select to anon, authenticated using (true);

drop policy if exists "retailers_select_public" on public.retailers;
create policy "retailers_select_public"
  on public.retailers for select to anon, authenticated using (true);

drop policy if exists "batches_select_public" on public.batches;
create policy "batches_select_public"
  on public.batches for select to anon, authenticated using (true);
