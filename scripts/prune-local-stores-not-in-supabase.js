#!/usr/bin/env node
"use strict";

/**
 * Drops rows in data/stores.json that do not exist in Supabase (by store id).
 * Keeps only local entries whose id is still in public.stores.
 *
 * Usage:
 *   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/prune-local-stores-not-in-supabase.js
 */

const fs = require("fs");
const path = require("path");
const { createClient } = require("@supabase/supabase-js");

const root = path.join(__dirname, "..");
const storesPath = path.join(root, "data", "stores.json");

async function main() {
  const url = process.env.SUPABASE_URL;
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    process.env.SB_SECRET_KEY;
  if (!url || !key) {
    console.error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (or SUPABASE_SECRET_KEY).");
    process.exit(1);
  }

  if (!fs.existsSync(storesPath)) {
    console.error("Missing", storesPath);
    process.exit(1);
  }

  const supabase = createClient(url, key, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const ids = new Set();
  let from = 0;
  const page = 1000;
  for (;;) {
    const { data: rows, error } = await supabase
      .from("stores")
      .select("id")
      .order("id", { ascending: true })
      .range(from, from + page - 1);
    if (error) throw error;
    if (!rows || rows.length === 0) break;
    for (const r of rows) ids.add(String(r.id));
    if (rows.length < page) break;
    from += page;
  }

  const raw = fs.readFileSync(storesPath, "utf8");
  const local = JSON.parse(raw);
  if (!Array.isArray(local)) {
    console.error("stores.json must be a JSON array");
    process.exit(1);
  }

  const before = local.length;
  const kept = local.filter((s) => {
    const id = s && s.id != null ? String(s.id) : "";
    return id && ids.has(id);
  });
  const removed = before - kept.length;

  fs.writeFileSync(storesPath, JSON.stringify(kept, null, 2));
  console.log(
    `Supabase store ids: ${ids.size}. Local before: ${before}. Removed (not in Supabase): ${removed}. Kept: ${kept.length}.`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
