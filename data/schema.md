# NACS Map — official database schema

This file is the **source of truth** for `public.retailers`, `public.batches`, `public.brands`, `public.stores`, the `ingest_confirm_stores` RPC, and the `brand-logos` storage bucket.

| Artifact | Role |
|----------|------|
| [../supabase/schema.sql](../supabase/schema.sql) | **Executable** bootstrap for an **empty** database (run in Supabase SQL Editor or `psql`). |
| [../supabase/migrations/2026-05-03_retailers_banners.sql](../supabase/migrations/2026-05-03_retailers_banners.sql) | Migration A — pre-2026-05 schema (`brands` only) → 3NF model (`retailers` + `brands` banners). Idempotent. |
| [../supabase/migrations/2026-05-03_dedup.sql](../supabase/migrations/2026-05-03_dedup.sql) | Migration B — adds `stores.address_norm`, `normalize_address()` SQL function, unique `(brand_id, address_norm)` constraint, and rebuilds the RPC to skip duplicates via `ON CONFLICT DO NOTHING`. Idempotent. |
| [../supabase/migrations/2026-05-03_per_banner_offers.sql](../supabase/migrations/2026-05-03_per_banner_offers.sql) | Migration C — moves `offer` from `retailers` → `brands` (per-banner). Backfills + drops `retailers.offer`. RPC accepts a per-banner `offer` field. Idempotent. |
| [../supabase/clear_all_data.sql](../supabase/clear_all_data.sql) | Deletes all rows in `stores`, `brands`, `batches`, `retailers` (maintenance). |

---

## Hierarchy

```
retailers ──< brands (= banner) ──< stores
                                   batches ──< stores
```

* **retailer** — the umbrella organization (e.g. *Par Pacific*, *Casey's*, *Sheetz*) used to group banners and scope deduplication. Has no offer column itself.
* **brand (banner)** — a sub-brand under the retailer with its own **logo and offer** (e.g. *Hele*, *76*, *nomnom* may each carry a different promo). For single-banner retailers there is exactly one brand whose `name` matches the retailer.
* **store** — an individual location row.
* **batch** — one upload event (one CSV/XLSX/PDF/DOCX), linked to the retailer it was uploaded under.

### Why this is 3NF

`offer` and `logo_url` both depend on the **banner**, not on the umbrella retailer (different banners under the same retailer can run different promotions), so they live on `brands`. `retailers` only stores attributes that depend on the umbrella itself (currently just `name`/`notes`), and is the unit of grouping for batches and the dedup scope for stores.

> Migration history: pre-2026-05 the offer was on `brands`; an interim model (Migration A) moved it to `retailers` under the assumption of one offer per retailer; Migration C moves it back to `brands` once we confirmed real-world retailers run different per-banner promos.

---

## `public.retailers`

Umbrella organization. Used to group banners and scope dedup. **No `offer` column** — offers live on `brands`.

| Code | Use |
|------|-----|
| [supabase/schema.sql](../supabase/schema.sql) `ingest_confirm_stores` | Upserts on `name`. |
| [lib/persistence.js](../lib/persistence.js) `readStores` | Joins `brands → retailers ( name )`. |
| [lib/persistence.js](../lib/persistence.js) `getBrandProfile` | Loads `name` + banner list (with `logo_url` and `offer` per banner). |
| [server.js](../server.js) `GET /api/brand-profile` | Surfaces saved retailer + per-banner state to the ingest UI. |

**DDL (reference)**

```sql
create table public.retailers (
  id          uuid primary key default gen_random_uuid(),
  name        text not null,
  notes       text,
  updated_at  timestamptz not null default now()
);

create unique index retailers_name_unique on public.retailers (name);
```

---

## `public.batches`

One row per ingest/confirm upload. Tracks **which retailer** the upload belongs to and the original filename.

| Code | Use |
|------|-----|
| [lib/persistence.js](../lib/persistence.js) `createUploadBatch` | `insert` with `retailer_id` + `source`. |
| [lib/persistence.js](../lib/persistence.js) `readStores` | Embeds `batches ( source )`. |
| [lib/persistence.js](../lib/persistence.js) `rowToStoreApi` | Maps `batches.source` to API `source`. |
| [server.js](../server.js) `POST /api/stores/confirm` | Passes `batchSource` into `ingestConfirmStores`. |
| [public/ingest.js](../public/ingest.js) `confirmStores` | Sends `source` on each confirm chunk. |

**DDL (reference)**

```sql
create table public.batches (
  id           uuid primary key default gen_random_uuid(),
  retailer_id  uuid references public.retailers(id) on delete restrict,
  source       text,
  uploaded_at  timestamptz not null default now()
);

create index batches_retailer_id_idx on public.batches (retailer_id);
```

---

## `public.brands` (banner)

A sub-brand under a retailer. Holds **per-banner logo and per-banner offer text** plus an optional human display name. `(retailer_id, name)` is unique — the same banner name can appear under different retailers without collision.

| Code | Use |
|------|-----|
| [supabase/schema.sql](../supabase/schema.sql) `ingest_confirm_stores` | Upserts one row per banner under the retailer; writes `offer` and `logo_url`. |
| [lib/persistence.js](../lib/persistence.js) `readStores` | Joins `brands ( name, display_name, logo_url, offer, retailer_id )`. |
| [lib/persistence.js](../lib/persistence.js) `findKnownBrandsByName` | Looks up saved banners by name to pre-fill logos and offers in the QA panel. |
| [lib/persistence.js](../lib/persistence.js) `saveBrandLogoSupabase` | Uploads to `brand-logos` bucket; the resulting `publicUrl` becomes `brands.logo_url`. |

**DDL (reference)**

```sql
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
```

---

## `public.stores`

Individual location rows. Linked to one banner via `brand_id` and one upload via `batch_id`. The retailer is reached via `brand_id → brands.retailer_id`. **No** offer/logo/source columns on this table — those live one level up.

| Column | Notes |
|--------|-------|
| `name`         | Display name shown on the marker popup. Defaults to `site_label` or banner name. |
| `site_label`   | The "Site Name" / "Location" cell from the source spreadsheet (e.g. `Kapahulu`). |
| `site_number`  | The "Site #" / "Store #" cell (e.g. `61081`). |
| `address_norm` | Normalized form of `address` (`public.normalize_address(address)`). Backs the unique `(brand_id, address_norm)` index — the DB enforces dedup so re-uploads of the same store list don't double-write rows. |

| Code | Use |
|------|-----|
| [lib/persistence.js](../lib/persistence.js) `readStores` | Primary `from("stores")` + joins. Paginates in 1000-row pages. |
| [lib/persistence.js](../lib/persistence.js) `getStoreCount` | `count` head request on `stores`. |
| [lib/persistence.js](../lib/persistence.js) `ingestConfirmStores` / `writeStores` | Data reaches DB only via the `ingest_confirm_stores` RPC. |
| [lib/persistence.js](../lib/persistence.js) `clearStores` | `delete` rows from stores → brands → batches → retailers. |
| [server.js](../server.js) `GET /api/stores` | `persistence.readStores` for the map. |
| [public/app.js](../public/app.js) | `fetch("/api/stores")` for Leaflet markers/popups. |
| [scripts/prune-local-stores-not-in-supabase.js](../scripts/prune-local-stores-not-in-supabase.js) | Compares local JSON ids to `stores.id`. |

**DDL (reference)**

```sql
create table public.stores (
  id               uuid primary key default gen_random_uuid(),
  brand_id         uuid not null references public.brands(id)  on delete restrict,
  batch_id         uuid not null references public.batches(id) on delete restrict,
  name             text not null default '',
  site_label       text,
  site_number      text,
  address          text,
  city             text,
  state            text,
  zip              text,
  lat              double precision,
  lon              double precision,
  geocoded_address text,
  added_at         timestamptz not null default now()
);

create index        stores_brand_id_idx          on public.stores (brand_id);
create index        stores_batch_id_idx          on public.stores (batch_id);
create index        stores_state_idx             on public.stores (state);
create index        stores_added_at_idx          on public.stores (added_at);
create unique index stores_brand_address_unique on public.stores (brand_id, address_norm);
```

---

## Storage: `brand-logos`

Public bucket for uploaded banner logos.

| Code | Use |
|------|-----|
| [supabase/schema.sql](../supabase/schema.sql) | Ensures bucket + read policy on `storage.objects`. |
| [lib/persistence.js](../lib/persistence.js) `saveBrandLogoSupabase` | `storage.from("brand-logos").upload` + `getPublicUrl`. |

---

## RPC: `public.ingest_confirm_stores(p_payload jsonb)`

**Definition:** [../supabase/schema.sql](../supabase/schema.sql) (function `ingest_confirm_stores`).

Atomically:

1. Upserts the `retailers` row (no offer column on retailers anymore).
2. Links `batches.retailer_id` to that retailer.
3. Upserts every banner in `payload.brands` under that retailer (sets `logo_url`, `display_name`, **`offer`**). If a banner doesn't carry its own `offer`, the legacy top-level `retailer_offer` is used as a default.
4. For each store: looks up `brand_id` by `(retailer_id, store.brand_name)` (case-insensitive, banner auto-created if missing), computes `address_norm` via `public.normalize_address(address)`, and inserts with `ON CONFLICT (brand_id, address_norm) DO NOTHING`. Duplicate rows are silently skipped.

**Payload**

```jsonc
{
  "batch_id":       "<uuid>",                                     // required
  "retailer_label": "Par Pacific",                                // required
  "retailer_offer": "Default offer for any banner without its own", // optional, legacy default

  "brands": [
    { "name": "Hele",   "display_name": "Hele",   "logo_url": "https://…/hele.png",   "offer": "Free coffee" },
    { "name": "76",     "display_name": "76",     "logo_url": "https://…/76.png",     "offer": "$1 fountain drink" },
    { "name": "nomnom", "display_name": "nomnom", "logo_url": "https://…/nomnom.png", "offer": null }
  ],

  "stores": [
    {
      "id":          "<uuid>",                       // optional
      "brand_name":  "Hele",                         // must match a brands[].name
      "site_label":  "Kapahulu",                     // optional
      "site_number": "61081",                        // optional
      "name":        "Hele · Kapahulu",              // optional display name
      "address":     "707 Kapahulu Ave, Honolulu, HI 96816",
      "city": "Honolulu", "state": "HI", "zip": "96816",
      "lat": 21.27,  "lon": -157.81,
      "geocoded_address": "707 Kapahulu Avenue, Honolulu, Hawaii 96816, United States",
      "added_at": "2026-05-03T20:11:22.104+00:00"
    }
  ]
}
```

For **single-banner uploads** (no `Store Brand` column detected), the server sends `brands = [{ name: retailer_label, offer, … }]` and every store carries `brand_name = retailer_label`.

**Returns:** `{ added, skipped, total, batch_id, retailer_id }` where `added` + `skipped` equals the number of rows in `payload.stores` for the chunk; `skipped` is the count caught by the dedup constraint; `total` is `count(*)` from `public.stores`.

| Code | Use |
|------|-----|
| [lib/persistence.js](../lib/persistence.js) `rpcIngestChunks` | `supabase.rpc("ingest_confirm_stores", { p_payload })`. |
| [lib/persistence.js](../lib/persistence.js) `storeToRpcPayload` | Builds each store object inside `p_payload.stores`. |

---

## Row Level Security

[../supabase/schema.sql](../supabase/schema.sql) enables RLS on `retailers`, `batches`, `brands`, `stores`. The app uses the **service role** key server-side, which bypasses RLS for API routes.

---

## Scripts

| Script | Purpose |
|--------|---------|
| [scripts/clear-all-data.js](../scripts/clear-all-data.js) | Loads `.env`, calls `clearStores`, resets local JSON + uploads. |
| [scripts/import-to-supabase.js](../scripts/import-to-supabase.js) | Bulk import from `data/stores.json` via `writeStores`. |
| [npm run clear:data](../package.json) | Runs `scripts/clear-all-data.js`. |

---

## Ingestion flow (UX)

The data-ingestion screen is a four-step wizard. **Step 1** asks only for the file — retailer, offer, and per-banner logos are all captured **after** parsing.

```
1. Upload   2. Processing   3. Review & Confirm   4. Done
```

### 1. Upload
Drop a file. An "Advanced" disclosure lets power users pre-fill retailer, offer, or fallback logo, but all are optional.

### 2. Processing
Server-side:
- `lib/parseFile.js` extracts rows + auto-detects the `Store Brand` (banner), `Site Name` (label), `Site #` (number), and address columns. **Within-file duplicates** (same banner + normalized address) are dropped before geocoding.
- Mapbox geocoding runs as an SSE stream.

### 3. Review & Confirm
- **Retailer** field is pre-filled. The server picks, in priority order: an explicit hint, the most-frequent retailer that any detected banner already belongs to in `public.brands`, a filename guess, or — for a single-banner file — the banner name itself. A green `known` pill shows when the retailer matches an existing `retailers` row, in which case its banners' saved logos and offers are pulled in automatically.
- **Banners** panel renders one row per detected banner with its store count, a logo slot, and a per-banner **Offer text** textarea. Saved values are pre-filled; any banner without a saved offer inherits the file-detected promo (if any) so users can tweak from there. Logo uploads go to `POST /api/banner-logo` and land in the `brand-logos` bucket.
- A **duplicate notice** is shown when any of the parsed addresses already exist in `public.stores` for the chosen retailer. Editing the retailer name re-runs the check (`POST /api/duplicates-check`).
- The existing **Flagged / 5% sample / All stores** tabs let you spot-check before confirming.

### 4. Done
The done panel reports both `added` and `skipped` counts. Skipped rows are duplicates that the DB unique constraint caught.
