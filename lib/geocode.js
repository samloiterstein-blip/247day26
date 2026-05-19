"use strict";

const https = require("https");

/** Read at request time so Vercel/serverless always sees injected env (not a stale module load). */
function getMapboxToken() {
  return (
    process.env.MAPBOX_ACCESS_TOKEN ||
    process.env.MAPBOX_TOKEN ||
    process.env.NEXT_PUBLIC_MAPBOX_TOKEN ||
    ""
  );
}

function resolveMapboxToken() {
  return getMapboxToken();
}

// US bounding box (rough)
const US_BOUNDS = { minLat: 17, maxLat: 72, minLon: -180, maxLon: -65 };

function inUSBounds(lat, lon) {
  return lat >= US_BOUNDS.minLat && lat <= US_BOUNDS.maxLat && lon >= US_BOUNDS.minLon && lon <= US_BOUNDS.maxLon;
}

/** Mapbox Geocoding `context` entries use dot-prefixed ids (place, postcode, region, …). */
function parseMapboxPlaceContext(feature) {
  const ctx = Array.isArray(feature?.context) ? feature.context : [];
  let city = null;
  let state = null;
  let zip = null;
  for (const c of ctx) {
    const id = String(c.id || "");
    if (id.startsWith("postcode.")) {
      const raw = String(c.text || "").trim();
      zip = raw ? raw.split("-")[0] : null;
    } else if (id.startsWith("place.")) {
      city = String(c.text || "").trim() || null;
    } else if (id.startsWith("region.")) {
      const sc = String(c.short_code || "").toUpperCase();
      if (sc.startsWith("US-") && sc.length === 5) state = sc.slice(3);
      else if (/^[A-Z]{2}$/.test(sc)) state = sc;
    }
  }
  return { city, state, zip };
}

/** Default state/region hints when a retailer upload has street-only rows (no city/state). */
const RETAILER_STATE_HINTS = {
  weigels: "Tennessee",
  "on cue": "Oklahoma",
  spinx: "South Carolina",
};

const STATE_NAME_TO_ABBR = {
  alabama: "AL",
  alaska: "AK",
  arizona: "AZ",
  arkansas: "AR",
  california: "CA",
  colorado: "CO",
  connecticut: "CT",
  delaware: "DE",
  florida: "FL",
  georgia: "GA",
  hawaii: "HI",
  idaho: "ID",
  illinois: "IL",
  indiana: "IN",
  iowa: "IA",
  kansas: "KS",
  kentucky: "KY",
  louisiana: "LA",
  maine: "ME",
  maryland: "MD",
  massachusetts: "MA",
  michigan: "MI",
  minnesota: "MN",
  mississippi: "MS",
  missouri: "MO",
  montana: "MT",
  nebraska: "NE",
  nevada: "NV",
  "new hampshire": "NH",
  "new jersey": "NJ",
  "new mexico": "NM",
  "new york": "NY",
  "north carolina": "NC",
  "north dakota": "ND",
  ohio: "OH",
  oklahoma: "OK",
  oregon: "OR",
  pennsylvania: "PA",
  "rhode island": "RI",
  "south carolina": "SC",
  "south dakota": "SD",
  tennessee: "TN",
  texas: "TX",
  utah: "UT",
  vermont: "VT",
  virginia: "VA",
  washington: "WA",
  "west virginia": "WV",
  wisconsin: "WI",
  wyoming: "WY",
};

function stateHintToAbbr(hint) {
  const raw = String(hint || "").trim();
  if (!raw) return null;
  if (/^[A-Za-z]{2}$/.test(raw)) return raw.toUpperCase();
  return STATE_NAME_TO_ABBR[normalizeRetailerKey(raw)] || null;
}

function normalizeRetailerKey(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

function retailerStateHint(retailerLabel) {
  const key = normalizeRetailerKey(retailerLabel);
  return RETAILER_STATE_HINTS[key] || null;
}

function addressHasLocality(address) {
  const a = String(address || "").trim();
  if (!a) return false;
  if (/,\s*[^,]+,\s*[A-Z]{2}\s+\d{5}/.test(a)) return true;
  if (/,\s*[A-Z]{2}\s+\d{5}/.test(a)) return true;
  if (/,\s*(Alabama|Alaska|Arizona|Arkansas|California|Colorado|Connecticut|Delaware|Florida|Georgia|Hawaii|Idaho|Illinois|Indiana|Iowa|Kansas|Kentucky|Louisiana|Maine|Maryland|Massachusetts|Michigan|Minnesota|Mississippi|Missouri|Montana|Nebraska|Nevada|New Hampshire|New Jersey|New Mexico|New York|North Carolina|North Dakota|Ohio|Oklahoma|Oregon|Pennsylvania|Rhode Island|South Carolina|South Dakota|Tennessee|Texas|Utah|Vermont|Virginia|Washington|West Virginia|Wisconsin|Wyoming)\b/i.test(a)) {
    return true;
  }
  return false;
}

function expandAddressShorthands(address) {
  let s = String(address || "").trim();
  s = s.replace(/\bOKC\b/gi, "Oklahoma City");
  s = s.replace(/\bPenn\b\.?(?=\s|,|$)/gi, "Pennsylvania Avenue");
  return s;
}

/** Build the Mapbox query; append a state hint when the source row lacks city/state/ZIP. */
function buildGeocodeQuery(address, opts = {}) {
  let base = expandAddressShorthands(address);
  if (!base) return "";
  const stateHint = opts.stateHint || retailerStateHint(opts.retailerLabel);
  if (stateHint && !addressHasLocality(base)) {
    return `${base}, ${stateHint}`;
  }
  return base;
}

function geocodeAddress(address, opts = {}) {
  return new Promise((resolve) => {
    const token = resolveMapboxToken();
    if (!token) {
      resolve(null);
      return;
    }
    const query = buildGeocodeQuery(address, opts);
    if (!query) {
      resolve(null);
      return;
    }
    const encoded = encodeURIComponent(query);
    const url = `https://api.mapbox.com/geocoding/v5/mapbox.places/${encoded}.json?access_token=${token}&limit=1&country=us`;

    const req = https.get(url, (res) => {
      let data = "";
      res.on("data", (chunk) => (data += chunk));
      res.on("end", () => {
        try {
          const json = JSON.parse(data);
          if (res.statusCode !== 200) {
            const msg = json.message || json.error || data.slice(0, 200);
            console.error("[geocode] Mapbox HTTP", res.statusCode, msg);
            resolve(null);
            return;
          }
          const feature = json.features?.[0];
          if (feature) {
            const [lon, lat] = feature.geometry.coordinates;
            const place = parseMapboxPlaceContext(feature);
            resolve({
              lat,
              lon,
              confidence: feature.relevance || 0,
              geocodedAddress: feature.place_name || address,
              city: place.city,
              state: place.state,
              zip: place.zip,
            });
          } else {
            resolve(null);
          }
        } catch {
          resolve(null);
        }
      });
    });

    req.on("error", (e) => {
      console.error("[geocode] Mapbox request error", e.message);
      resolve(null);
    });
    req.setTimeout(10000, () => {
      req.destroy();
      resolve(null);
    });
  });
}

// ─────────────────────────────────────────────────────
// Flag reasons
// ─────────────────────────────────────────────────────

function buildFlags(store, geoResult, opts = {}) {
  const flags = [];

  if (!store.address || store.address.trim().length < 5) {
    flags.push({ code: "missing_address", message: "No address found" });
    return flags;
  }

  if (!geoResult) {
    flags.push({ code: "geocode_failed", message: "Mapbox could not geocode this address" });
    return flags;
  }

  if (!addressHasLocality(store.address)) {
    flags.push({
      code: "street_only_address",
      message: "Address has no city/state — geocoding used a regional hint; verify the pin",
    });
  }

  if (geoResult.confidence < 0.5) {
    flags.push({ code: "low_confidence", message: `Low geocoding confidence (${(geoResult.confidence * 100).toFixed(0)}%)` });
  }

  const expectedState = opts.expectedState || null;
  const geocodedState = geoResult.state
    ? String(geoResult.state).toUpperCase()
    : (String(geoResult.geocodedAddress || "").match(/,\s*([A-Z]{2})\s+\d{5}/) || [])[1] || null;
  if (expectedState && geocodedState && geocodedState !== expectedState.toUpperCase()) {
    flags.push({
      code: "region_mismatch",
      message: `Expected ${expectedState.toUpperCase()} region but geocoded to ${geocodedState}`,
    });
  }

  if (!inUSBounds(geoResult.lat, geoResult.lon)) {
    flags.push({ code: "out_of_bounds", message: "Geocoded location is outside the US" });
  }

  // State mismatch check
  if (store.state) {
    const fromCtx = geoResult.state ? String(geoResult.state).toUpperCase() : null;
    const placeLine = String(geoResult.geocodedAddress || "");
    const geocodedStateMatch = placeLine.match(/,\s*([A-Z]{2})\s+\d{5}/);
    const geocodedState = fromCtx || (geocodedStateMatch ? geocodedStateMatch[1] : null);
    if (geocodedState && geocodedState !== store.state.toUpperCase()) {
      flags.push({
        code: "state_mismatch",
        message: `Expected state ${store.state.toUpperCase()} but geocoded to ${geocodedState}`,
      });
    }
  }

  return flags;
}

function mergeGeocodedAddressFields(store, geoResult) {
  if (!geoResult) return {};
  const out = {};
  const empty = (v) => !v || !String(v).trim();
  if (empty(store.state) && geoResult.state) out.state = String(geoResult.state).trim().toUpperCase().slice(0, 2);
  if (empty(store.city) && geoResult.city) out.city = String(geoResult.city).trim();
  if (empty(store.zip) && geoResult.zip) out.zip = String(geoResult.zip).trim().split("-")[0];
  return out;
}

function hasValidCoordsRow(row) {
  const lat = Number(row.lat);
  const lon = Number(row.lon);
  return Number.isFinite(lat) && Number.isFinite(lon);
}

/** True when a row has a usable street address but missing map coords or city/state/ZIP. */
function storeNeedsGeocodeGapFill(row) {
  const addr = String(row.address || "").trim();
  if (addr.length < 8) return false;
  if (!hasValidCoordsRow(row)) return true;
  if (!String(row.state || "").trim()) return true;
  if (!String(row.zip || "").trim()) return true;
  if (!String(row.city || "").trim()) return true;
  return false;
}

/**
 * Supabase-shaped patch (snake_case) for fields still missing on `storeRow`.
 * `storeRow` uses DB keys: geocoded_address, lat, lon, city, state, zip.
 */
function buildSupabaseAddressPatchFromGeocode(storeRow, geoResult) {
  if (!geoResult || !Number.isFinite(Number(geoResult.lat)) || !Number.isFinite(Number(geoResult.lon))) {
    return null;
  }
  const patch = {};
  if (!hasValidCoordsRow(storeRow)) {
    patch.lat = geoResult.lat;
    patch.lon = geoResult.lon;
  }
  if (!String(storeRow.geocoded_address || "").trim() && geoResult.geocodedAddress) {
    patch.geocoded_address = geoResult.geocodedAddress;
  }
  const fromGeo = mergeGeocodedAddressFields(
    {
      state: storeRow.state,
      city: storeRow.city,
      zip: storeRow.zip,
    },
    geoResult
  );
  if (fromGeo.state) patch.state = fromGeo.state;
  if (fromGeo.city) patch.city = fromGeo.city;
  if (fromGeo.zip) patch.zip = fromGeo.zip;
  if (Object.keys(patch).length === 0) return null;
  return patch;
}

// ─────────────────────────────────────────────────────
// Geocode a batch with concurrency control + SSE streaming
// ─────────────────────────────────────────────────────

async function geocodeBatchSSE(stores, res, opts = {}) {
  const CONCURRENCY = Math.min(24, Math.max(4, Number(process.env.GEOCODE_CONCURRENCY) || 12));
  const results = [];
  const total = stores.length;
  const stateHint = opts.stateHint || retailerStateHint(opts.retailerLabel);
  const expectedState = stateHintToAbbr(stateHint);
  const geocodeOpts = { retailerLabel: opts.retailerLabel, stateHint };

  // Write SSE headers
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });

  function send(data) {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  }

  if (!resolveMapboxToken()) {
    send({
      type: "error",
      code: "mapbox_token_missing",
      message:
        "MAPBOX_ACCESS_TOKEN is not set. Add it in Vercel → Project → Settings → Environment Variables (Production), then redeploy.",
    });
    res.end();
    return;
  }

  send({ type: "start", total });

  let done = 0;
  let geocodedCount = 0;

  for (let i = 0; i < stores.length; i += CONCURRENCY) {
    const batch = stores.slice(i, i + CONCURRENCY);

    await Promise.all(
      batch.map(async (store, batchIdx) => {
        const idx = i + batchIdx;
        let geoResult = null;

        // Skip geocoding if already has lat/lon
        if (store.lat && store.lon) {
          geoResult = {
            lat: store.lat,
            lon: store.lon,
            confidence: store.geocodeConfidence || 1.0,
            geocodedAddress: store.geocodedAddress || store.address,
          };
        } else {
          geoResult = await geocodeAddress(store.address, geocodeOpts);
        }

        const flags = buildFlags(store, geoResult, { expectedState });
        const fromGeo = mergeGeocodedAddressFields(store, geoResult);
        const enriched = {
          ...store,
          lat: geoResult?.lat ?? null,
          lon: geoResult?.lon ?? null,
          geocodeConfidence: geoResult?.confidence ?? 0,
          geocodedAddress: geoResult?.geocodedAddress ?? null,
          ...fromGeo,
          flags,
        };

        results[idx] = enriched;
        done++;
        if (enriched.lat) geocodedCount++;

        send({ type: "progress", done, geocoded: geocodedCount, total, store: enriched });
      })
    );

    // Small pause between batches to respect rate limits
    if (i + CONCURRENCY < stores.length) {
      await new Promise((r) => setTimeout(r, 80));
    }
  }

  // Build QA artifacts
  const flagged = results.filter((s) => s.flags && s.flags.length > 0);
  const clean = results.filter((s) => !s.flags || s.flags.length === 0);

  // 5% sample (at least 3, at most 50)
  const sampleCount = Math.min(50, Math.max(3, Math.ceil(clean.length * 0.05)));
  const shuffled = [...clean].sort(() => Math.random() - 0.5);
  const sample = shuffled.slice(0, sampleCount);

  send({
    type: "complete",
    stores: results,
    flagged,
    sample,
    summary: {
      total: results.length,
      geocoded: results.filter((s) => s.lat).length,
      flagged: flagged.length,
      sampleSize: sample.length,
    },
  });

  res.end();
}

module.exports = {
  geocodeBatchSSE,
  geocodeAddress,
  buildGeocodeQuery,
  retailerStateHint,
  stateHintToAbbr,
  addressHasLocality,
  getMapboxToken,
  resolveMapboxToken,
  mergeGeocodedAddressFields,
  parseMapboxPlaceContext,
  storeNeedsGeocodeGapFill,
  buildSupabaseAddressPatchFromGeocode,
};
