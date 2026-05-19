"use strict";

const XLSX = require("xlsx");
const pdfParse = require("pdf-parse");
const mammoth = require("mammoth");
const fs = require("fs");
const path = require("path");
const { Readable } = require("stream");
const csvParser = require("csv-parser");
const { parseUsAddressParts, normalizeAddressFields } = require("./addressParts");

/** "KWIK STAR #103 #103" / "Brand #12" → umbrella text before first # */
function stripStoreNameSuffix(str) {
  let s = String(str || "").trim();
  if (!s) return "";
  const i = s.indexOf("#");
  if (i >= 0) s = s.slice(0, i);
  return s.replace(/\s+/g, " ").trim();
}

// ─────────────────────────────────────────────────────
// Column type detection
// ─────────────────────────────────────────────────────

const COL_RULES = [
  // Per-row banner / sub-brand (Hele, 76, nomnom under Par Pacific).
  // Matched BEFORE generic name/brand columns so multi-banner files split correctly.
  { type: "subBrand",  rx: /^(store\s*brand(\s*name)?|sub[\s-]?brand|banner(\s+name)?|chain|fuel\s*brand|c[\s-]?store\s*brand|location\s*brand)$/ },
  // Per-row site / location label (e.g. "Kapahulu", "Hilo"). Distinct from the banner.
  { type: "siteLabel", rx: /^(site\s+name|location\s+name|store\s+location|site\s+label)$/ },
  // Site number / store number (e.g. "61081"). Used to build a display name when no site label.
  { type: "siteNumber", rx: /^(site\s*#?|store\s*#?|no\.?|number\s+label|location\s*(#|number)?|store\s+number(\s+label)?)$/ },
  // Generic per-row brand-or-name column (Casey's-style single-banner files where every row carries
  // the umbrella label). Falls through to subBrand when no dedicated banner column exists.
  { type: "subBrand",  rx: /^(brand|customer\s+name|name|store\s+name)$/ },
  { type: "street",    rx: /^(street(\s+address|\s*\()?|store\s+address|physical\s+address|addr(ess(\s*1)?)?|street\s+\(|location$)/ },
  { type: "city",      rx: /^(city(\s+\(|$)|town$|municipality$)/ },
  { type: "state",     rx: /^(state(\s+\(|$)|^st$)/ },
  { type: "zip",       rx: /^(zip(\s*(code)?)?$|zipcode$|postal(\s+code)?$|zip\s+code$)/ },
];

const US_STATE_NAMES = new Set([
  "alabama", "alaska", "arizona", "arkansas", "california", "colorado", "connecticut",
  "delaware", "florida", "georgia", "hawaii", "idaho", "illinois", "indiana", "iowa",
  "kansas", "kentucky", "louisiana", "maine", "maryland", "massachusetts", "michigan",
  "minnesota", "mississippi", "missouri", "montana", "nebraska", "nevada", "new hampshire",
  "new jersey", "new mexico", "new york", "north carolina", "north dakota", "ohio",
  "oklahoma", "oregon", "pennsylvania", "rhode island", "south carolina", "south dakota",
  "tennessee", "texas", "utah", "vermont", "virginia", "washington", "west virginia",
  "wisconsin", "wyoming", "district of columbia",
]);

function normalizeHeader(h) {
  return String(h || "")
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9\s()#.]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenizeHeader(h) {
  return normalizeHeader(h).split(" ").filter(Boolean);
}

function compactHeader(h) {
  return normalizeHeader(h).replace(/\s+/g, "");
}

function nonEmptyValues(sampleValues = []) {
  return sampleValues
    .map((v) => String(v || "").trim())
    .filter(Boolean);
}

function ratioMatching(values, predicate) {
  if (!values.length) return 0;
  let n = 0;
  for (const v of values) if (predicate(v)) n += 1;
  return n / values.length;
}

function looksLikeZip(v) {
  return /^\d{5}(-\d{4})?$/.test(String(v || "").trim());
}

function looksLikeState(v) {
  const s = String(v || "").trim().toLowerCase();
  if (!s) return false;
  return /^[a-z]{2}$/.test(s) || US_STATE_NAMES.has(s);
}

function looksLikeStreet(v) {
  const s = String(v || "").trim();
  if (!s) return false;
  return /\d{1,6}\s+.+/.test(s);
}

function looksLikeFullAddress(v) {
  const s = String(v || "").trim();
  if (!s) return false;
  return /,\s*[^,]+,\s*([A-Z]{2}|[A-Za-z ]+)\s+\d{5}(-\d{4})?/.test(s);
}

function classifyNameLikeHeader(tokens, sampleValues) {
  const values = nonEmptyValues(sampleValues);
  if (!values.length) return "subBrand";

  // If there are few repeated values, this is usually a banner/brand column.
  const unique = new Set(values.map((v) => v.toLowerCase())).size;
  const repeatRatio = 1 - unique / values.length;
  if (repeatRatio >= 0.35 || unique <= 4) return "subBrand";

  // Highly unique values are usually site/location names.
  return "siteLabel";
}

function classifyHeader(header, sampleValues = []) {
  const h = normalizeHeader(header);
  if (!h) return null;
  const compact = compactHeader(header);
  const tokens = tokenizeHeader(header);
  const values = nonEmptyValues(sampleValues);

  for (const { type, rx } of COL_RULES) {
    if (rx.test(h)) return type;
  }

  // Common variant aliases that are hard to capture with strict regexes.
  const has = (t) => tokens.includes(t);
  const hasAny = (...arr) => arr.some((t) => has(t));
  const hasPair = (a, b) => has(a) && has(b);

  if (
    /^((address|addr)(line)?1|streetaddress1|address1|addr1)$/.test(compact) ||
    hasPair("address", "line") ||
    hasPair("street", "address")
  ) {
    return "street";
  }
  if (/^(fulladdress|completeaddress|formattedaddress)$/.test(compact)) {
    return "fullAddress";
  }
  if (
    /^(zipcode|postalcode|postcode|postcodezip)$/.test(compact) ||
    hasAny("zip", "zipcode", "postal", "postcode")
  ) {
    return "zip";
  }
  if (hasAny("state", "province", "region") || compact === "st") {
    return "state";
  }
  if (hasAny("city", "town", "municipality")) {
    return "city";
  }
  if (
    hasAny("brand", "banner", "chain") ||
    (has("store") && has("brand")) ||
    (has("c") && has("store") && has("brand"))
  ) {
    return "subBrand";
  }
  if (
    hasAny("siteid", "storeid", "locationid") ||
    (hasAny("site", "store", "location", "unit", "branch") && hasAny("id", "number", "no", "#"))
  ) {
    return "siteNumber";
  }
  if (hasPair("location", "name") || hasPair("site", "name")) {
    return "siteLabel";
  }
  if (has("name")) {
    return classifyNameLikeHeader(tokens, values);
  }

  // "address" alone — check if values look like full addresses or just streets
  if (h === "address") {
    const fullAddrRx = /,\s*[A-Z]{2}\s+\d{5}/;
    if (sampleValues.some((v) => fullAddrRx.test(String(v || "")))) {
      return "fullAddress";
    }
    return "street";
  }

  // Value-shape fallback for badly labeled/blank-ish headers.
  if (values.length > 0) {
    const zipRatio = ratioMatching(values, looksLikeZip);
    const stateRatio = ratioMatching(values, looksLikeState);
    const fullAddrRatio = ratioMatching(values, looksLikeFullAddress);
    const streetRatio = ratioMatching(values, looksLikeStreet);

    if (zipRatio >= 0.75) return "zip";
    if (stateRatio >= 0.75) return "state";
    if (fullAddrRatio >= 0.55) return "fullAddress";
    if (streetRatio >= 0.7) return "street";
  }

  return null;
}

// ─────────────────────────────────────────────────────
// Header row detection
// ─────────────────────────────────────────────────────

const HEADER_KEYWORDS = ["address", "street", "city", "state", "zip", "store", "location", "brand", "name", "postal"];

function scoreHeaderRow(row) {
  let score = 0;
  const seen = new Set();
  for (const cell of row) {
    const v = String(cell || "").toLowerCase().trim();
    // Skip empty or very long cells (offer text, not column headers)
    if (!v || v.length > 60) continue;
    for (const kw of HEADER_KEYWORDS) {
      if (!seen.has(kw) && (v === kw || v.startsWith(kw + " ") || v.endsWith(" " + kw) || v.includes(kw))) {
        score++;
        seen.add(kw);
        break;
      }
    }
  }
  return score;
}

function findHeaderRow(rows, maxScan = 20) {
  let bestRow = -1;
  let bestScore = 0;
  for (let i = 0; i < Math.min(rows.length, maxScan); i++) {
    const score = scoreHeaderRow(rows[i]);
    if (score > bestScore) {
      bestScore = score;
      bestRow = i;
    }
  }
  return bestScore >= 2 ? bestRow : -1;
}

// ─────────────────────────────────────────────────────
// Extract offer text from metadata rows
// ─────────────────────────────────────────────────────

function extractOffer(rows) {
  let fullOffer = null;
  let webText = null;

  for (let i = 0; i < Math.min(rows.length, 10); i++) {
    const row = rows[i];
    if (!row || row.length === 0) continue;
    const label = String(row[0] || "").trim().toLowerCase().replace(/[^a-z\s]/g, "").trim();
    const value = String(row[1] || row[0] || "").trim();

    if (!fullOffer && (label.includes("full offer") || label.includes("full text") || label === "fulloffer" || label.startsWith("offer"))) {
      // Value might be in col 1 or col 0 itself
      fullOffer = row[1] ? String(row[1]).trim() : null;
    }
    if (!webText && (label.includes("web text") || label === "webtext")) {
      webText = row[1] ? String(row[1]).trim() : null;
    }
  }
  return webText || fullOffer || null;
}

// ─────────────────────────────────────────────────────
// Build column map from header row
// ─────────────────────────────────────────────────────

function buildColumnMap(headerRow, dataRows) {
  const map = {};
  const sample = dataRows.slice(0, 5);

  headerRow.forEach((h, i) => {
    if (h == null) return;
    const sampleVals = sample.map((r) => r[i]);
    const type = classifyHeader(h, sampleVals);
    if (type && !map[type]) {
      map[type] = i;
    }
  });

  return map;
}

// ─────────────────────────────────────────────────────
// Positional fallback when no header found
// ─────────────────────────────────────────────────────

// Detect: brand | street | city | state | zip  (5-col)
// Detect: brand | street | blank | city | state | zip  (6-col, EG America)
// Detect: brand | full_address  (2-col, Rutters-style)
function inferColumnMapFromData(row) {
  const stateRx = /^[A-Z]{2}$/;
  const zipRx = /^\d{5}(-\d{4})?$/;

  // Find state column
  let stateIdx = -1;
  for (let i = row.length - 1; i >= 0; i--) {
    const v = String(row[i] || "").trim();
    if (stateRx.test(v)) {
      stateIdx = i;
      break;
    }
  }

  if (stateIdx < 0) return null;

  // zip is right after state (or could be before if layout differs)
  let zipIdx = -1;
  for (let i = stateIdx + 1; i < row.length; i++) {
    const v = String(row[i] || "").trim().replace(/\.0$/, "");
    if (zipRx.test(v) || /^\d{5}$/.test(v)) {
      zipIdx = i;
      break;
    }
  }

  // city is left of state
  const cityIdx = stateIdx - 1 >= 0 ? stateIdx - 1 : -1;

  // street is left of city, skipping blanks
  let streetIdx = -1;
  for (let i = cityIdx - 1; i >= 0; i--) {
    const v = String(row[i] || "").trim();
    if (v) {
      streetIdx = i;
      break;
    }
  }

  // brand is left of street
  const brandIdx = streetIdx > 0 ? streetIdx - 1 : -1;

  if (stateIdx >= 0 && cityIdx >= 0 && streetIdx >= 0) {
    const map = { city: cityIdx, state: stateIdx };
    if (zipIdx >= 0) map.zip = zipIdx;
    if (streetIdx >= 0) map.street = streetIdx;
    if (brandIdx >= 0) map.subBrand = brandIdx;
    return map;
  }

  return null;
}

// ─────────────────────────────────────────────────────
// Extract a single store record from a row
// ─────────────────────────────────────────────────────

function extractStoreFromRow(row, colMap, defaultBrand, offer) {
  const get = (key) => {
    const idx = colMap[key];
    if (idx == null) return null;
    const v = row[idx];
    if (v == null || v === "") return null;
    return String(v).trim().replace(/\.0$/, "");
  };

  let address = null;

  if (colMap.fullAddress != null) {
    address = get("fullAddress");
  } else {
    const street = get("street");
    const city = get("city");
    const state = get("state");
    const zip = get("zip");

    if (street || city) {
      const parts = [street, city, state ? `${state} ${zip || ""}`.trim() : zip].filter(Boolean);
      address = parts.join(", ").replace(/\s+/g, " ").trim();
    }
  }

  if (!address) return null;

  // Per-row banner (Hele, 76, nomnom under Par Pacific). Falls back to umbrella retailer.
  const subBrand = get("subBrand") || null;
  // Per-row location label (e.g. "Kapahulu", "Hilo"). Display this on the marker popup.
  const siteLabel = get("siteLabel") || null;
  const siteNumber = get("siteNumber") || null;

  // Display name for the popup: prefer the explicit site label, then "Banner #site_number",
  // then plain banner, then umbrella, then "Unknown".
  let name = siteLabel || null;
  if (!name) {
    if (subBrand && siteNumber && !/^(store|site|no\.?|location)$/i.test(subBrand)) {
      name = `${subBrand} #${siteNumber}`;
    } else if (!subBrand && siteNumber && defaultBrand) {
      name = isNaN(siteNumber) ? siteNumber : `${defaultBrand} #${siteNumber}`;
    } else {
      name = subBrand || defaultBrand || "Unknown";
    }
  }
  name = stripStoreNameSuffix(String(name).trim());

  const state = get("state") || (address.match(/,\s*([A-Z]{2})\s+\d{5}/) || [])[1] || null;
  const city = get("city");
  const zip = get("zip");

  // Treat a per-row "umbrella" string the same as the banner if no dedicated banner column existed.
  const banner = subBrand || defaultBrand || null;

  let out = {
    name,
    address,
    state,
    city: city || null,
    zip: zip || null,
    // `brand` carries the umbrella retailer (from the form). Server-side it is overridden anyway.
    brand: defaultBrand || subBrand || null,
    // New per-row fields used by the multi-banner ingest flow.
    subBrand: banner,
    siteLabel: siteLabel || null,
    siteNumber: siteNumber || null,
    offer,
    lat: null,
    lon: null,
  };
  if ((!out.city || !out.zip) && address) {
    const p = parseUsAddressParts(address);
    if (!out.city) out.city = p.city;
    if (!out.state && p.state) out.state = p.state;
    if (!out.zip) out.zip = p.zip;
  }
  const norm = normalizeAddressFields({
    city: out.city,
    state: out.state,
    zip: out.zip,
    address: out.address,
  });
  out.city = norm.city;
  out.state = norm.state;
  out.zip = norm.zip;
  return out;
}

// ─────────────────────────────────────────────────────
// Parse XLSX / XLS buffer
// ─────────────────────────────────────────────────────

function parseXlsx(buffer, opts = {}) {
  let wb;
  try {
    wb = XLSX.read(buffer, { type: "buffer" });
  } catch (err) {
    const msg = String(err.message || "");
    if (msg.includes("Encrypted") || msg.includes("EncryptionInfo") || msg.includes("password")) {
      throw new Error("This Excel file is password-protected. Open it in Excel, go to File → Info → Protect Workbook → Encrypt with Password, remove the password, save, then re-upload.");
    }
    throw err;
  }
  let offer = opts.offer || null;
  const defaultBrand = opts.brand || null;
  const stores = [];
  for (const sheetName of wb.SheetNames) {
    const ws = wb.Sheets[sheetName];
    if (!ws) continue;
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1, defval: null, raw: false });
    if (!rows || rows.length === 0) continue;

    if (!offer) offer = extractOffer(rows) || null;

    const headerIdx = findHeaderRow(rows);
    let colMap;
    let dataStart;

    if (headerIdx >= 0) {
      const headerRow = rows[headerIdx];
      const dataRows = rows.slice(headerIdx + 1).filter((r) => r.some(Boolean));
      colMap = buildColumnMap(headerRow, dataRows);
      dataStart = headerIdx + 1;
    } else {
      // No header — try to infer from first plausible data row.
      let inferIdx = 3; // skip metadata rows
      for (let i = 3; i < Math.min(rows.length, 10); i++) {
        const row = rows[i];
        if (!row || !row.some(Boolean)) continue;
        const attempt = inferColumnMapFromData(row);
        if (attempt) {
          colMap = attempt;
          inferIdx = i;
          break;
        }
      }
      dataStart = inferIdx;
    }

    if (!colMap || Object.keys(colMap).length === 0) continue;

    for (let i = dataStart; i < rows.length; i++) {
      const row = rows[i];
      if (!row || !row.some(Boolean)) continue;
      const store = extractStoreFromRow(row, colMap, defaultBrand, offer);
      if (store) stores.push(store);
    }
  }

  return { stores, offer };
}

// ─────────────────────────────────────────────────────
// Parse CSV buffer
// ─────────────────────────────────────────────────────

function parseCsv(buffer, opts = {}) {
  return new Promise((resolve) => {
    const offer = opts.offer || null;
    const defaultBrand = opts.brand || null;
    const stores = [];

    // All column detection happens once on the first data row.
    let colMap = null;          // raw-address column map (built once); also acts as "setup done" flag
    let hasLatLon = false;
    let combinedLatLonKey = null; // header like "Latitude, Longitude" whose value is "lat,lon"
    let latKey = null;
    let lonKey = null;
    // Ancillary keys for the geocoded path (detected once):
    let addressKey = null;
    let brandKey = null;
    let storeNameKey = null;
    let offerKey = null;
    let siteNumberKey = null;

    const readable = Readable.from(buffer.toString("utf8"));

    readable
      .pipe(csvParser())
      .on("data", (row) => {
        const rawKeys = Object.keys(row);

        // ── One-time column setup on the first data row ──
        if (colMap === null) {
          const lowerKeys = rawKeys.map((k) => k.toLowerCase().trim());

          // Separate Latitude + Longitude columns?
          const latIdx = lowerKeys.findIndex((k) => k === "latitude" || k === "lat");
          const lonIdx = lowerKeys.findIndex((k) => k === "longitude" || k === "lon" || k === "lng");
          if (latIdx >= 0 && lonIdx >= 0) {
            hasLatLon = true;
            latKey = rawKeys[latIdx];
            lonKey = rawKeys[lonIdx];
          } else {
            // Combined "Latitude, Longitude" column (value = "39.95,-76.68")?
            const combined = rawKeys.find((k) => {
              const norm = k.toLowerCase().replace(/\s+/g, "").replace(/[^a-z,]/g, "");
              return norm === "latitude,longitude" || norm === "lat,lon" || norm === "lat,lng";
            });
            if (combined) {
              hasLatLon = true;
              combinedLatLonKey = combined;
            }
          }

          if (hasLatLon) {
            // Detect ancillary column keys once for the geocoded path.
            addressKey    = rawKeys.find((k) => /^(formatted\s+address|address)$/i.test(k.trim())) || null;
            brandKey      = rawKeys.find((k) => /^(brand|chain|banner)$/i.test(k.trim())) || null;
            storeNameKey  = rawKeys.find((k) => /^(store(\s+name)?|name)$/i.test(k.trim())) || null;
            offerKey      = rawKeys.find((k) => /^(offer(\s+text)?|promo)$/i.test(k.trim())) || null;
            siteNumberKey = rawKeys.find((k) => /^(store\s*#?|site\s*#?|no\.?|store number|site number)$/i.test(k.trim())) || null;
            colMap = {}; // sentinel: marks setup done; geocoded path doesn't use colMap
          } else {
            // Build raw-address column map once from the first row's values as samples.
            colMap = {};
            rawKeys.forEach((h) => {
              const type = classifyHeader(h, [row[h]]);
              if (type && !colMap[type]) colMap[type] = h;
            });
          }
        }

        // ── Process row ──
        if (hasLatLon) {
          let lat, lon;
          if (combinedLatLonKey) {
            const parts = String(row[combinedLatLonKey] || "").split(",");
            lat = parseFloat((parts[0] || "").trim());
            lon = parseFloat((parts[1] || "").trim());
          } else {
            lat = parseFloat(row[latKey] || "");
            lon = parseFloat(row[lonKey] || "");
          }

          const address = (addressKey && row[addressKey]) || row["Formatted Address"] || row["Address"] || row["address"] || "";
          const nameRaw = (storeNameKey && row[storeNameKey]) || (brandKey && row[brandKey]) || defaultBrand || "";
          const offerText = opts.offer || (offerKey && row[offerKey]) || offer || null;
          const stateMatch = address.match(/,\s*([A-Z]{2})\s+\d{5}/);
          const siteNumber = siteNumberKey ? String(row[siteNumberKey] || "").trim().replace(/\.0$/, "") || null : null;

          if (address && !isNaN(lat) && !isNaN(lon)) {
            const addrTrim = address.trim();
            const addrParts = parseUsAddressParts(addrTrim);
            const banner = ((brandKey && row[brandKey]) || defaultBrand || "").trim() || null;
            stores.push({
              name: stripStoreNameSuffix(nameRaw.trim()),
              address: addrTrim,
              city: addrParts.city,
              zip: addrParts.zip,
              brand: defaultBrand || banner,
              subBrand: banner,
              siteLabel: null,
              siteNumber,
              state: stateMatch ? stateMatch[1] : null,
              offer: offerText,
              lat,
              lon,
              geocodeConfidence: 1.0,
              geocodedAddress: address,
            });
          }
        } else {
          // Raw address format — use the pre-built column map.
          const get = (key) => {
            const k = colMap[key];
            return k ? String(row[k] || "").trim() : null;
          };

          let address = null;
          if (colMap.fullAddress) {
            address = get("fullAddress");
          } else {
            const addrParts = [get("street"), get("city"), [get("state"), get("zip")].filter(Boolean).join(" ")].filter(Boolean);
            if (addrParts.length > 0) address = addrParts.join(", ");
          }

          if (!address) return;

          const subBrand = get("subBrand");
          const siteLabel = get("siteLabel");
          const siteNumber = get("siteNumber");

          let nm = siteLabel || subBrand || defaultBrand || "Unknown";
          if (!siteLabel && subBrand && siteNumber) nm = `${subBrand} #${siteNumber}`;

          const state = get("state") || (address.match(/,\s*([A-Z]{2})\s+\d{5}/) || [])[1] || null;
          const city = get("city");
          const zip = get("zip");
          const banner = subBrand || defaultBrand || null;
          let rowOut = {
            name: stripStoreNameSuffix(String(nm).trim()),
            address,
            city: city || null,
            zip: zip || null,
            brand: defaultBrand || subBrand || null,
            subBrand: banner,
            siteLabel: siteLabel || null,
            siteNumber: siteNumber || null,
            state,
            offer: opts.offer || offer,
            lat: null,
            lon: null,
          };
          if ((!rowOut.city || !rowOut.zip) && address) {
            const p = parseUsAddressParts(address);
            if (!rowOut.city) rowOut.city = p.city;
            if (!rowOut.zip) rowOut.zip = p.zip;
          }
          stores.push(rowOut);
        }
      })
      .on("end", () => resolve({ stores, offer }))
      .on("error", (err) => {
        console.error("[parseCsv] parse error:", err.message);
        resolve({ stores, offer, error: err.message });
      });
  });
}

// ─────────────────────────────────────────────────────
// PDF helpers: spatial item extraction + table reconstruction
// ─────────────────────────────────────────────────────

/** Group positioned text items into visual rows (same Y within tolerance). */
function groupPdfItemsIntoRows(items, yTolerance = 4) {
  // Sort descending by Y (PDF origin is bottom-left, so high Y = top of page)
  const sorted = [...items].sort((a, b) => b.y - a.y || a.x - b.x);
  const rows = [];
  const used = new Array(sorted.length).fill(false);

  for (let i = 0; i < sorted.length; i++) {
    if (used[i]) continue;
    const row = [sorted[i]];
    used[i] = true;
    for (let j = i + 1; j < sorted.length; j++) {
      if (used[j]) continue;
      if (Math.abs(sorted[j].y - sorted[i].y) <= yTolerance) {
        row.push(sorted[j]);
        used[j] = true;
      }
    }
    rows.push(row.sort((a, b) => a.x - b.x));
  }
  return rows;
}

/** Detect column X boundaries from row items (gaps > minGap points = new column). */
function detectPdfColumnBoundaries(rows, minGap = 28) {
  const allX = rows.flatMap((row) => row.map((item) => item.x));
  const sorted = [...new Set(allX.map((x) => Math.round(x / 4) * 4))].sort((a, b) => a - b);
  if (!sorted.length) return [0, Infinity];

  const boundaries = [sorted[0] - 1];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] - sorted[i - 1] > minGap) {
      boundaries.push((sorted[i] + sorted[i - 1]) / 2);
    }
  }
  boundaries.push(Infinity);
  return boundaries;
}

/** Build a 2-D string grid from positioned items + column boundaries. */
function buildPdfGrid(rows, colBoundaries) {
  const numCols = colBoundaries.length - 1;
  return rows.map((rowItems) => {
    const cells = new Array(numCols).fill("");
    for (const item of rowItems) {
      let col = numCols - 1;
      for (let c = 0; c < numCols; c++) {
        if (item.x >= colBoundaries[c] && item.x < colBoundaries[c + 1]) {
          col = c;
          break;
        }
      }
      cells[col] = cells[col] ? cells[col] + " " + item.text : item.text;
    }
    return cells;
  });
}

/** Try to parse a positioned-item list as a tabular PDF (printed spreadsheet). */
function tryPdfTable(items, defaultBrand, offer) {
  const rows = groupPdfItemsIntoRows(items);
  if (rows.length < 3) return { stores: [] };

  const colBoundaries = detectPdfColumnBoundaries(rows);
  const numCols = colBoundaries.length - 1;
  if (numCols < 2) return { stores: [] };

  const grid = buildPdfGrid(rows, colBoundaries);

  const headerIdx = findHeaderRow(grid);
  if (headerIdx < 0) return { stores: [] };

  const headerRow = grid[headerIdx];
  const dataRows = grid.slice(headerIdx + 1).filter((r) => r.some((v) => v.trim()));
  const colMap = buildColumnMap(headerRow, dataRows);
  if (!colMap || Object.keys(colMap).length < 2) return { stores: [] };

  const stores = [];
  for (const row of dataRows) {
    const store = extractStoreFromRow(row, colMap, defaultBrand, offer);
    if (store) stores.push(store);
  }
  return { stores };
}

/** Fallback: parse positioned items as sequential line blocks (e.g. Thorntons). */
function parsePdfLineBlocks(items, defaultBrand, offer) {
  const rows = groupPdfItemsIntoRows(items);
  const lines = rows
    .map((row) => row.map((i) => i.text).join(" ").trim())
    .filter(Boolean);

  const stores = [];
  const skipRx = /^(directions|call|fax|hours|manager|\d{3}[\s-]\d{3}[\s-]\d{4}|\(\d{3}\))/i;
  const cityStateRx = /^(.+),\s*([A-Z]{2})\s*(\d{5})?/;

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (
      line.toLowerCase().includes("offer") ||
      line.toLowerCase().includes("web text") ||
      skipRx.test(line) ||
      line.length < 5
    ) {
      i++;
      continue;
    }

    const nextLines = lines.slice(i, i + 6);
    let nameLine = null, streetLine = null, cityStateLine = null;

    for (let j = 0; j < nextLines.length; j++) {
      const l = nextLines[j];
      if (skipRx.test(l)) continue;
      if (cityStateRx.test(l) && !nameLine) continue;
      if (!nameLine) { nameLine = l; }
      else if (!streetLine && !cityStateRx.test(l)) { streetLine = l; }
      else if (!cityStateLine && cityStateRx.test(l)) { cityStateLine = l; break; }
    }

    if (nameLine && cityStateLine) {
      const m = cityStateLine.match(cityStateRx);
      const city = m ? m[1].trim() : "";
      const state = m ? m[2] : null;
      const zip = m ? (m[3] || "") : "";
      const address = [streetLine, `${city}, ${state} ${zip}`.trim()].filter(Boolean).join(", ");
      const brand = defaultBrand || (nameLine.includes(".") ? nameLine.split(".")[0].trim() : nameLine.split("#")[0].trim());
      stores.push({
        name: stripStoreNameSuffix(nameLine.trim()),
        address,
        city: city || null,
        zip: zip || null,
        brand: defaultBrand || brand || null,
        subBrand: brand || defaultBrand || null,
        siteLabel: null,
        siteNumber: null,
        state,
        offer,
        lat: null,
        lon: null,
      });
      i += nextLines.indexOf(cityStateLine) + 1;
      continue;
    }
    i++;
  }
  return { stores };
}

// ─────────────────────────────────────────────────────
// Parse PDF buffer — table-first, line-block fallback
// ─────────────────────────────────────────────────────

async function parsePdf(buffer, opts = {}) {
  const allItems = [];
  let pageYOffset = 0;

  // Extract positioned text items from every page via pdf-parse's pagerender hook.
  await pdfParse(buffer, {
    pagerender: (pageData) =>
      pageData
        .getTextContent()
        .then((tc) => {
          let pageMaxY = 0;
          for (const item of tc.items || []) {
            const text = (item.str || "").trim();
            if (!text) continue;
            const rawY = item.transform[5];
            const x = item.transform[4];
            if (rawY > pageMaxY) pageMaxY = rawY;
            allItems.push({ text, x, y: rawY + pageYOffset });
          }
          pageYOffset += pageMaxY + 100; // separate pages so rows don't bleed across
          return "";
        })
        .catch(() => ""),
  });

  if (allItems.length === 0) {
    throw new Error(
      "This PDF has no readable text — it may be a scanned image. Please export the store list as Excel or CSV, or run the PDF through OCR first."
    );
  }

  let offer = opts.offer || null;
  const defaultBrand = opts.brand || null;

  // Extract offer from the first ~30 text items
  const topText = allItems.slice(0, 30).map((i) => i.text).join(" ");
  const offerMatch = topText.match(/(?:web\s*(?:text|offer)|offer\s*text)[:\s]+([^\n]{5,})/i);
  if (!offer && offerMatch) offer = offerMatch[1].trim();

  // Strategy 1: tabular (columns + header row) — works for printed spreadsheets
  const tableResult = tryPdfTable(allItems, defaultBrand, offer);
  if (tableResult.stores.length > 0) return { stores: tableResult.stores, offer };

  // Strategy 2: sequential line blocks (Thorntons-style name → street → city, ST zip)
  const lineResult = parsePdfLineBlocks(allItems, defaultBrand, offer);
  return { stores: lineResult.stores, offer };
}

// ─────────────────────────────────────────────────────
// Parse DOCX buffer (HopShops / Fastime style)
// ─────────────────────────────────────────────────────

async function parseDocx(buffer, opts = {}) {
  const result = await mammoth.extractRawText({ buffer });
  const text = result.value;
  const lines = text.split(/\n/).map((l) => l.trim()).filter(Boolean);

  let offer = opts.offer || null;
  const defaultBrand = opts.brand || null;
  const stores = [];

  // Extract offer
  for (let i = 0; i < Math.min(lines.length, 5); i++) {
    const lower = lines[i].toLowerCase();
    if (!offer && (lower.startsWith("web text") || lower.includes("web text:"))) {
      const colonIdx = lines[i].indexOf(":");
      offer = colonIdx >= 0 ? lines[i].substring(colonIdx + 1).trim() : null;
    }
  }

  const skipRx = /^(full\s+offer|web\s+text|directions|\(\d{3}\)|\d{3}[\s-]\d{4})/i;
  const cityStateRx = /^(.+),\s*([A-Z]{2})\s+(\d{5})/;
  const addrRx = /\d+\s+\w+/; // starts with a number (street address)

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (skipRx.test(line) || line.length < 3) { i++; continue; }

    // HopShops: Name | Contact | Street, City, State Zip
    // Fastime: Brand | Street | City, State Zip
    if (cityStateRx.test(line)) {
      // This line IS the city,state zip — look back for street + name
      const m = line.match(cityStateRx);
      const city = m[1].trim();
      const state = m[2];
      const zip = m[3];

      const prevLines = lines.slice(Math.max(0, i - 3), i).filter((l) => !skipRx.test(l));
      const streetLine = prevLines.reverse().find((l) => addrRx.test(l));
      const nameLine = prevLines.reverse().find((l) => l !== streetLine && l.length > 3);

      const address = [streetLine, `${city}, ${state} ${zip}`].filter(Boolean).join(", ");
      const name = nameLine || defaultBrand || "Unknown";

      if (address.includes(state)) {
        stores.push({
          name: stripStoreNameSuffix(name.trim()),
          address,
          city: city || null,
          zip: zip || null,
          brand: defaultBrand || null,
          subBrand: defaultBrand || null,
          siteLabel: null,
          siteNumber: null,
          state,
          offer,
          lat: null,
          lon: null,
        });
      }
    } else if (addrRx.test(line)) {
      // This line is a street address — look at next line for City, State Zip
      const next = lines[i + 1] || "";
      const m = next.match(cityStateRx);
      if (m) {
        const city = m[1].trim();
        const state = m[2];
        const zip = m[3];
        const address = `${line}, ${city}, ${state} ${zip}`;
        const nameLine = i > 0 ? lines[i - 1] : null;
        const name = (nameLine && !skipRx.test(nameLine) && nameLine.length > 3) ? nameLine : defaultBrand || "Unknown";
        stores.push({
          name: stripStoreNameSuffix(name.trim()),
          address,
          city: city || null,
          zip: zip || null,
          brand: defaultBrand || null,
          subBrand: defaultBrand || null,
          siteLabel: null,
          siteNumber: null,
          state,
          offer,
          lat: null,
          lon: null,
        });
        i += 2;
        continue;
      }
    }
    i++;
  }

  return { stores, offer };
}

// ─────────────────────────────────────────────────────
// Main entry point
// ─────────────────────────────────────────────────────

/** Pivot-table / summary rows sometimes appended to retailer XLSX exports. */
function isPivotSummaryRow(store) {
  const addr = String(store.address || "").trim();
  const site = String(store.siteNumber || "").trim();
  if (!addr) return true;
  if (/grand total|sites,\s*cstore|food service|^sites,\s|type \(all\)|oncue express,/i.test(addr)) {
    return true;
  }
  if (/^(type \(all\)|heritage|grill otg|ckn deli|dairy queen)$/i.test(site)) return true;
  if (
    /^\d{1,3},\s+[A-Za-z .'-]+$/.test(addr) &&
    !/(st|rd|ave|blvd|hwy|pike|dr|road|street|highway|way|ln|lane|expressway|boulevard|memorial|turnpike|ext)/i.test(
      addr
    )
  ) {
    return true;
  }
  return false;
}

/** Mirror of public.normalize_address(): lowercase, strip ".,", ZIP+4 → ZIP5, collapse whitespace. */
function normalizeAddress(s) {
  if (!s) return "";
  return String(s)
    .toLowerCase()
    .replace(/[\.,]/g, "")
    .replace(/(\d{5})-\d{4}\b/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** Drop in-file duplicates: same banner + same normalized address ⇒ keep first. */
function dedupStoresInFile(stores) {
  const seen = new Set();
  const kept = [];
  let dropped = 0;
  for (const s of stores) {
    if (isPivotSummaryRow(s)) {
      dropped += 1;
      continue;
    }
    const key = `${(s.subBrand || s.brand || "").toLowerCase()}\u0001${normalizeAddress(s.address)}`;
    if (!normalizeAddress(s.address) || seen.has(key)) {
      dropped += 1;
      continue;
    }
    seen.add(key);
    const norm = normalizeAddressFields({
      city: s.city,
      state: s.state,
      zip: s.zip,
      address: s.address,
    });
    kept.push({ ...s, city: norm.city, state: norm.state, zip: norm.zip });
  }
  return { stores: kept, dropped };
}

async function parseFile(buffer, filename, opts = {}) {
  const ext = path.extname(filename).toLowerCase();

  let result;
  try {
    if (ext === ".xlsx" || ext === ".xls") {
      result = parseXlsx(buffer, opts);
    } else if (ext === ".csv") {
      result = await parseCsv(buffer, opts);
    } else if (ext === ".pdf") {
      result = await parsePdf(buffer, opts);
    } else if (ext === ".docx" || ext === ".doc") {
      result = await parseDocx(buffer, opts);
    } else {
      return { stores: [], offer: null, error: `Unsupported file type: ${ext}` };
    }
  } catch (err) {
    return { stores: [], offer: null, error: err.message };
  }

  const dedup = dedupStoresInFile(result.stores || []);
  return {
    stores: dedup.stores,
    offer: result.offer || null,
    inFileDuplicates: dedup.dropped,
    error: result.error,
  };
}

module.exports = { parseFile, normalizeAddress };
