"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { createClient } = require("@supabase/supabase-js");
const { parseUsAddressParts, normalizeAddressFields } = require("./addressParts");
const {
  geocodeAddress,
  resolveMapboxToken,
  storeNeedsGeocodeGapFill,
  buildSupabaseAddressPatchFromGeocode,
  retailerStateHint,
} = require("./geocode");
const { ALLOWED_LOGO_EXT } = require("./logoUploadAllowlist");
const { processBrandImage } = require("./processBrandImage");
const { stripStoreNumberFromLabel } = require("./stripStoreName");

const INGEST_RPC_CHUNK = Math.max(
  50,
  Math.min(500, Number(process.env.INGEST_RPC_CHUNK) || 250)
);

function normalizeBrandKey(s) {
  return String(s || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function serviceRoleKeyFromEnv() {
  const raw =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    process.env.SB_SECRET_KEY ||
    "";
  return String(raw).trim();
}

function anonKeyFromEnv() {
  return (process.env.SUPABASE_ANON_KEY || "").trim();
}

function supabaseUrlFromEnv() {
  return (process.env.SUPABASE_URL || "").trim();
}

/** API key for Supabase client: service_role when set, else anon (read-only with RLS). */
function supabaseApiKeyFromEnv() {
  return serviceRoleKeyFromEnv() || anonKeyFromEnv();
}

/** True when the app can read from Supabase (map, analytics, GET /api/stores). */
function useSupabase() {
  return Boolean(supabaseUrlFromEnv() && supabaseApiKeyFromEnv());
}

/** True when server-side writes are available (ingest confirm, uploads, admin). */
function useSupabaseWrites() {
  return Boolean(supabaseUrlFromEnv() && serviceRoleKeyFromEnv());
}

/**
 * Booleans only — for /api/data-backend (debug Vercel vs local .env without exposing secrets).
 */
function getSupabaseEnvStatus() {
  const url = supabaseUrlFromEnv();
  const serviceKey = serviceRoleKeyFromEnv();
  const anon = anonKeyFromEnv();
  return {
    useSupabase: useSupabase(),
    useSupabaseWrites: useSupabaseWrites(),
    hasSupabaseUrl: Boolean(url),
    hasServiceRoleKey: Boolean(serviceKey),
    hasAnonKey: Boolean(anon),
    /** Local dev: map reads work; ingest needs service_role in .env. */
    readViaAnonOnly: Boolean(anon) && !serviceKey && useSupabase(),
    /** Often set in Vercel by mistake instead of the service_role secret. */
    hasAnonKeyOnly: Boolean(anon) && !serviceKey,
  };
}

let supabaseClient = null;
function getSupabase() {
  if (!useSupabase()) return null;
  if (!supabaseClient) {
    const url = supabaseUrlFromEnv();
    const key = supabaseApiKeyFromEnv();
    supabaseClient = createClient(url, key, {
      auth: { autoRefreshToken: false, persistSession: false },
    });
  }
  return supabaseClient;
}

/** New row in public.batches (UUID identifies one CSV / confirm upload). */
async function createUploadBatch(opts = {}) {
  const supabase = getSupabase();
  const id = crypto.randomUUID();
  const row = { id };
  const src = opts.source != null ? String(opts.source).trim() : "";
  if (src) row.source = src;
  // batches.retailer_id is set by the RPC during ingest_confirm_stores
  const { error } = await supabase.from("batches").insert(row);
  if (error) throw error;
  return id;
}

// ─── File backend ───────────────────────────────────────────────────

function filePaths(projectRoot) {
  return {
    dataFile: path.join(projectRoot, "data", "stores.json"),
    brandFile: path.join(projectRoot, "data", "brand-profiles.json"),
    uploadsDir: path.join(projectRoot, "public", "uploads", "brands"),
  };
}

function readStoresFile(projectRoot) {
  const { dataFile } = filePaths(projectRoot);
  try {
    return JSON.parse(fs.readFileSync(dataFile, "utf8"));
  } catch {
    return [];
  }
}

function writeStoresFile(projectRoot, stores) {
  const { dataFile } = filePaths(projectRoot);
  fs.writeFileSync(dataFile, JSON.stringify(stores, null, 2));
}

function readBrandProfilesFile(projectRoot) {
  const { brandFile } = filePaths(projectRoot);
  try {
    return JSON.parse(fs.readFileSync(brandFile, "utf8"));
  } catch {
    return {};
  }
}

function writeBrandProfilesFile(projectRoot, data) {
  const { brandFile } = filePaths(projectRoot);
  fs.writeFileSync(brandFile, JSON.stringify(data, null, 2));
}

async function saveBrandLogoFile(projectRoot, file, options = {}) {
  const { uploadsDir } = filePaths(projectRoot);
  fs.mkdirSync(uploadsDir, { recursive: true });
  const ext = path.extname(file.originalname || "").toLowerCase() || ".png";
  if (!ALLOWED_LOGO_EXT.has(ext)) {
    throw new Error("Logo must be PNG, JPG, GIF, WebP, SVG, or PDF");
  }
  const mime = (file.mimetype || "").toLowerCase();
  if (
    mime &&
    !mime.startsWith("image/") &&
    mime !== "application/pdf" &&
    mime !== "application/octet-stream" &&
    ext !== ".svg" &&
    ext !== ".pdf"
  ) {
    throw new Error("Invalid logo file type");
  }
  const processed = await processBrandImage(file.buffer, file.originalname, options);
  const name = crypto.randomBytes(16).toString("hex") + processed.ext;
  const dest = path.join(uploadsDir, name);
  fs.writeFileSync(dest, processed.buffer);
  return `/uploads/brands/${name}`;
}

// ─── Enrich + RPC payload ────────────────────────────────────────────

function enrichStore(s) {
  let city = s.city ?? null;
  let zip = s.zip ?? null;
  let state = s.state ?? null;
  if ((!city || !zip || !state) && s.address) {
    const p = parseUsAddressParts(s.address);
    if (!city) city = p.city;
    if (!zip) zip = p.zip;
    if (!state) state = p.state;
  }
  const norm = normalizeAddressFields({ city, state, zip, address: s.address });
  return { ...s, city: norm.city, state: norm.state, zip: norm.zip };
}

/** Slim per-store payload for ingest_confirm_stores. The retailer offer + per-banner
 *  logos are passed at the top of the payload; each store row only needs to identify
 *  which banner it belongs to via `brand_name`. */
function storeToRpcPayload(s, retailerLabel) {
  const e = enrichStore(s);
  const name = String(e.subBrand || e.brand_name || e.brand || retailerLabel || "").trim();
  const banner = String(
    e.subBrand || e.brand_name || e.brand || retailerLabel || ""
  ).trim();
  return {
    id: e.id,
    brand_name: banner,
    name,
    site_label: e.siteLabel != null ? String(e.siteLabel) : "",
    site_number: e.siteNumber != null ? String(e.siteNumber) : "",
    address: e.address ?? "",
    city: e.city ?? "",
    zip: e.zip ?? "",
    state: e.state ?? "",
    lat: e.lat,
    lon: e.lon,
    geocoded_address: e.geocodedAddress ?? "",
    geocodedAddress: e.geocodedAddress,
    added_at: e.addedAt,
    addedAt: e.addedAt,
  };
}

const STORAGE_BUCKET = "brand-logos";

async function saveBrandLogoSupabase(file, options = {}) {
  const supabase = getSupabase();
  const ext = path.extname(file.originalname || "").toLowerCase() || ".png";
  if (!ALLOWED_LOGO_EXT.has(ext)) {
    throw new Error("Logo must be PNG, JPG, GIF, WebP, SVG, or PDF");
  }
  const mime = (file.mimetype || "").toLowerCase();
  if (
    mime &&
    !mime.startsWith("image/") &&
    mime !== "application/pdf" &&
    mime !== "application/octet-stream" &&
    ext !== ".svg" &&
    ext !== ".pdf"
  ) {
    throw new Error("Invalid logo file type");
  }

  const processed = await processBrandImage(file.buffer, file.originalname, options);
  const objectPath = `${crypto.randomBytes(16).toString("hex")}${processed.ext}`;

  const { error } = await supabase.storage
    .from(STORAGE_BUCKET)
    .upload(objectPath, processed.buffer, { contentType: processed.contentType, upsert: false });

  if (error) throw new Error(error.message || "Logo upload failed");

  const { data: pub } = supabase.storage.from(STORAGE_BUCKET).getPublicUrl(objectPath);
  return pub.publicUrl;
}

function rowToStoreApi(r) {
  const b = r.brands || {};
  const bat = r.batches || {};
  const ret = (b && b.retailers) || {};
  const bannerName = b.display_name || b.name || "";
  const retailerName = ret.name || "";
  const norm = normalizeAddressFields({
    city: r.city,
    state: r.state,
    zip: r.zip,
    address: r.address,
  });
  return {
    id: r.id,
    name: r.name ?? "",
    siteLabel: r.site_label || null,
    siteNumber: r.site_number || null,
    address: r.address,
    city: norm.city ?? r.city,
    zip: norm.zip ?? r.zip,
    state: norm.state,
    // `brand` carries the banner display name (legacy field name kept for the front-end).
    brand: bannerName,
    bannerName,
    retailer: retailerName,
    // Offer now lives on the banner (each banner can carry its own promo).
    offer: b.offer || null,
    logoUrl: b.logo_url || null,
    lat: r.lat,
    lon: r.lon,
    geocodedAddress: r.geocoded_address,
    source: bat.source != null ? bat.source : null,
    addedAt: r.added_at,
    brandId: r.brand_id,
    batchId: r.batch_id,
    batchUploadedAt: bat.uploaded_at || null,
    brandName: b.name || bannerName,
  };
}

// ─── Public API ─────────────────────────────────────────────────────

/** Exact row count in public.stores (for confirm UI “Total stores”). */
async function getStoreCount(projectRoot) {
  if (useSupabase()) {
    const supabase = getSupabase();
    const { count, error } = await supabase
      .from("stores")
      .select("*", { count: "exact", head: true });
    if (error) throw error;
    return count ?? 0;
  }
  return readStoresFile(projectRoot).length;
}

/** Supabase JS caps a single select at 1000 rows; paginate with .range() to return everything. */
const STORES_PAGE_SIZE = 1000;

async function readStores(projectRoot) {
  if (useSupabase()) {
    const supabase = getSupabase();
    const selectCols = `
        id,
        name,
        site_label,
        site_number,
        address,
        city,
        state,
        zip,
        lat,
        lon,
        geocoded_address,
        added_at,
        brand_id,
        batch_id,
        brands ( name, display_name, logo_url, offer, retailer_id, retailers ( name ) ),
        batches ( source, uploaded_at )
      `;
    const all = [];
    for (let from = 0; ; from += STORES_PAGE_SIZE) {
      const to = from + STORES_PAGE_SIZE - 1;
      const { data, error } = await supabase
        .from("stores")
        .select(selectCols)
        .order("added_at", { ascending: true })
        .range(from, to);
      if (error) throw error;
      const rows = data || [];
      all.push(...rows);
      if (rows.length < STORES_PAGE_SIZE) break;
    }
    return all.map(rowToStoreApi);
  }
  return readStoresFile(projectRoot);
}

async function rpcIngestChunks(supabase, batchId, retailerLabel, rows, opts = {}) {
  const retailerOffer = opts.retailerOffer != null ? String(opts.retailerOffer) : "";
  const banners = Array.isArray(opts.banners) ? opts.banners : [];

  let addedSum = 0;
  let skippedSum = 0;
  let lastTotal = null;
  for (let i = 0; i < rows.length; i += INGEST_RPC_CHUNK) {
    const slice = rows.slice(i, i + INGEST_RPC_CHUNK);
    const payload = {
      batch_id: batchId,
      retailer_label: retailerLabel || "",
      retailer_offer: retailerOffer,
      brands: banners.map((b) => ({
        name: String(b.name || "").trim(),
        display_name: b.displayName || b.display_name || b.name || "",
        logo_url: b.logoUrl || b.logo_url || "",
        offer: b.offer != null ? String(b.offer) : "",
      })),
      stores: slice,
    };
    const { data, error } = await supabase.rpc("ingest_confirm_stores", { p_payload: payload });
    if (error) throw error;
    const d = data || {};
    addedSum += d.added ?? 0;
    skippedSum += d.skipped ?? 0;
    lastTotal = d.total != null ? d.total : lastTotal;
  }
  return { added: addedSum, skipped: skippedSum, total: lastTotal, batchId };
}

async function writeStores(projectRoot, stores) {
  if (useSupabaseWrites()) {
    const supabase = getSupabase();
    await supabase.from("stores").delete().neq("id", "00000000-0000-0000-0000-000000000000");
    await supabase.from("brands").delete().neq("id", "00000000-0000-0000-0000-000000000000");
    await supabase.from("retailers").delete().neq("id", "00000000-0000-0000-0000-000000000000");
    if (stores.length === 0) return;

    // Bulk import: derive retailer + banners from store rows. `retailer` field is
    // preferred (new model); falls back to `brand` for legacy local JSON files.
    const retailerLabel =
      (stores[0] && String(stores[0].retailer || stores[0].brand || "").trim()) ||
      stripStoreNumberFromLabel(String(stores[0]?.name || "").trim()) ||
      "Unknown";

    const bannerMap = new Map();
    for (const s of stores) {
      const banner = String(
        s.bannerName || s.subBrand || s.brand || retailerLabel
      ).trim();
      if (!banner || bannerMap.has(banner)) continue;
      bannerMap.set(banner, {
        name: banner,
        displayName: s.bannerName || s.brand || banner,
        logoUrl: s.logoUrl || null,
      });
    }
    const banners = Array.from(bannerMap.values());

    const batchId = await createUploadBatch({ source: stores[0]?.source || null });
    const rows = stores.map((s) => storeToRpcPayload(enrichStore(s), retailerLabel));
    await rpcIngestChunks(supabase, batchId, retailerLabel, rows, {
      retailerOffer: stores[0]?.offer || null,
      banners,
    });
    return;
  }
  writeStoresFile(projectRoot, stores);
}

async function clearStores(projectRoot) {
  if (useSupabaseWrites()) {
    const supabase = getSupabase();
    await supabase.from("stores").delete().neq("id", "00000000-0000-0000-0000-000000000000");
    await supabase.from("brands").delete().neq("id", "00000000-0000-0000-0000-000000000000");
    await supabase.from("batches").delete().neq("id", "00000000-0000-0000-0000-000000000000");
    await supabase.from("retailers").delete().neq("id", "00000000-0000-0000-0000-000000000000");
    return;
  }
  writeStoresFile(projectRoot, []);
}

/**
 * Append confirmed stores via the `ingest_confirm_stores` RPC.
 *
 * @param {string} projectRoot
 * @param {Array}  newStores
 * @param {string} retailerLabel — umbrella retailer name (e.g. "Par Pacific")
 * @param {{
 *   continueBatchId?: string,
 *   source?: string,
 *   retailerOffer?: string|null,
 *   banners?: Array<{ name: string, displayName?: string, logoUrl?: string|null }>,
 * }} [opts]
 */
async function ingestConfirmStores(projectRoot, newStores, retailerLabel, opts = {}) {
  if (!useSupabaseWrites()) {
    const existing = readStoresFile(projectRoot);
    const merged = [...existing, ...newStores];
    writeStoresFile(projectRoot, merged);
    return { added: newStores.length, skipped: 0, total: merged.length, batchId: null };
  }
  const supabase = getSupabase();
  const batchId =
    opts.continueBatchId || (await createUploadBatch({ source: opts.source || null }));
  const rows = newStores.map((s) => storeToRpcPayload(enrichStore(s), retailerLabel));
  const out = await rpcIngestChunks(supabase, batchId, retailerLabel || "", rows, {
    retailerOffer: opts.retailerOffer ?? null,
    banners: opts.banners || [],
  });
  return {
    added: out.added,
    skipped: out.skipped,
    total: out.total,
    batchId: out.batchId ?? batchId,
  };
}

async function upsertProfilesFromConfirmedStoresFile(projectRoot, stores) {
  const byKey = new Map();
  for (const s of stores) {
    const raw = (s.retailer || s.brand || "").trim();
    const k = normalizeBrandKey(raw);
    if (!k) continue;
    let cur = byKey.get(k);
    if (!cur) {
      cur = { displayName: raw || k, offer: null, logoUrl: null };
      byKey.set(k, cur);
    }
    if (s.offer != null && String(s.offer).trim() !== "") cur.offer = String(s.offer).trim();
    if (s.logoUrl != null && String(s.logoUrl).trim() !== "") cur.logoUrl = String(s.logoUrl).trim();
  }
  for (const [k, data] of byKey) {
    await upsertBrandProfile(projectRoot, k, data);
  }
}

/**
 * Upsert a retailer's saved offer (and optionally a single-banner logo).
 * Used by the "load saved profile" autocomplete on the ingest form.
 */
async function upsertBrandProfile(projectRoot, retailerKey, { displayName, offer, logoUrl }) {
  const k = normalizeBrandKey(retailerKey);
  if (!k) return;

  if (useSupabaseWrites()) {
    const supabase = getSupabase();
    const exactName = (displayName != null && displayName !== "" ? displayName : retailerKey).trim();
    if (!exactName) return;

    const { data: existing } = await supabase
      .from("retailers")
      .select("id, name")
      .eq("name", exactName)
      .maybeSingle();

    let retailerId = existing && existing.id ? existing.id : null;
    if (!retailerId) {
      const { data: created, error } = await supabase
        .from("retailers")
        .upsert({ name: exactName, updated_at: new Date().toISOString() }, { onConflict: "name" })
        .select("id")
        .single();
      if (error) throw error;
      retailerId = created.id;
    } else {
      await supabase
        .from("retailers")
        .update({ updated_at: new Date().toISOString() })
        .eq("id", retailerId);
    }

    // The retailer's offer + logo (legacy single-banner UX) live on the brand row
    // whose name matches the retailer name.
    if (offer !== undefined || logoUrl !== undefined) {
      const { data: existingBrand } = await supabase
        .from("brands")
        .select("id, logo_url, offer")
        .eq("retailer_id", retailerId)
        .eq("name", exactName)
        .maybeSingle();
      const patch = {
        id: existingBrand && existingBrand.id ? existingBrand.id : undefined,
        retailer_id: retailerId,
        name: exactName,
        display_name: exactName,
        updated_at: new Date().toISOString(),
      };
      if (logoUrl !== undefined) patch.logo_url = logoUrl;
      if (offer !== undefined) patch.offer = offer;
      const { error } = await supabase
        .from("brands")
        .upsert(patch, { onConflict: "retailer_id,name" });
      if (error) throw error;
    }
    return;
  }

  const all = readBrandProfilesFile(projectRoot);
  const prev = all[k] || {};
  all[k] = {
    displayName:
      displayName != null && displayName !== "" ? displayName : prev.displayName || retailerKey,
    offer: offer !== undefined ? offer : prev.offer,
    logoUrl: logoUrl !== undefined ? logoUrl : prev.logoUrl,
    updatedAt: new Date().toISOString(),
  };
  writeBrandProfilesFile(projectRoot, all);
}

async function upsertProfilesFromConfirmedStores(projectRoot, stores) {
  if (useSupabase()) return;
  await upsertProfilesFromConfirmedStoresFile(projectRoot, stores);
}

function _retailerRowToProfile(r) {
  const nm = r.name || "";
  const banners = Array.isArray(r.brands) ? r.brands : [];
  const matchingBrand =
    banners.find((b) => (b.name || "").toLowerCase() === nm.toLowerCase()) || null;
  // Legacy "offer" surface: prefer the offer on the brand whose name matches the
  // retailer (single-banner case); otherwise fall back to the first banner that
  // has any offer set.
  const legacyOffer =
    (matchingBrand && matchingBrand.offer) ||
    (banners.find((b) => b.offer) || {}).offer ||
    null;
  return {
    displayName: nm,
    offer: legacyOffer,
    logoUrl: (matchingBrand && matchingBrand.logo_url) || null,
    banners: banners.map((b) => ({
      name: b.name,
      displayName: b.display_name || b.name,
      logoUrl: b.logo_url || null,
      offer: b.offer || null,
    })),
    updatedAt: r.updated_at,
  };
}

async function readBrandProfilesObject(projectRoot) {
  if (useSupabase()) {
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from("retailers")
      .select("name, updated_at, brands ( name, display_name, logo_url, offer )");
    if (error) throw error;
    const out = {};
    for (const r of data || []) out[r.name || ""] = _retailerRowToProfile(r);
    return out;
  }
  return readBrandProfilesFile(projectRoot);
}

async function getBrandProfile(projectRoot, retailerQuery) {
  const trimmed = String(retailerQuery || "").trim();
  if (!trimmed) return null;
  if (useSupabase()) {
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from("retailers")
      .select("id, name, updated_at, brands ( name, display_name, logo_url, offer )")
      .eq("name", trimmed)
      .maybeSingle();
    if (error) throw error;
    if (!data) return null;
    return _retailerRowToProfile(data);
  }
  const k = normalizeBrandKey(retailerQuery);
  const all = readBrandProfilesFile(projectRoot);
  return all[k] || null;
}

async function saveBrandLogo(projectRoot, file, options = {}) {
  if (useSupabaseWrites()) return saveBrandLogoSupabase(file, options);
  return saveBrandLogoFile(projectRoot, file, options);
}

async function saveBrandLogoFromUrl(projectRoot, logoUrl, options = {}) {
  const url = String(logoUrl || "").trim();
  if (!url) throw new Error("logoUrl is required");
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("logoUrl must be a valid URL");
  }
  const resp = await fetch(parsed.toString());
  if (!resp.ok) throw new Error(`Failed to fetch logo (${resp.status})`);
  const arrayBuffer = await resp.arrayBuffer();
  const extFromPath = path.extname(parsed.pathname || "").toLowerCase() || ".png";
  const originalname = `remote-logo${extFromPath}`;
  const mimetype = resp.headers.get("content-type") || "application/octet-stream";
  const file = {
    originalname,
    mimetype,
    buffer: Buffer.from(arrayBuffer),
  };
  return saveBrandLogo(projectRoot, file, options);
}

function batchKeyForStore(store) {
  if (store.batchId) return String(store.batchId);
  const src = String(store.source || "").trim();
  if (src) return `local:${src.toLowerCase()}`;
  return `local:unknown:${String(store.addedAt || "").slice(0, 10) || "undated"}`;
}

function toIsoOrNull(value) {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toISOString();
}

function buildHistoryFromStores(stores) {
  const byBatch = new Map();
  for (const s of stores || []) {
    const key = batchKeyForStore(s);
    let item = byBatch.get(key);
    if (!item) {
      item = {
        batchId: key,
        retailer: s.retailer || "Unknown",
        source: s.source || null,
        uploadedAt: toIsoOrNull(s.batchUploadedAt || s.addedAt),
        stores: [],
        bannersByKey: new Map(),
      };
      byBatch.set(key, item);
    }

    item.stores.push(s);
    const storeTs = toIsoOrNull(s.batchUploadedAt || s.addedAt);
    if (storeTs && (!item.uploadedAt || storeTs > item.uploadedAt)) {
      item.uploadedAt = storeTs;
    }

    const bannerKey = String(s.brandId || s.brandName || s.bannerName || s.brand || "Unknown");
    let b = item.bannersByKey.get(bannerKey);
    if (!b) {
      b = {
        brandId: s.brandId || null,
        name: s.brandName || s.bannerName || s.brand || "Unknown",
        displayName: s.bannerName || s.brand || s.brandName || "Unknown",
        offer: s.offer || "",
        logoUrl: s.logoUrl || "",
        storeCount: 0,
      };
      item.bannersByKey.set(bannerKey, b);
    }
    b.storeCount += 1;
    if (!b.offer && s.offer) b.offer = s.offer;
    if (!b.logoUrl && s.logoUrl) b.logoUrl = s.logoUrl;
  }

  return Array.from(byBatch.values())
    .map((batch) => ({
      batchId: batch.batchId,
      retailer: batch.retailer,
      source: batch.source,
      uploadedAt: batch.uploadedAt,
      storeCount: batch.stores.length,
      bannerCount: batch.bannersByKey.size,
      banners: Array.from(batch.bannersByKey.values()).sort((a, b) =>
        a.displayName.localeCompare(b.displayName)
      ),
      stores: batch.stores,
    }))
    .sort((a, b) => String(b.uploadedAt || "").localeCompare(String(a.uploadedAt || "")));
}

function addressGapStatsForStores(storeList) {
  let missingState = 0;
  let missingZip = 0;
  let missingCity = 0;
  for (const s of storeList || []) {
    if (!String(s.state || "").trim()) missingState += 1;
    if (!String(s.zip || "").trim()) missingZip += 1;
    if (!String(s.city || "").trim()) missingCity += 1;
  }
  return {
    missingState,
    missingZip,
    missingCity,
    addressGapsTotal: missingState + missingZip + missingCity,
  };
}

async function getUploadHistory(projectRoot, opts = {}) {
  const limit = Number(opts.limit) > 0 ? Math.min(200, Number(opts.limit)) : 40;
  const stores = await readStores(projectRoot);
  const history = buildHistoryFromStores(stores).map((h) => ({
    batchId: h.batchId,
    retailer: h.retailer,
    source: h.source,
    uploadedAt: h.uploadedAt,
    storeCount: h.storeCount,
    bannerCount: h.bannerCount,
    banners: h.banners,
    ...addressGapStatsForStores(h.stores),
  }));
  return history.slice(0, limit);
}

async function getUploadBatchDetails(projectRoot, batchId) {
  const target = String(batchId || "").trim();
  if (!target) return null;
  const stores = await readStores(projectRoot);
  const all = buildHistoryFromStores(stores);
  const found = all.find((h) => h.batchId === target);
  if (!found) return null;

  let retailerId = null;
  if (useSupabase()) {
    const supabase = getSupabase();
    const { data: batchRow, error: batchErr } = await supabase
      .from("batches")
      .select("retailer_id")
      .eq("id", target)
      .maybeSingle();
    if (!batchErr && batchRow?.retailer_id) retailerId = batchRow.retailer_id;
  }

  return {
    batchId: found.batchId,
    retailer: found.retailer,
    retailerId,
    source: found.source,
    uploadedAt: found.uploadedAt,
    storeCount: found.storeCount,
    banners: found.banners,
    stores: found.stores
      .slice()
      .sort((a, b) =>
        String(a.state || "").localeCompare(String(b.state || "")) ||
        String(a.address || "").localeCompare(String(b.address || ""))
      ),
  };
}

async function updateStoreForUpload(projectRoot, batchId, storeId, patch = {}) {
  const targetBatch = String(batchId || "").trim();
  const targetStore = String(storeId || "").trim();
  if (!targetBatch || !targetStore) throw new Error("batchId and storeId are required");
  const fields = {};
  if (patch.name !== undefined) fields.name = String(patch.name || "").trim();
  if (patch.address !== undefined) fields.address = String(patch.address || "").trim();
  if (patch.siteLabel !== undefined) fields.site_label = String(patch.siteLabel || "").trim() || null;
  if (patch.siteNumber !== undefined) fields.site_number = String(patch.siteNumber || "").trim() || null;
  if (patch.city !== undefined) fields.city = String(patch.city || "").trim() || null;
  if (patch.state !== undefined) fields.state = String(patch.state || "").trim() || null;
  if (patch.zip !== undefined) fields.zip = String(patch.zip || "").trim() || null;
  if (Object.keys(fields).length === 0) throw new Error("No editable store fields supplied");

  if (useSupabaseWrites()) {
    const supabase = getSupabase();
    const { error } = await supabase
      .from("stores")
      .update(fields)
      .eq("id", targetStore)
      .eq("batch_id", targetBatch);
    if (error) throw error;
  } else {
    const stores = readStoresFile(projectRoot);
    const idx = stores.findIndex(
      (s) => String(s.id) === targetStore && batchKeyForStore(s) === targetBatch
    );
    if (idx < 0) throw new Error("Store not found in upload batch");
    if (patch.name !== undefined) stores[idx].name = String(patch.name || "").trim();
    if (patch.address !== undefined) stores[idx].address = String(patch.address || "").trim();
    if (patch.siteLabel !== undefined) stores[idx].siteLabel = String(patch.siteLabel || "").trim() || null;
    if (patch.siteNumber !== undefined) stores[idx].siteNumber = String(patch.siteNumber || "").trim() || null;
    if (patch.city !== undefined) stores[idx].city = String(patch.city || "").trim() || null;
    if (patch.state !== undefined) stores[idx].state = String(patch.state || "").trim() || null;
    if (patch.zip !== undefined) stores[idx].zip = String(patch.zip || "").trim() || null;
    writeStoresFile(projectRoot, stores);
  }

  const fresh = await getUploadBatchDetails(projectRoot, targetBatch);
  if (!fresh) return null;
  return fresh.stores.find((s) => String(s.id) === targetStore) || null;
}

async function deleteStoreForUpload(projectRoot, batchId, storeId) {
  const targetBatch = String(batchId || "").trim();
  const targetStore = String(storeId || "").trim();
  if (!targetBatch || !targetStore) throw new Error("batchId and storeId are required");

  if (useSupabaseWrites()) {
    const supabase = getSupabase();
    const { data: removed, error } = await supabase
      .from("stores")
      .delete()
      .eq("id", targetStore)
      .eq("batch_id", targetBatch)
      .select("id");
    if (error) throw error;
    if (!removed || removed.length === 0) throw new Error("Store not found in upload batch");

    const { count, error: cErr } = await supabase
      .from("stores")
      .select("*", { count: "exact", head: true })
      .eq("batch_id", targetBatch);
    if (cErr) throw cErr;
    const rem = count ?? 0;
    let batchRemoved = false;
    if (rem === 0) {
      const { error: bErr } = await supabase.from("batches").delete().eq("id", targetBatch);
      if (bErr) throw bErr;
      batchRemoved = true;
    }
    return { ok: true, removedStoreId: targetStore, batchRemoved, remainingInBatch: rem };
  }

  const stores = readStoresFile(projectRoot);
  const idx = stores.findIndex(
    (s) => String(s.id) === targetStore && batchKeyForStore(s) === targetBatch
  );
  if (idx < 0) throw new Error("Store not found in upload batch");
  stores.splice(idx, 1);
  writeStoresFile(projectRoot, stores);
  const remaining = stores.filter((s) => batchKeyForStore(s) === targetBatch).length;
  return { ok: true, removedStoreId: targetStore, batchRemoved: false, remainingInBatch: remaining };
}

async function updateBannerForUpload(projectRoot, batchId, payload = {}) {
  const targetBatch = String(batchId || "").trim();
  if (!targetBatch) throw new Error("batchId is required");
  const brandId = payload.brandId ? String(payload.brandId).trim() : "";
  const bannerName = payload.name ? String(payload.name).trim() : "";
  if (!brandId && !bannerName) throw new Error("brandId or name is required");

  const patch = {};
  if (payload.displayName !== undefined) patch.display_name = String(payload.displayName || "").trim();
  if (payload.offer !== undefined) patch.offer = String(payload.offer || "");
  if (payload.logoUrl !== undefined) patch.logo_url = String(payload.logoUrl || "").trim() || null;
  if (Object.keys(patch).length === 0) throw new Error("No editable banner fields supplied");
  patch.updated_at = new Date().toISOString();

  if (useSupabaseWrites()) {
    const supabase = getSupabase();
    let targetBrandId = brandId;
    if (!targetBrandId) {
      const { data: batch, error: batchErr } = await supabase
        .from("batches")
        .select("retailer_id")
        .eq("id", targetBatch)
        .maybeSingle();
      if (batchErr) throw batchErr;
      if (!batch || !batch.retailer_id) throw new Error("Upload batch not found");
      const { data: brand, error: brandErr } = await supabase
        .from("brands")
        .select("id")
        .eq("retailer_id", batch.retailer_id)
        .ilike("name", bannerName)
        .maybeSingle();
      if (brandErr) throw brandErr;
      if (!brand || !brand.id) throw new Error("Banner not found");
      targetBrandId = brand.id;
    }
    const { error } = await supabase.from("brands").update(patch).eq("id", targetBrandId);
    if (error) throw error;
  } else {
    const stores = readStoresFile(projectRoot);
    let changed = 0;
    for (const s of stores) {
      if (batchKeyForStore(s) !== targetBatch) continue;
      const storeBanner = String(s.brandName || s.bannerName || s.subBrand || s.brand || "").trim();
      if (bannerName && storeBanner.toLowerCase() !== bannerName.toLowerCase()) continue;
      if (payload.displayName !== undefined) {
        const nextName = String(payload.displayName || "").trim();
        if (nextName) {
          s.brand = nextName;
          s.bannerName = nextName;
          s.subBrand = nextName;
          if (!s.brandName) s.brandName = nextName;
          s.name = nextName;
        }
      }
      if (payload.offer !== undefined) s.offer = String(payload.offer || "");
      if (payload.logoUrl !== undefined) s.logoUrl = String(payload.logoUrl || "").trim() || null;
      changed += 1;
    }
    if (!changed) throw new Error("Banner not found in upload batch");
    writeStoresFile(projectRoot, stores);
  }

  const fresh = await getUploadBatchDetails(projectRoot, targetBatch);
  if (!fresh) return null;
  if (brandId) {
    return fresh.banners.find((b) => String(b.brandId || "") === brandId) || null;
  }
  return fresh.banners.find((b) => b.name.toLowerCase() === bannerName.toLowerCase()) || null;
}

/** If no batches and no stores reference this retailer’s brands, delete brands + retailer. */
async function cleanupOrphanRetailerRow(supabase, retailerId) {
  const rid = String(retailerId || "").trim();
  if (!rid) return;

  const { data: batchRows, error: bErr } = await supabase.from("batches").select("id").eq("retailer_id", rid).limit(1);
  if (bErr) throw bErr;
  if ((batchRows || []).length > 0) return;

  const { data: brandRows, error: brErr } = await supabase.from("brands").select("id").eq("retailer_id", rid);
  if (brErr) throw brErr;
  const brandIds = (brandRows || []).map((b) => b.id);
  if (brandIds.length === 0) {
    const { error: delRErr } = await supabase.from("retailers").delete().eq("id", rid);
    if (delRErr) throw delRErr;
    return;
  }

  const { count, error: cErr } = await supabase
    .from("stores")
    .select("*", { count: "exact", head: true })
    .in("brand_id", brandIds);
  if (cErr) throw cErr;
  if ((count ?? 0) > 0) return;

  const { error: delBErr } = await supabase.from("brands").delete().eq("retailer_id", rid);
  if (delBErr) throw delBErr;
  const { error: delRErr } = await supabase.from("retailers").delete().eq("id", rid);
  if (delRErr) throw delRErr;
}

/**
 * Attach this upload to an existing umbrella retailer (same `retailers.name`) and remap
 * each store’s `brand_id` to banners under that retailer. Required because `retailers.name`
 * is globally unique in Supabase.
 */
async function mergeUploadBatchOntoExistingRetailer(supabase, batchId, fromRetailerId, toRetailerId, retailerLabel) {
  const bid = String(batchId || "").trim();
  const fromId = String(fromRetailerId || "").trim();
  const toId = String(toRetailerId || "").trim();
  const label = String(retailerLabel || "").trim();
  if (!bid || !fromId || !toId || fromId === toId) return;

  const { data: targetBrands, error: tbErr } = await supabase.from("brands").select("id, name").eq("retailer_id", toId);
  if (tbErr) throw tbErr;
  const tgtList = targetBrands || [];
  if (tgtList.length === 0) {
    throw new Error("Cannot merge onto a retailer that has no banners yet.");
  }
  const byLower = new Map(tgtList.map((b) => [normalizeBrandKey(b.name), b.id]));
  const defaultBrandId = byLower.get(normalizeBrandKey(label)) || tgtList[0].id;

  const { data: batchStores, error: sErr } = await supabase.from("stores").select("id, brand_id").eq("batch_id", bid);
  if (sErr) throw sErr;
  const storesList = batchStores || [];

  if (storesList.length > 0) {
    const brandIds = [...new Set(storesList.map((s) => s.brand_id))];
    const { data: oldBrands, error: obErr } = await supabase.from("brands").select("id, name").in("id", brandIds);
    if (obErr) throw obErr;
    const oldIdToName = new Map((oldBrands || []).map((b) => [String(b.id), String(b.name || "").trim()]));

    for (const row of storesList) {
      const oldName = oldIdToName.get(String(row.brand_id)) || "";
      const nextBrandId =
        byLower.get(normalizeBrandKey(oldName)) ||
        byLower.get(normalizeBrandKey(label)) ||
        defaultBrandId;
      if (String(row.brand_id) === String(nextBrandId)) continue;
      const { error: uErr } = await supabase.from("stores").update({ brand_id: nextBrandId }).eq("id", row.id);
      if (uErr) {
        if (
          uErr.code === "23505" ||
          /duplicate key value violates unique constraint|already exists/i.test(String(uErr.message || ""))
        ) {
          const err = new Error(
            "That retailer already has a store at this address under the mapped banner. Edit or remove one of the duplicates."
          );
          err.code = "STORE_MERGE_ADDRESS_CONFLICT";
          throw err;
        }
        throw uErr;
      }
    }
  }

  const { error: batchUpdErr } = await supabase.from("batches").update({ retailer_id: toId }).eq("id", bid);
  if (batchUpdErr) throw batchUpdErr;

  await cleanupOrphanRetailerRow(supabase, fromId);
}

async function updateRetailerForUpload(projectRoot, batchId, { name }) {
  const targetBatch = String(batchId || "").trim();
  const nextName = String(name || "").trim();
  if (!targetBatch) throw new Error("batchId is required");
  if (!nextName) throw new Error("name is required");

  if (useSupabaseWrites()) {
    const supabase = getSupabase();
    const { data: batch, error: batchErr } = await supabase
      .from("batches")
      .select("retailer_id")
      .eq("id", targetBatch)
      .maybeSingle();
    if (batchErr) throw batchErr;
    if (!batch?.retailer_id) throw new Error("Upload batch not found");

    const oldRetailerId = batch.retailer_id;

    const { data: existingByName, error: findErr } = await supabase
      .from("retailers")
      .select("id, name")
      .eq("name", nextName)
      .maybeSingle();
    if (findErr) throw findErr;

    if (existingByName && String(existingByName.id) === String(oldRetailerId)) {
      return { retailerId: oldRetailerId, name: nextName };
    }

    if (existingByName && String(existingByName.id) !== String(oldRetailerId)) {
      await mergeUploadBatchOntoExistingRetailer(supabase, targetBatch, oldRetailerId, existingByName.id, nextName);
      return { retailerId: existingByName.id, name: nextName };
    }

    const { error: uErr } = await supabase
      .from("retailers")
      .update({ name: nextName, updated_at: new Date().toISOString() })
      .eq("id", oldRetailerId);
    if (uErr) {
      if (
        uErr.code === "23505" ||
        /duplicate key value violates unique constraint|already exists/i.test(String(uErr.message || ""))
      ) {
        const err = new Error("A retailer with that name already exists.");
        err.code = "RETAILER_NAME_CONFLICT";
        throw err;
      }
      throw uErr;
    }
    return { retailerId: oldRetailerId, name: nextName };
  }

  const fileStores = readStoresFile(projectRoot);
  let changed = 0;
  for (const s of fileStores) {
    if (batchKeyForStore(s) !== targetBatch) continue;
    s.retailer = nextName;
    changed += 1;
  }
  if (!changed) throw new Error("Upload batch not found or has no stores");
  writeStoresFile(projectRoot, fileStores);
  return { retailerId: null, name: nextName };
}

async function deleteUploadBatch(projectRoot, batchId) {
  const target = String(batchId || "").trim();
  if (!target) throw new Error("batchId is required");

  if (useSupabaseWrites()) {
    const supabase = getSupabase();
    const { error: e1 } = await supabase.from("stores").delete().eq("batch_id", target);
    if (e1) throw e1;
    const { error: e2 } = await supabase.from("batches").delete().eq("id", target);
    if (e2) throw e2;
    return { ok: true, deletedBatchId: target };
  }

  const stores = readStoresFile(projectRoot);
  const next = stores.filter((s) => batchKeyForStore(s) !== target);
  if (next.length === stores.length) throw new Error("Upload batch not found");
  writeStoresFile(projectRoot, next);
  return { ok: true, deletedBatchId: target };
}

function applyGeocodePatchToLocalStore(s, patch) {
  if (!patch) return;
  if (patch.lat != null) s.lat = patch.lat;
  if (patch.lon != null) s.lon = patch.lon;
  if (patch.geocoded_address != null) s.geocodedAddress = patch.geocoded_address;
  if (patch.city != null) s.city = patch.city;
  if (patch.state != null) s.state = patch.state;
  if (patch.zip != null) s.zip = patch.zip;
}

async function backfillGeocodeForUploadBatch(projectRoot, batchId) {
  const target = String(batchId || "").trim();
  if (!target) throw new Error("batchId is required");
  if (!resolveMapboxToken()) {
    throw new Error(
      "MAPBOX_ACCESS_TOKEN is not set on the server. Add it to .env or your host (e.g. Vercel) to run Mapbox geocoding."
    );
  }

  if (useSupabaseWrites()) {
    const supabase = getSupabase();
    const { data: batchRow, error: batchErr } = await supabase
      .from("batches")
      .select("retailer_id, retailers ( name )")
      .eq("id", target)
      .maybeSingle();
    if (batchErr) throw batchErr;
    const retailerLabel = batchRow?.retailers?.name || "";
    const stateHint = retailerStateHint(retailerLabel);

    const { data: rows, error } = await supabase
      .from("stores")
      .select("id, address, city, state, zip, lat, lon, geocoded_address")
      .eq("batch_id", target);
    if (error) throw error;
    const list = rows || [];
    let updated = 0;
    let skipped = 0;
    let failed = 0;
    const CONCURRENCY = Math.min(8, Math.max(3, Number(process.env.GEOCODE_BACKFILL_CONCURRENCY) || 6));

    for (let i = 0; i < list.length; i += CONCURRENCY) {
      const chunk = list.slice(i, i + CONCURRENCY);
      const parts = await Promise.all(
        chunk.map(async (row) => {
          if (!storeNeedsGeocodeGapFill(row)) {
            return "skip";
          }
          const geo = await geocodeAddress(row.address, { retailerLabel, stateHint });
          const patch = buildSupabaseAddressPatchFromGeocode(row, geo);
          if (!patch) {
            return "fail";
          }
          const { error: uerr } = await supabase.from("stores").update(patch).eq("id", row.id);
          return uerr ? "fail" : "ok";
        })
      );
      for (const p of parts) {
        if (p === "skip") skipped += 1;
        else if (p === "fail") failed += 1;
        else updated += 1;
      }
      if (i + CONCURRENCY < list.length) {
        await new Promise((r) => setTimeout(r, 120));
      }
    }
    return { updated, skipped, failed, total: list.length };
  }

  const stores = readStoresFile(projectRoot);
  let updated = 0;
  let skipped = 0;
  let failed = 0;
  let totalInBatch = 0;
  let changed = false;

  for (let i = 0; i < stores.length; i += 1) {
    const s = stores[i];
    if (batchKeyForStore(s) !== target) continue;
    totalInBatch += 1;
    const row = {
      address: s.address,
      city: s.city,
      state: s.state,
      zip: s.zip,
      lat: s.lat,
      lon: s.lon,
      geocoded_address: s.geocodedAddress,
    };
    if (!storeNeedsGeocodeGapFill(row)) {
      skipped += 1;
      continue;
    }
    const geo = await geocodeAddress(s.address);
    const patch = buildSupabaseAddressPatchFromGeocode(row, geo);
    if (!patch) {
      failed += 1;
      continue;
    }
    applyGeocodePatchToLocalStore(s, patch);
    changed = true;
    updated += 1;
    if (updated % 10 === 0) {
      await new Promise((r) => setTimeout(r, 80));
    }
  }

  if (totalInBatch === 0) throw new Error("Upload batch not found");
  if (changed) writeStoresFile(projectRoot, stores);
  return { updated, skipped, failed, total: totalInBatch };
}

function initializeFileData(projectRoot) {
  const { dataFile } = filePaths(projectRoot);
  fs.mkdirSync(path.dirname(dataFile), { recursive: true });
  if (!fs.existsSync(dataFile)) {
    writeStoresFile(projectRoot, []);
  }
}

function ensureUploadsDir(projectRoot) {
  const { uploadsDir } = filePaths(projectRoot);
  fs.mkdirSync(uploadsDir, { recursive: true });
}

/**
 * Look up brand rows whose name matches one of the supplied banner names. Returns a
 * map keyed by lower(banner-name) → { name, displayName, logoUrl, retailerName, retailerOffer }
 * so the ingest UI can pre-fill known banner logos and infer the retailer.
 */
async function findKnownBrandsByName(projectRoot, names) {
  const out = {};
  const list = Array.isArray(names)
    ? names.map((n) => String(n || "").trim()).filter(Boolean)
    : [];
  if (list.length === 0) return out;

  if (useSupabase()) {
    const supabase = getSupabase();
    const { data, error } = await supabase
      .from("brands")
      .select("name, display_name, logo_url, offer, retailers ( name )")
      .in("name", list);
    if (error) throw error;
    for (const r of data || []) {
      const ret = r.retailers || {};
      out[String(r.name || "").toLowerCase()] = {
        name: r.name,
        displayName: r.display_name || r.name,
        logoUrl: r.logo_url || null,
        offer: r.offer || null,
        retailerName: ret.name || null,
        // Legacy alias used by /api/ingest to seed a retailer-level offer.
        retailerOffer: r.offer || null,
      };
    }
    return out;
  }

  const all = readBrandProfilesFile(projectRoot);
  for (const k of Object.keys(all)) {
    if (list.some((n) => normalizeBrandKey(n) === k)) {
      const v = all[k] || {};
      out[k.toLowerCase()] = {
        name: v.displayName || k,
        displayName: v.displayName || k,
        logoUrl: v.logoUrl || null,
        offer: v.offer || null,
        retailerName: v.displayName || k,
        retailerOffer: v.offer || null,
      };
    }
  }
  return out;
}

/**
 * Look up which of the supplied normalized addresses already exist in the DB,
 * scoped to a retailer (so re-uploads of the same retailer flag duplicates
 * cleanly without false positives across retailers).
 */
async function findStoreDuplicates(projectRoot, retailerName, normalizedAddresses) {
  const norms = Array.isArray(normalizedAddresses)
    ? Array.from(new Set(normalizedAddresses.filter(Boolean)))
    : [];
  if (norms.length === 0 || !retailerName) return new Set();

  if (useSupabase()) {
    const supabase = getSupabase();
    const { data: ret } = await supabase
      .from("retailers")
      .select("id")
      .eq("name", retailerName)
      .maybeSingle();
    if (!ret || !ret.id) return new Set();

    const dupes = new Set();
    const PAGE = 500;
    for (let i = 0; i < norms.length; i += PAGE) {
      const slice = norms.slice(i, i + PAGE);
      const { data, error } = await supabase
        .from("stores")
        .select("address_norm, brand_id, brands!inner(retailer_id)")
        .eq("brands.retailer_id", ret.id)
        .in("address_norm", slice);
      if (error) throw error;
      for (const r of data || []) {
        if (r.address_norm) dupes.add(r.address_norm);
      }
    }
    return dupes;
  }

  // Local file mode: dedupe purely on raw addresses.
  const existing = readStoresFile(projectRoot);
  const set = new Set();
  for (const s of existing) {
    if ((s.retailer || s.brand || "").toLowerCase() !== retailerName.toLowerCase()) continue;
    const n = String(s.address || "").toLowerCase().replace(/\s+/g, " ").trim();
    if (n) set.add(n);
  }
  return set;
}

async function mergeDuplicateBanners(projectRoot, batchId) {
  const target = String(batchId || "").trim();
  if (!target) throw new Error("batchId is required");

  if (!useSupabaseWrites()) throw new Error("Only supported with Supabase backend (service_role required)");
  const supabase = getSupabase();

  // Find the retailer for this batch
  const { data: batch, error: bErr } = await supabase
    .from("batches").select("retailer_id").eq("id", target).maybeSingle();
  if (bErr) throw bErr;
  if (!batch?.retailer_id) throw new Error("Batch not found");

  // Get all brands under this retailer
  const { data: brands, error: brErr } = await supabase
    .from("brands")
    .select("id, name, display_name, logo_url")
    .eq("retailer_id", batch.retailer_id);
  if (brErr) throw brErr;

  // Group by normalized display_name
  const groups = new Map();
  for (const b of brands) {
    const key = (b.display_name || b.name || "").toLowerCase().trim();
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(b);
  }

  let merged = 0;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // Pick canonical: prefer one with logo_url, then first
    const canonical = group.find((b) => b.logo_url) || group[0];
    const duplicates = group.filter((b) => b.id !== canonical.id);
    for (const dup of duplicates) {
      // Get all stores under the duplicate brand
      const { data: dupStores, error: dsErr } = await supabase
        .from("stores").select("id, address_norm").eq("brand_id", dup.id);
      if (dsErr) throw dsErr;

      // Get address_norms already claimed by the canonical brand
      const { data: canonStores, error: csErr } = await supabase
        .from("stores").select("address_norm").eq("brand_id", canonical.id);
      if (csErr) throw csErr;
      const canonAddresses = new Set((canonStores || []).map((s) => s.address_norm));

      for (const s of dupStores || []) {
        if (canonAddresses.has(s.address_norm)) {
          // Canonical already has this address — delete the duplicate store
          await supabase.from("stores").delete().eq("id", s.id);
        } else {
          // Safe to re-point to canonical brand
          await supabase.from("stores").update({ brand_id: canonical.id }).eq("id", s.id);
          canonAddresses.add(s.address_norm);
        }
      }

      // Delete the now-empty duplicate brand
      const { error: delErr } = await supabase.from("brands").delete().eq("id", dup.id);
      if (delErr) throw delErr;
      merged++;
    }
  }
  return { ok: true, merged };
}

async function normalizeStoreNames() {
  if (!useSupabaseWrites()) throw new Error("Only supported with Supabase backend (service_role required)");
  const supabase = getSupabase();
  const { data, error } = await supabase.rpc("normalize_all_store_names");
  if (error) throw error;
  return { updated: data ?? 0 };
}

module.exports = {
  useSupabase,
  useSupabaseWrites,
  getSupabaseEnvStatus,
  normalizeBrandKey,
  createUploadBatch,
  getStoreCount,
  readStores,
  writeStores,
  clearStores,
  ingestConfirmStores,
  readBrandProfilesObject,
  getBrandProfile,
  upsertBrandProfile,
  upsertProfilesFromConfirmedStores,
  saveBrandLogo,
  saveBrandLogoFromUrl,
  getUploadHistory,
  getUploadBatchDetails,
  updateStoreForUpload,
  deleteStoreForUpload,
  updateBannerForUpload,
  updateRetailerForUpload,
  deleteUploadBatch,
  backfillGeocodeForUploadBatch,
  findKnownBrandsByName,
  findStoreDuplicates,
  mergeDuplicateBanners,
  normalizeStoreNames,
  initializeFileData,
  ensureUploadsDir,
};
