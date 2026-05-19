-- Run in Supabase → SQL Editor to wipe stores/brands/batches/retailers (same data Vercel reads).
-- Order respects foreign keys.

delete from public.stores;
delete from public.brands;
delete from public.batches;
delete from public.retailers;
