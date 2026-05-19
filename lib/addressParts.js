"use strict";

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
  "district of columbia": "DC",
};

function normalizeStateKey(s) {
  return String(s || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

/** Full state name or 2-letter code → uppercase abbreviation (or null). */
function normalizeUsState(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  if (/^[A-Za-z]{2}$/.test(raw)) return raw.toUpperCase();
  const combo = raw.match(/^(.+),\s*([A-Za-z]{2})$/);
  if (combo) return combo[2].toUpperCase();
  return STATE_NAME_TO_ABBR[normalizeStateKey(raw)] || null;
}

/** "Amarillo, TX" → { city: "Amarillo", state: "TX" } */
function splitCityStateCombo(value) {
  const raw = String(value || "").trim();
  if (!raw) return { city: null, state: null };
  const combo = raw.match(/^(.+),\s*([A-Za-z]{2})$/);
  if (combo) {
    return { city: combo[1].trim(), state: combo[2].toUpperCase() };
  }
  return { city: null, state: normalizeUsState(raw) };
}

/** "PIEDMONT SC 29673" or "GREENVILLE SC 29609 353 …" → city/state/zip */
function parseEmbeddedCityStateZip(text) {
  const raw = String(text || "").trim();
  if (!raw) return { city: null, state: null, zip: null };
  const m = raw.match(/^([A-Za-z .'-]+?)\s+([A-Z]{2})\s+(\d{5})\b/);
  if (!m) return { city: null, state: null, zip: null };
  return {
    city: m[1].trim().replace(/\s+/g, " "),
    state: m[2].toUpperCase(),
    zip: m[3],
  };
}

/** Best-effort US address parsing when city/zip columns are missing */
function parseUsAddressParts(address) {
  if (!address || typeof address !== "string") return { city: null, state: null, zip: null };

  const full = address.match(/,\s*([^,]+),\s*([A-Z]{2})\s+(\d{5})(?:-\d{4})?/);
  if (full) {
    return { city: full[1].trim(), state: full[2], zip: full[3] };
  }

  const embedded = parseEmbeddedCityStateZip(address.split(",").pop());
  if (embedded.city) return embedded;

  const cityZip = address.match(/,\s*([^,]+),\s*(\d{5})(?:-\d{4})?\s*$/);
  if (cityZip) {
    return { city: cityZip[1].trim(), state: null, zip: cityZip[2] };
  }

  return { city: null, state: null, zip: null };
}

/** Normalize city/state/zip fields after parsing (full names, city+state combos, junk zips). */
function normalizeAddressFields(fields = {}) {
  let city = fields.city != null ? String(fields.city).trim() : "";
  let state = fields.state != null ? String(fields.state).trim() : "";
  let zip = fields.zip != null ? String(fields.zip).trim().replace(/\.0$/, "") : "";
  const address = fields.address != null ? String(fields.address).trim() : "";

  if (state && state.includes(",")) {
    const split = splitCityStateCombo(state);
    if (!city && split.city) city = split.city;
    state = split.state || state;
  }

  state = normalizeUsState(state) || state || null;
  if (state && state.length > 2) state = normalizeUsState(state);

  if (!/^\d{5}$/.test(zip)) {
    const fromZip = parseEmbeddedCityStateZip(zip);
    if (fromZip.zip) {
      if (!city && fromZip.city) city = fromZip.city;
      if (!state && fromZip.state) state = fromZip.state;
      zip = fromZip.zip;
    }
  }

  if ((!city || !state || !/^\d{5}$/.test(zip)) && address) {
    const fromAddr = parseUsAddressParts(address);
    if (!city && fromAddr.city) city = fromAddr.city;
    if (!state && fromAddr.state) state = fromAddr.state;
    if (!/^\d{5}$/.test(zip) && fromAddr.zip) zip = fromAddr.zip;
  }

  return {
    city: city || null,
    state: state && state.length === 2 ? state.toUpperCase() : null,
    zip: /^\d{5}$/.test(zip) ? zip : null,
  };
}

/** Best-effort parse of Mapbox-style `place_name` tail, e.g. ", Little Rock, AR 72201". */
function inferAddressFieldsFromPlaceName(placeName) {
  if (!placeName || typeof placeName !== "string") return { city: null, state: null, zip: null };
  const t = placeName.trim();
  const full = t.match(/,\s*([^,]+),\s*([A-Z]{2})\s+(\d{5})(?:-\d{4})?\s*$/);
  if (full) {
    return { city: full[1].trim(), state: full[2], zip: full[3] };
  }
  const fullName = t.match(/,\s*([^,]+),\s*([A-Za-z ]+)\s+(\d{5})(?:-\d{4})?\s*,\s*United States\s*$/);
  if (fullName) {
    const st = normalizeUsState(fullName[2]);
    if (st) return { city: fullName[1].trim(), state: st, zip: fullName[3] };
  }
  const stZip = t.match(/,\s*([A-Z]{2})\s+(\d{5})(?:-\d{4})?\s*$/);
  if (stZip) return { city: null, state: stZip[1], zip: stZip[2] };
  return { city: null, state: null, zip: null };
}

module.exports = {
  parseUsAddressParts,
  parseEmbeddedCityStateZip,
  normalizeUsState,
  splitCityStateCombo,
  normalizeAddressFields,
  inferAddressFieldsFromPlaceName,
};
