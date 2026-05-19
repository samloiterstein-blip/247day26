let allStores = [];
let map;
let clusterLayer;
let userLocation = null;
let nearMeActive = false;
let userMarkerLayer = null;

const US_DEFAULT_VIEW = { lat: 37.0902, lon: -95.7129, zoom: 4 };
const NEAR_ME_RADIUS_MILES = 25;

/** US states + DC — only these appear in the map state filter. */
const US_STATE_CODES = new Set([
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "DC", "FL", "GA", "HI", "ID", "IL", "IN", "IA",
  "KS", "KY", "LA", "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ", "NM",
  "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA",
  "WV", "WI", "WY",
]);

const STATE_NAME_TO_ABBR = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA", colorado: "CO",
  connecticut: "CT", delaware: "DE", "district of columbia": "DC", florida: "FL", georgia: "GA",
  hawaii: "HI", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA", kansas: "KS",
  kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD", massachusetts: "MA", michigan: "MI",
  minnesota: "MN", mississippi: "MS", missouri: "MO", montana: "MT", nebraska: "NE", nevada: "NV",
  "new hampshire": "NH", "new jersey": "NJ", "new mexico": "NM", "new york": "NY",
  "north carolina": "NC", "north dakota": "ND", ohio: "OH", oklahoma: "OK", oregon: "OR",
  pennsylvania: "PA", "rhode island": "RI", "south carolina": "SC", "south dakota": "SD",
  tennessee: "TN", texas: "TX", utah: "UT", vermont: "VT", virginia: "VA", washington: "WA",
  "west virginia": "WV", wisconsin: "WI", wyoming: "WY",
};

function normalizeUsState(value) {
  const raw = String(value || "").trim();
  if (!raw) return null;
  const upper = raw.toUpperCase();
  if (US_STATE_CODES.has(upper)) return upper;
  const cityState = raw.match(/^(.+),\s*([A-Za-z]{2})$/);
  if (cityState && US_STATE_CODES.has(cityState[2].toUpperCase())) {
    return cityState[2].toUpperCase();
  }
  const abbr = STATE_NAME_TO_ABBR[raw.toLowerCase().replace(/\s+/g, " ")];
  return abbr && US_STATE_CODES.has(abbr) ? abbr : null;
}

function storeStateCode(store) {
  return (
    normalizeUsState(store?.state) ||
    normalizeUsState((String(store?.geocodedAddress || "").match(/,\s*([A-Z]{2})\s+\d{5}/) || [])[1]) ||
    null
  );
}

function normalizeStoreRow(store) {
  const state = storeStateCode(store);
  return state ? { ...store, state } : { ...store, state: null };
}

function hasValidCoords(s) {
  const lat = Number(s.lat);
  const lon = Number(s.lon);
  return Number.isFinite(lat) && Number.isFinite(lon);
}

function haversineMiles(lat1, lon1, lat2, lon2) {
  const R = 3958.7613;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function distanceMiles(store, user) {
  if (!user || !hasValidCoords(store)) return null;
  return haversineMiles(user.lat, user.lon, Number(store.lat), Number(store.lon));
}

function formatDistanceMi(mi) {
  if (mi == null || !Number.isFinite(mi)) return "";
  if (mi < 0.1) return "< 0.1 mi";
  if (mi < 10) return `${mi.toFixed(1)} mi`;
  return `${Math.round(mi)} mi`;
}

function setNearMeStatus(msg, isError = false) {
  const el = document.getElementById("near-me-status");
  if (!el) return;
  if (!msg) {
    el.hidden = true;
    el.textContent = "";
    el.classList.remove("near-me-status--error");
    return;
  }
  el.hidden = false;
  el.textContent = msg;
  el.classList.toggle("near-me-status--error", isError);
}

function setNearMeRetryVisible(show) {
  const btn = document.getElementById("near-me-retry");
  if (btn) btn.hidden = !show;
}

function createUserLocationIcon() {
  return L.divIcon({
    className: "map-user-location-divicon",
    html: `<div class="map-user-location" aria-hidden="true"><span class="map-user-location__pulse"></span><span class="map-user-location__dot"></span></div>`,
    iconSize: [24, 24],
    iconAnchor: [12, 12],
  });
}

function setUserMarker(lat, lon) {
  if (userMarkerLayer) {
    map.removeLayer(userMarkerLayer);
    userMarkerLayer = null;
  }
  userMarkerLayer = L.marker([lat, lon], {
    icon: createUserLocationIcon(),
    zIndexOffset: 1000,
    interactive: false,
  }).addTo(map);
}

function clearUserMarker() {
  if (userMarkerLayer && map) {
    map.removeLayer(userMarkerLayer);
    userMarkerLayer = null;
  }
}

function geolocationErrorMessage(err) {
  if (!err) return "Could not get your location.";
  switch (err.code) {
    case 1:
      return "Location permission denied. Allow location in your browser settings, then try again.";
    case 2:
      return "Your location is unavailable right now.";
    case 3:
      return "Location request timed out. Try again.";
    default:
      return err.message || "Could not get your location.";
  }
}

function requestUserLocation() {
  return new Promise((resolve, reject) => {
    if (!navigator.geolocation) {
      reject(new Error("Geolocation is not supported in this browser."));
      return;
    }
    if (!window.isSecureContext) {
      reject(
        new Error(
          "Location requires HTTPS (or localhost). Open this site over a secure connection."
        )
      );
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        resolve({
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
        });
      },
      (err) => reject(Object.assign(new Error(geolocationErrorMessage(err)), { geoCode: err.code })),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000 }
    );
  });
}

function fitMapToNearMe(stores) {
  if (!map || !userLocation) return;
  const onMap = stores.filter(hasValidCoords);
  if (onMap.length === 0) {
    map.setView([userLocation.lat, userLocation.lon], 13);
    return;
  }
  const bounds = L.latLngBounds([[userLocation.lat, userLocation.lon]]);
  onMap.forEach((s) => bounds.extend([Number(s.lat), Number(s.lon)]));
  map.fitBounds(bounds, { padding: [48, 48], maxZoom: 15 });
}

function isFilterActive() {
  const search = document.getElementById("search-input")?.value?.trim() || "";
  const brand = document.getElementById("brand-select")?.value || "";
  const state = document.getElementById("state-select")?.value || "";
  return Boolean(search || brand || state);
}

/** Remove store # and duplicates (e.g. "KWIK STAR #103 #103") — keep text before first #. */
function stripStoreNumberFromLabel(str) {
  let s = String(str || "").trim();
  if (!s) return "";
  const hashIdx = s.indexOf("#");
  if (hashIdx >= 0) {
    s = s.slice(0, hashIdx);
  }
  s = s.replace(/\s+/g, " ").trim();
  return s;
}

/** Umbrella retailer name (Par Pacific, Casey's). Used for the brand filter and as
 *  a fallback popup heading when no banner is set. */
function getUmbrellaBrand(store) {
  const ret = (store.retailer || "").trim();
  if (ret) return stripStoreNumberFromLabel(ret) || ret;

  const raw = (store.brand || "").trim();
  if (raw) {
    const cleaned = stripStoreNumberFromLabel(raw);
    if (cleaned) return cleaned;
  }

  let n = stripStoreNumberFromLabel(store.name || "");
  if (!n || /^#\s*\d+$/.test(n) || /^\d+$/.test(n)) return "Partner location";

  return n;
}

/** Banner / sub-brand for this store (Hele, 76, nomnom). May equal the retailer for
 *  single-banner retailers. */
function getBanner(store) {
  const b = (store.bannerName || store.brand || "").trim();
  return b ? stripStoreNumberFromLabel(b) || b : null;
}

function escapeHtml(str) {
  if (str == null) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function buildPopupHtml(store, opts = {}) {
  const retailer = getUmbrellaBrand(store);
  const banner = getBanner(store);
  const heading =
    banner && banner.toLowerCase() !== retailer.toLowerCase()
      ? `${escapeHtml(retailer)} <span class="map-popup-banner">· ${escapeHtml(banner)}</span>`
      : escapeHtml(retailer);

  const siteLabel = (store.siteLabel || "").trim();
  const addr = escapeHtml(store.geocodedAddress || store.address || "");
  const subtitle = siteLabel
    ? `<div class="map-popup-sublabel">${escapeHtml(siteLabel)}</div>`
    : "";

  const offerRaw = store.offer && String(store.offer).trim();
  const offer = offerRaw
    ? escapeHtml(offerRaw)
    : '<span class="map-popup-offer-empty">No offer text on file</span>';

  const distMi = opts.distanceMi;
  const distanceBlock =
    distMi != null && Number.isFinite(distMi)
      ? `<div class="map-popup-block map-popup-block-distance">
        <div class="map-popup-label">Distance</div>
        <div class="map-popup-body map-popup-distance">${escapeHtml(formatDistanceMi(distMi))} away</div>
      </div>`
      : "";

  return `
    <div class="map-popup-card">
      <div class="map-popup-brand">${heading}</div>
      ${subtitle}
      ${distanceBlock}
      <div class="map-popup-block">
        <div class="map-popup-label">Address</div>
        <div class="map-popup-body">${addr}</div>
      </div>
      <div class="map-popup-block map-popup-block-offer">
        <div class="map-popup-label">Offer</div>
        <div class="map-popup-body map-popup-offer-text">${offer}</div>
      </div>
    </div>`;
}

/** Default pin: NACS blue → green gradient (no logo). */
function createModernIcon() {
  return L.divIcon({
    className: "map-pin-divicon",
    html: `<div class="map-pin" aria-hidden="true">
      <span class="map-pin-shape"></span>
    </div>`,
    iconSize: [36, 44],
    iconAnchor: [18, 44],
    popupAnchor: [0, -42],
  });
}

/** Brand logo pin when `store.logoUrl` is set; otherwise gradient pin. */
function createIconForStore(store) {
  const logo = (store.logoUrl || "").trim();
  if (logo) {
    return L.divIcon({
      className: "map-pin-divicon map-pin-divicon--brand",
      html: `<div class="map-pin map-pin--brand" aria-hidden="true">
        <span class="map-pin-brand-ring">
          <img class="map-pin-brand-img" src=${JSON.stringify(logo)} alt="" decoding="async" />
        </span>
      </div>`,
      iconSize: [44, 48],
      iconAnchor: [22, 48],
      popupAnchor: [0, -46],
    });
  }
  return createModernIcon();
}

/** Cluster bubble: size by count; NACS styling applied in CSS. */
function createClusterIcon(cluster) {
  const count = cluster.getChildCount();
  let tier = "sm";
  let size = 46;
  if (count >= 100) {
    tier = "lg";
    size = 58;
  } else if (count >= 10) {
    tier = "md";
    size = 52;
  }
  const label = String(count);
  const compact = label.length > 3;
  return L.divIcon({
    html: `<div class="nacs-cluster nacs-cluster--${tier}${compact ? " nacs-cluster--compact" : ""}" aria-hidden="true"><span class="nacs-cluster__count">${label}</span></div>`,
    className: "nacs-cluster-marker",
    iconSize: L.point(size, size),
    iconAnchor: L.point(size / 2, size / 2),
  });
}

function getStoresWithinRadiusMiles(stores, radiusMiles) {
  if (!userLocation) return [];
  return stores.filter((s) => {
    if (!hasValidCoords(s)) return false;
    const d = distanceMiles(s, userLocation);
    return d != null && d <= radiusMiles;
  });
}

function getTextFilteredStores() {
  const search = (document.getElementById("search-input")?.value || "").toLowerCase();
  const brand = document.getElementById("brand-select")?.value || "";
  const state = document.getElementById("state-select")?.value || "";

  return allStores.filter((s) => {
    const umbrella = getUmbrellaBrand(s).toLowerCase();
    const addr = (s.address || "").toLowerCase();
    const geo = (s.geocodedAddress || "").toLowerCase();
    if (
      search &&
      !umbrella.includes(search) &&
      !addr.includes(search) &&
      !geo.includes(search)
    ) {
      return false;
    }
    if (brand && getUmbrellaBrand(s) !== brand) return false;
    if (state && storeStateCode(s) !== state) return false;
    return true;
  });
}

function getFilteredStores() {
  return getTextFilteredStores();
}

function updateNearMeStatusFromStores(nearby, allMatching) {
  if (!nearMeActive || !userLocation) return;
  const nearbyCount = nearby.filter(hasValidCoords).length;
  const totalOnMap = (allMatching || nearby).filter(hasValidCoords).length;
  if (nearbyCount === 0) {
    if (totalOnMap > 0) {
      setNearMeStatus(
        `No stores within ${NEAR_ME_RADIUS_MILES} mi — ${totalOnMap} on map farther away. Try clearing filters.`,
        false
      );
    } else {
      setNearMeStatus(
        `No stores within ${NEAR_ME_RADIUS_MILES} mi — try clearing brand or state filters.`,
        false
      );
    }
    return;
  }
  setNearMeStatus(`${nearbyCount} stores within ${NEAR_ME_RADIUS_MILES} mi of you`);
}

function applyFilters(options = {}) {
  const stores = getFilteredStores();
  renderMarkers(stores);
  if (nearMeActive && userLocation) {
    const nearby = getStoresWithinRadiusMiles(stores, NEAR_ME_RADIUS_MILES);
    updateNearMeStatusFromStores(nearby, stores);
    if (options.refitMap) {
      // If nothing is nearby, still frame all matching stores so pins are visible.
      fitMapToNearMe(nearby.length > 0 ? nearby : stores);
    }
  }
}

async function autoStartNearMe() {
  const retryBtn = document.getElementById("near-me-retry");
  if (retryBtn) retryBtn.disabled = true;
  setNearMeRetryVisible(false);
  setNearMeStatus("Finding your location…");

  try {
    const loc = await requestUserLocation();
    userLocation = loc;
    nearMeActive = true;
    setUserMarker(loc.lat, loc.lon);
    map.setView([loc.lat, loc.lon], 13);
    applyFilters({ refitMap: true });
  } catch (err) {
    nearMeActive = false;
    userLocation = null;
    clearUserMarker();
    setNearMeStatus(
      `${err.message || "Could not get your location."} Showing all stores.`,
      true
    );
    setNearMeRetryVisible(true);
    map.setView([US_DEFAULT_VIEW.lat, US_DEFAULT_VIEW.lon], US_DEFAULT_VIEW.zoom);
    applyFilters();
  } finally {
    if (retryBtn) retryBtn.disabled = false;
  }
}

async function init() {
  map = L.map("map", { zoomControl: true }).setView(
    [US_DEFAULT_VIEW.lat, US_DEFAULT_VIEW.lon],
    US_DEFAULT_VIEW.zoom
  );

  L.tileLayer("https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png", {
    attribution:
      '&copy; <a href="https://carto.com/">CARTO</a> | &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    subdomains: "abcd",
    maxZoom: 19,
  }).addTo(map);

  const res = await fetch("/api/stores");
  allStores = (await res.json()).map(normalizeStoreRow);

  populateFilters();

  document.getElementById("search-input")?.addEventListener("input", applyFilters);
  document.getElementById("brand-select")?.addEventListener("change", applyFilters);
  document.getElementById("state-select")?.addEventListener("change", applyFilters);
  document.getElementById("near-me-retry")?.addEventListener("click", () => {
    autoStartNearMe();
  });

  await autoStartNearMe();
}

function populateFilters() {
  const brands = [...new Set(allStores.map((s) => getUmbrellaBrand(s)))].sort();
  const states = [
    ...new Set(allStores.map(storeStateCode).filter((code) => code && US_STATE_CODES.has(code))),
  ].sort();

  const brandSel = document.getElementById("brand-select");
  brands.forEach((b) => {
    const opt = document.createElement("option");
    opt.value = b;
    opt.textContent = b;
    brandSel.appendChild(opt);
  });

  const stateSel = document.getElementById("state-select");
  states.forEach((code) => {
    const opt = document.createElement("option");
    opt.value = code;
    opt.textContent = code;
    stateSel.appendChild(opt);
  });
}

function renderMarkers(stores) {
  if (clusterLayer) map.removeLayer(clusterLayer);

  clusterLayer = L.markerClusterGroup({
    iconCreateFunction: createClusterIcon,
    maxClusterRadius: 72,
    spiderfyOnMaxZoom: true,
    showCoverageOnHover: false,
    zoomToBoundsOnClick: true,
    animate: true,
    animateAddingMarkers: false,
    spiderLegPolylineOptions: {
      weight: 2,
      color: "#DD2F28",
      opacity: 0.75,
    },
  });

  stores.forEach((s) => {
    if (!hasValidCoords(s)) return;
    const distMi =
      nearMeActive && userLocation ? distanceMiles(s, userLocation) : null;
    const popup = buildPopupHtml(s, { distanceMi: distMi });

    L.marker([Number(s.lat), Number(s.lon)], { icon: createIconForStore(s) })
      .bindPopup(popup, {
        maxWidth: 340,
        minWidth: 280,
        className: "map-popup-wrap",
        autoPan: true,
        autoPanPadding: [24, 24],
      })
      .addTo(clusterLayer);
  });

  map.addLayer(clusterLayer);

  const onMap = stores.filter(hasValidCoords).length;
  const textFiltered = getTextFilteredStores();
  const missingCoords = textFiltered.length - textFiltered.filter(hasValidCoords).length;
  const nearbyCount =
    nearMeActive && userLocation
      ? getStoresWithinRadiusMiles(stores, NEAR_ME_RADIUS_MILES).length
      : 0;
  const main = document.getElementById("store-count");
  const sub = document.getElementById("store-count-sub");
  if (main) {
    let line = `${onMap} on map`;
    if (missingCoords > 0) line += ` · ${missingCoords} missing coordinates`;
    if (isFilterActive()) {
      line += ` · ${stores.length} match filters (of ${allStores.length} total)`;
    }
    main.textContent = line;
  }
  if (sub) {
    if (nearMeActive && userLocation) {
      const nearbyLine =
        nearbyCount > 0
          ? `${nearbyCount} within ${NEAR_ME_RADIUS_MILES} mi of you`
          : `No stores within ${NEAR_ME_RADIUS_MILES} mi`;
      sub.textContent = `${nearbyLine} · centered on your location`;
    } else {
      sub.textContent = "";
    }
  }
}

init();
