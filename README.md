# 247day26

NACS Foundation 24/7 Response Dashboard.

## Local development (production Supabase)

1. Copy `.env.example` to `.env` (or use the repo `.env` if already configured).
2. Set `SUPABASE_URL` and `SUPABASE_ANON_KEY` for the **24/7** project (`xmrpsilivjkybksvzjbx`).
3. For **Data Ingestion** writes, add `SUPABASE_SERVICE_ROLE_KEY` from [Supabase Dashboard](https://supabase.com/dashboard/project/xmrpsilivjkybksvzjbx/settings/api) → **service_role** (Vercel `env pull` does not download secret values).
4. Optional: `MAPBOX_ACCESS_TOKEN` for geocoding during ingest.
5. `npm install && npm run dev` → http://localhost:8847

Map and analytics use production data (~6.5k stores) once step 2 is set. `npm run seed:local` only fills `data/stores.json` when Supabase is not configured.
