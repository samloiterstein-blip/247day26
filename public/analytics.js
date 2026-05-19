"use strict";

/** US states + DC (two-letter codes) for coverage counts. */
const US_STATE_CODES = new Set([
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "DC", "FL", "GA", "HI", "ID", "IL", "IN", "IA",
  "KS", "KY", "LA", "ME", "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH", "NJ", "NM",
  "NY", "NC", "ND", "OH", "OK", "OR", "PA", "RI", "SC", "SD", "TN", "TX", "UT", "VT", "VA", "WA",
  "WV", "WI", "WY",
]);

function hasValidCoords(s) {
  const lat = Number(s.lat);
  const lon = Number(s.lon);
  return Number.isFinite(lat) && Number.isFinite(lon);
}

function bannerLabel(s) {
  return String(s.bannerName || s.brand || "").trim() || "—";
}

function retailerLabel(s) {
  return String(s.retailer || "").trim() || "—";
}

function hasOffer(s) {
  return Boolean(s.offer && String(s.offer).trim());
}

function hasLogo(s) {
  return Boolean(s.logoUrl && String(s.logoUrl).trim());
}

function countBy(stores, keyFn) {
  const m = new Map();
  for (const s of stores) {
    const k = keyFn(s);
    if (!k) continue;
    m.set(k, (m.get(k) || 0) + 1);
  }
  return m;
}

function sortedEntries(map, limit) {
  return [...map.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit);
}

function monthBucketsLast12(stores) {
  const now = new Date();
  const labels = [];
  for (let i = 11; i >= 0; i -= 1) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    labels.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
  }
  const counts = new Map(labels.map((k) => [k, 0]));
  for (const s of stores) {
    if (!s.addedAt) continue;
    const t = new Date(s.addedAt);
    if (Number.isNaN(t.getTime())) continue;
    const key = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}`;
    if (counts.has(key)) counts.set(key, (counts.get(key) || 0) + 1);
  }
  return labels.map((k) => ({ month: k, count: counts.get(k) || 0 }));
}

function escapeHtml(str) {
  if (str == null) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderBarRows(entries, maxVal) {
  const safeMax = Math.max(1, maxVal);
  return entries
    .map(
      ([label, n]) => `
    <div class="analytics-bar-row">
      <span class="analytics-bar-row__label" title="${escapeHtml(label)}">${escapeHtml(label)}</span>
      <div class="analytics-bar-row__track">
        <div class="analytics-bar-row__fill" style="width:${(n / safeMax) * 100}%"></div>
      </div>
      <span class="analytics-bar-row__count">${n}</span>
    </div>`
    )
    .join("");
}

function renderTable(rows) {
  if (!rows.length) return "<p class=\"subtext\">No rows.</p>";
  const head = "<thead><tr><th>Name</th><th>Count</th></tr></thead>";
  const body = rows
    .map(
      ([name, count]) =>
        `<tr><td>${escapeHtml(name)}</td><td style="font-variant-numeric:tabular-nums">${count}</td></tr>`
    )
    .join("");
  return `<div class="analytics-table-wrap"><table class="analytics-table">${head}<tbody>${body}</tbody></table></div>`;
}

function computeStats(stores) {
  const total = stores.length;
  const withCoords = stores.filter(hasValidCoords).length;
  const withOffer = stores.filter(hasOffer).length;
  const withLogo = stores.filter(hasLogo).length;

  const stateCounts = countBy(stores, (s) => {
    const st = String(s.state || "").trim().toUpperCase();
    return st.length === 2 ? st : "";
  });
  const statesWithStores = [...stateCounts.keys()].filter((c) => US_STATE_CODES.has(c));

  const missingStates = [...US_STATE_CODES].filter((c) => !stateCounts.has(c)).sort();

  const retailerCounts = countBy(stores, retailerLabel);
  const bannerCounts = countBy(stores, bannerLabel);

  const topStates = sortedEntries(stateCounts, 60);
  const topRetailers = sortedEntries(retailerCounts, 25);
  const topBanners = sortedEntries(bannerCounts, 25);

  const monthly = monthBucketsLast12(stores);
  const monthMax = Math.max(1, ...monthly.map((m) => m.count));

  return {
    total,
    withCoords,
    withOffer,
    withLogo,
    stateCounts,
    statesWithStoresCount: statesWithStores.length,
    missingStates,
    topStates,
    topRetailers,
    topBanners,
    monthly,
    monthMax,
  };
}

function renderEmpty(root) {
  root.innerHTML = `
    <div class="analytics-empty panel-card">
      <p>No confirmed stores yet.</p>
      <p style="margin-top:12px"><a href="/ingest">Go to Data Ingestion</a> to add locations.</p>
    </div>
  `;
}

function renderDashboard(root, stats) {
  const pct = (n) => (stats.total ? Math.round((n / stats.total) * 100) : 0);

  root.innerHTML = `
    <a class="analytics-link-map" href="/">Open map</a>

    <div class="analytics-kpi-grid" style="margin-top:16px">
      <div class="analytics-kpi">
        <div class="analytics-kpi__value">${stats.total}</div>
        <div class="analytics-kpi__label">Total stores</div>
      </div>
      <div class="analytics-kpi">
        <div class="analytics-kpi__value">${stats.withCoords}</div>
        <div class="analytics-kpi__label">On map (${pct(stats.withCoords)}%)</div>
      </div>
      <div class="analytics-kpi">
        <div class="analytics-kpi__value">${stats.total - stats.withCoords}</div>
        <div class="analytics-kpi__label">Missing coordinates</div>
      </div>
      <div class="analytics-kpi">
        <div class="analytics-kpi__value">${stats.statesWithStoresCount}</div>
        <div class="analytics-kpi__label">States / DC touched</div>
      </div>
      <div class="analytics-kpi">
        <div class="analytics-kpi__value">${stats.withOffer}</div>
        <div class="analytics-kpi__label">With offer text (${pct(stats.withOffer)}%)</div>
      </div>
      <div class="analytics-kpi">
        <div class="analytics-kpi__value">${stats.withLogo}</div>
        <div class="analytics-kpi__label">With banner logo (${pct(stats.withLogo)}%)</div>
      </div>
    </div>

    <div class="analytics-section">
      <h2>Added by month (last 12)</h2>
      ${renderBarRows(
        stats.monthly.map((m) => [m.month, m.count]),
        stats.monthMax
      )}
      <p class="analytics-footnote">Based on each store’s <code>addedAt</code> timestamp.</p>
    </div>

    <div class="analytics-section">
      <h2>By state</h2>
      ${renderTable(stats.topStates)}
      ${
        stats.missingStates.length && stats.total > 0
          ? `<p class="analytics-footnote">No stores yet in: ${escapeHtml(
              stats.missingStates.slice(0, 20).join(", ")
            )}${stats.missingStates.length > 20 ? "…" : ""} (${stats.missingStates.length} jurisdictions without data).</p>`
          : ""
      }
    </div>

    <div class="analytics-section">
      <h2>Top retailers (umbrella)</h2>
      ${renderTable(stats.topRetailers)}
    </div>

    <div class="analytics-section">
      <h2>Top banners</h2>
      ${renderTable(stats.topBanners)}
    </div>
  `;
}

async function init() {
  const statusEl = document.getElementById("analytics-status");
  const errEl = document.getElementById("analytics-error");
  const root = document.getElementById("analytics-root");

  try {
    const res = await fetch("/api/stores");
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    const stores = await res.json();
    if (!Array.isArray(stores)) throw new Error("Unexpected response shape.");

    if (statusEl) statusEl.hidden = true;
    errEl.hidden = true;
    root.hidden = false;

    if (stores.length === 0) {
      renderEmpty(root);
      return;
    }

    const stats = computeStats(stores);
    renderDashboard(root, stats);
  } catch (e) {
    if (statusEl) statusEl.hidden = true;
    root.hidden = true;
    errEl.hidden = false;
    errEl.textContent = e.message || "Failed to load analytics.";
  }
}

init();
