#!/usr/bin/env node
"use strict";

/**
 * Clean slate: empty local data files, remove brand logo uploads, and when
 * SUPABASE_* env is set, delete all rows in stores, brands, batches (same DB Vercel uses).
 *
 * Usage: node scripts/clear-all-data.js
 * Loads root .env (no dotenv package required).
 */

const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const envPath = path.join(root, ".env");

function parseDotenv(content) {
  const out = {};
  for (const line of content.split("\n")) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq <= 0) continue;
    const key = t.slice(0, eq).trim();
    let val = t.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function localPaths(projectRoot) {
  return {
    dataFile: path.join(projectRoot, "data", "stores.json"),
    brandFile: path.join(projectRoot, "data", "brand-profiles.json"),
    uploadsDir: path.join(projectRoot, "public", "uploads", "brands"),
  };
}

async function main() {
  if (fs.existsSync(envPath)) {
    const parsed = parseDotenv(fs.readFileSync(envPath, "utf8"));
    for (const [k, v] of Object.entries(parsed)) {
      if (v !== "") process.env[k] = v;
    }
  }

  const persistence = require("../lib/persistence");
  await persistence.clearStores(root);

  const { dataFile, brandFile, uploadsDir } = localPaths(root);
  fs.mkdirSync(path.dirname(dataFile), { recursive: true });
  fs.writeFileSync(dataFile, "[]\n");
  fs.writeFileSync(brandFile, "{}\n");

  if (fs.existsSync(uploadsDir)) {
    for (const name of fs.readdirSync(uploadsDir)) {
      fs.unlinkSync(path.join(uploadsDir, name));
    }
  }

  const mode = persistence.useSupabase()
    ? "Supabase tables stores, brands, batches"
    : "local JSON only (no Supabase credentials in .env)";
  console.log(`Done. Cleared ${mode}; reset data files and public/uploads/brands/.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
