#!/usr/bin/env node
"use strict";

/**
 * Seed data/stores.json from NACS_C_Store_Locations.csv for local dev
 * (when Supabase is not configured).
 *
 * Usage: npm run seed:local
 */

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { parseFile } = require("../lib/parseFile");
const persistence = require("../lib/persistence");

const root = path.join(__dirname, "..");
const csvPath = path.join(root, "NACS_C_Store_Locations.csv");

async function main() {
  if (!fs.existsSync(csvPath)) {
    console.error(`Missing ${csvPath}`);
    process.exit(1);
  }

  const buf = fs.readFileSync(csvPath);
  const { stores, error, inFileDuplicates } = await parseFile(buf, path.basename(csvPath));
  if (error) {
    console.error("Parse failed:", error);
    process.exit(1);
  }

  const withMeta = stores.map((s) => ({
    ...s,
    id: crypto.randomUUID(),
    source: path.basename(csvPath),
    confirmedAt: new Date().toISOString(),
  }));

  await persistence.writeStores(root, withMeta);

  const withCoords = withMeta.filter(
    (s) => Number.isFinite(Number(s.lat)) && Number.isFinite(Number(s.lon))
  );
  console.log(
    `Seeded ${withMeta.length} stores (${withCoords.length} with coordinates` +
      (inFileDuplicates ? `, ${inFileDuplicates} in-file duplicates dropped` : "") +
      ") into data/stores.json"
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
