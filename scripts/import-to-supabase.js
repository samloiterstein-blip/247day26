#!/usr/bin/env node
"use strict";

/**
 * Import data/stores.json (+ optional brand profiles) into Supabase.
 * Creates one batch row; all stores reference that batch_id via ingest_confirm_stores.
 *
 * Requires: SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_SECRET_KEY)
 *
 * Usage: npm run import:supabase
 */

const fs = require("fs");
const path = require("path");
const persistence = require("../lib/persistence");

const root = path.join(__dirname, "..");

async function main() {
  if (!persistence.useSupabase()) {
    console.error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the environment.");
    process.exit(1);
  }

  const storesPath = path.join(root, "data", "stores.json");
  const brandsPath = path.join(root, "data", "brand-profiles.json");

  if (!fs.existsSync(storesPath)) {
    console.error("Missing", storesPath);
    process.exit(1);
  }

  const stores = JSON.parse(fs.readFileSync(storesPath, "utf8"));
  if (!Array.isArray(stores)) {
    console.error("stores.json must be an array");
    process.exit(1);
  }

  console.log("Importing", stores.length, "stores (single batch)…");
  await persistence.writeStores(root, stores);

  if (fs.existsSync(brandsPath)) {
    const brands = JSON.parse(fs.readFileSync(brandsPath, "utf8"));
    const keys = Object.keys(brands || {});
    console.log("Merging", keys.length, "brand profile keys into brands table…");
    for (const k of keys) {
      const b = brands[k];
      await persistence.upsertBrandProfile(root, k, {
        displayName: b.displayName,
        offer: b.offer,
        logoUrl: b.logoUrl,
      });
    }
  }

  console.log("Done.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
