#!/usr/bin/env node
"use strict";

/**
 * Reads root .env and runs `vercel env add` for each non-empty key
 * into production, preview (if Git-linked), and development.
 *
 * Usage: node scripts/push-env-to-vercel.js
 * Requires: npx vercel, linked project (.vercel/project.json)
 */

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const root = path.join(__dirname, "..");
const envPath = path.join(root, ".env");

const SENSITIVE_KEYS = new Set([
  "SUPABASE_SERVICE_ROLE_KEY",
  "SUPABASE_SECRET_KEY",
  "SB_SECRET_KEY",
  "SUPABASE_ANON_KEY",
  "MAPBOX_ACCESS_TOKEN",
  "MAPBOX_TOKEN",
]);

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

function runVercelEnvAdd(key, value, envName, sensitive) {
  const args = ["--yes", "vercel", "env", "add", key, envName, "--value", value, "--yes"];
  // Vercel disallows --sensitive for the Development target; use for Production only.
  if (sensitive && envName === "production") args.push("--sensitive");
  args.push("--force");
  const r = spawnSync("npx", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
  if (r.status !== 0) {
    console.error(r.stderr || r.stdout || `Failed: ${key} ${envName}`);
    return false;
  }
  console.log(`OK ${key} → ${envName}`);
  return true;
}

function main() {
  if (!fs.existsSync(envPath)) {
    console.error("Missing .env — copy from .env.example and fill values.");
    process.exit(1);
  }

  const vars = parseDotenv(fs.readFileSync(envPath, "utf8"));
  const targetEnvs = ["production", "development"];

  const keys = Object.keys(vars).filter((k) => vars[k] !== "");
  if (keys.length === 0) {
    console.error("No non-empty values in .env");
    process.exit(1);
  }

  if (!vars.SUPABASE_URL || !String(vars.SUPABASE_URL).trim()) {
    console.warn(
      "Warning: SUPABASE_URL is empty — add it to .env and re-run, or set in Vercel Dashboard."
    );
  }

  for (const key of keys) {
    const value = vars[key];
    const sensitive = SENSITIVE_KEYS.has(key);
    for (const envName of targetEnvs) {
      runVercelEnvAdd(key, value, envName, sensitive);
    }
  }

  console.log("\nDone. Run: npx vercel env ls");
  console.log("Preview: if your project links Git, add preview vars in Dashboard or: npx vercel env add KEY preview");
}

main();
