"use strict";

// ─────────────────────────────────────────────────────
// PDF → PNG client-side conversion
// ─────────────────────────────────────────────────────

/**
 * If `file` is a PDF, render its first page to a PNG using pdfjs (loaded as a
 * browser ES module in ingest.html).  Returns a new File with .png extension.
 * Non-PDF files are returned as-is.
 */
async function convertPdfToImageFile(file) {
  if (!file || !file.name.toLowerCase().endsWith(".pdf")) return file;

  // Wait up to 5 s for pdfjs to finish its module import.
  if (!window.pdfjsReady) {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("PDF library timed out")), 5000);
      window.addEventListener("pdfjsready", () => { clearTimeout(t); resolve(); }, { once: true });
    });
  }

  const lib = window.pdfjsLib;
  if (!lib) throw new Error("PDF library failed to load");

  const arrayBuffer = await file.arrayBuffer();
  const pdf = await lib.getDocument({ data: arrayBuffer }).promise;
  const page = await pdf.getPage(1);

  const scale = 3; // ~300 dpi equivalent for a typical 8.5×11 at 72 dpi
  const viewport = page.getViewport({ scale });
  const canvas = document.createElement("canvas");
  canvas.width = viewport.width;
  canvas.height = viewport.height;
  const ctx = canvas.getContext("2d");

  await page.render({ canvasContext: ctx, viewport }).promise;

  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
  const pngName = file.name.replace(/\.pdf$/i, ".png");
  return new File([blob], pngName, { type: "image/png" });
}

// ─────────────────────────────────────────────────────
// State
// ─────────────────────────────────────────────────────

let sessionId = null;
let allStores = [];
let flaggedStores = [];
let sampleStores = [];
let removedIndices = new Set();
/** Retailer (umbrella) name from last successful ingest — sent on confirm. */
let sessionRetailerLabel = "";
/** Banners detected in the parsed file: [{ name, displayName, logoUrl, offer, count, knownBrand }]. */
let sessionBanners = [];
/** True when the auto-guessed retailer matches an existing retailer in the DB. */
let sessionRetailerKnown = false;
/** Duplicate rows dropped within the file before any DB write. */
let sessionInFileDuplicates = 0;
/** Set of normalized addresses already present in the DB for this retailer. */
let sessionDuplicateNorms = new Set();
let uploadHistory = [];
let currentHistoryBatch = null;
let historySortByGaps = false;

// ─────────────────────────────────────────────────────
// Step navigation
// ─────────────────────────────────────────────────────

function goToStep(n) {
  document.querySelectorAll(".step-panel").forEach((p) => p.classList.remove("active"));
  document.querySelectorAll(".step").forEach((s) => s.classList.remove("active"));
  document.querySelectorAll(".step-line").forEach((l) => l.classList.remove("done"));

  document.getElementById(`panel-${["upload", "processing", "qa", "done"][n - 1]}`).classList.add("active");
  document.getElementById(`step-dot-${n}`).classList.add("active");

  // Mark previous steps done
  for (let i = 1; i < n; i++) {
    const dot = document.getElementById(`step-dot-${i}`);
    dot.classList.remove("active");
    dot.classList.add("done");
    // Mark the line after it done
    const lines = document.querySelectorAll(".step-line");
    if (lines[i - 1]) lines[i - 1].classList.add("done");
  }
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function switchWorkspace(name) {
  document.querySelectorAll(".workspace-tab").forEach((btn) => {
    const active = btn.dataset.workspace === name;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-selected", active ? "true" : "false");
  });
  const uploadPanel = document.getElementById("workspace-upload");
  const historyPanel = document.getElementById("workspace-history");
  if (uploadPanel) uploadPanel.hidden = name !== "upload";
  if (historyPanel) historyPanel.hidden = name !== "history";
  if (name === "history") {
    loadUploadHistory()
      .then(() => updateHistoryToolbarState())
      .catch((err) => {
        showHistoryError(err.message || "Failed to load upload history");
      });
  }
}

document.querySelectorAll(".workspace-tab").forEach((btn) => {
  btn.addEventListener("click", () => switchWorkspace(btn.dataset.workspace));
});

// ─────────────────────────────────────────────────────
// File drag-and-drop
// ─────────────────────────────────────────────────────

const dropZone = document.getElementById("drop-zone");
const fileInput = document.getElementById("file-input");
const filePreview = document.getElementById("file-preview");
const fileName = document.getElementById("file-name");
const fileSize = document.getElementById("file-size");
const removeFileBtn = document.getElementById("remove-file");
const browseBtn = document.getElementById("browse-btn");

browseBtn.addEventListener("click", () => fileInput.click());
dropZone.addEventListener("click", () => fileInput.click());

dropZone.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropZone.classList.add("drag-over");
});

dropZone.addEventListener("dragleave", () => dropZone.classList.remove("drag-over"));

dropZone.addEventListener("drop", (e) => {
  e.preventDefault();
  dropZone.classList.remove("drag-over");
  const file = e.dataTransfer.files[0];
  if (file) applyFile(file);
});

fileInput.addEventListener("change", () => {
  if (fileInput.files[0]) applyFile(fileInput.files[0]);
});

function applyFile(file) {
  fileName.textContent = file.name;
  fileSize.textContent = formatBytes(file.size);
  dropZone.classList.add("has-file");
  dropZone.hidden = true;
  filePreview.hidden = false;
  // Retailer/offer/logo are auto-detected on the server post-parse and confirmed on
  // the QA panel; we no longer pre-fill the (advanced/optional) brand input here.
}

removeFileBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  fileInput.value = "";
  dropZone.classList.remove("has-file");
  dropZone.hidden = false;
  filePreview.hidden = true;
  fileName.textContent = "—";
  fileSize.textContent = "—";
});

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

// ─────────────────────────────────────────────────────
// Brand profile (saved offer + logo for matching brand name)
// ─────────────────────────────────────────────────────

const brandInputEl = document.getElementById("brand");
const logoFileEl = document.getElementById("logo-file");
const logoUrlEl = document.getElementById("logoUrl");
const logoPreviewWrap = document.getElementById("logo-preview-wrap");
const logoPreviewImg = document.getElementById("logo-preview-img");
const logoClearBtn = document.getElementById("logo-clear-btn");

let brandProfileTimer = null;

function showLogoPreviewFromUrl(url) {
  if (!url || !logoPreviewWrap || !logoPreviewImg) return;
  logoPreviewImg.src = url;
  logoPreviewWrap.hidden = false;
}

function showLogoPreviewFromFile(file) {
  if (!file || !logoPreviewWrap || !logoPreviewImg) return;
  const r = new FileReader();
  r.onload = () => {
    logoPreviewImg.src = r.result;
    logoPreviewWrap.hidden = false;
  };
  r.readAsDataURL(file);
}

async function loadBrandProfile() {
  const retailer = brandInputEl.value.trim();
  if (!retailer) return;
  try {
    const res = await fetch(`/api/brand-profile?retailer=${encodeURIComponent(retailer)}`);
    if (!res.ok) return;
    const p = await res.json();
    if (!p) return;
    if (p.offer) document.getElementById("offer").value = p.offer;
    if (p.logoUrl) {
      logoUrlEl.value = p.logoUrl;
      showLogoPreviewFromUrl(p.logoUrl);
    }
    // If we have multiple saved banners, expose them so the QA banner panel can
    // pre-fill known logos when a multi-banner retailer is re-uploaded.
    if (Array.isArray(p.banners)) {
      window.__savedBanners = p.banners;
    }
  } catch {
    /* ignore */
  }
}

brandInputEl.addEventListener("blur", loadBrandProfile);
brandInputEl.addEventListener("input", () => {
  clearTimeout(brandProfileTimer);
  brandProfileTimer = setTimeout(loadBrandProfile, 450);
});

logoFileEl.addEventListener("change", () => {
  const f = logoFileEl.files[0];
  if (f) showLogoPreviewFromFile(f);
});

logoClearBtn.addEventListener("click", () => {
  logoFileEl.value = "";
  logoUrlEl.value = "";
  if (logoPreviewWrap) logoPreviewWrap.hidden = true;
  if (logoPreviewImg) logoPreviewImg.removeAttribute("src");
});

// ─────────────────────────────────────────────────────
// Upload form submit
// ─────────────────────────────────────────────────────

const uploadForm = document.getElementById("upload-form");
const uploadError = document.getElementById("upload-error");

uploadForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  uploadError.hidden = true;

  if (!fileInput.files[0]) {
    showUploadError("Please select a file before submitting.");
    return;
  }

  const formData = new FormData();
  formData.append("file", fileInput.files[0]);
  formData.append("brand", brandInputEl.value.trim());
  formData.append("offer", document.getElementById("offer").value.trim());
  formData.append("logoUrl", logoUrlEl.value.trim());
  let logoPick = logoFileEl.files[0];
  if (logoPick) {
    logoPick = await convertPdfToImageFile(logoPick);
    formData.append("logo", logoPick);
  }

  goToStep(2);
  document.getElementById("processing-title").textContent = "Parsing file…";
  document.getElementById("processing-subtitle").textContent = "Reading columns and extracting store data.";
  document.getElementById("progress-wrap").hidden = true;
  document.getElementById("processing-stats").hidden = true;

  let res;
  try {
    res = await fetch("/api/ingest", { method: "POST", body: formData });
  } catch {
    goToStep(1);
    showUploadError("Network error. Please try again.");
    return;
  }

  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    goToStep(1);
    showUploadError(data.error || "Failed to parse file.");
    return;
  }

  const data = await res.json();
  sessionId = data.sessionId;
  sessionRetailerLabel = (data.retailerLabel || data.brandLabel || brandInputEl.value.trim() || "").trim();
  sessionRetailerKnown = !!data.retailerKnown;
  sessionInFileDuplicates = data.inFileDuplicates || 0;
  sessionBanners = (data.banners || []).map((b) => ({
    name: b.name,
    sourceName: b.sourceName || b.name,
    mappedRetailer: (data.retailerLabel || data.brandLabel || "").trim(),
    displayName: b.displayName || b.name,
    logoUrl: b.logoUrl || null,
    offer: b.offer || "",
    count: b.count,
    knownBrand: !!b.knownBrand,
  }));

  document.getElementById("processing-title").textContent = "Geocoding addresses…";
  document.getElementById("processing-subtitle").textContent = `Found ${data.count} stores. Running Mapbox geocoding — this may take a moment for large files.`;
  document.getElementById("stat-parsed").textContent = data.count;
  document.getElementById("processing-stats").hidden = false;
  document.getElementById("progress-wrap").hidden = false;

  startGeocoding(data.count, data.offer);
});

function showUploadError(msg) {
  uploadError.textContent = msg;
  uploadError.hidden = false;
}

// ─────────────────────────────────────────────────────
// SSE geocoding stream
// ─────────────────────────────────────────────────────

function startGeocoding(total, detectedOffer) {
  const progressFill = document.getElementById("progress-fill");
  const progressLabel = document.getElementById("progress-label");
  const statGeocoded = document.getElementById("stat-geocoded");
  const statFlagged = document.getElementById("stat-flagged");

  const evtSource = new EventSource(`/api/geocode/${sessionId}`);
  let completed = false; // guard against onerror firing after complete

  evtSource.onmessage = (e) => {
    let msg;
    try {
      msg = JSON.parse(e.data);
    } catch {
      return;
    }

    if (msg.type === "error") {
      completed = true;
      evtSource.close();
      goToStep(1);
      showUploadError(msg.message || "Geocoding failed.");
      return;
    }

    if (msg.type === "progress") {
      const pct = ((msg.done / msg.total) * 100).toFixed(1);
      progressFill.style.width = `${pct}%`;
      progressLabel.textContent = `${msg.done} / ${msg.total} processed`;
      statGeocoded.textContent = msg.geocoded ?? msg.done;
    }

    if (msg.type === "complete") {
      completed = true;
      evtSource.close();

      allStores = msg.stores;
      flaggedStores = msg.flagged;
      sampleStores = msg.sample;

      statGeocoded.textContent = msg.summary.geocoded;
      statFlagged.textContent = msg.summary.flagged;
      progressFill.style.width = "100%";
      progressLabel.textContent = `${msg.summary.geocoded} / ${msg.summary.total} geocoded`;

      buildQAView(msg, detectedOffer);

      setTimeout(() => goToStep(3), 600);
    }
  };

  evtSource.onerror = () => {
    if (completed) return;
    evtSource.close();
    goToStep(1);
    showUploadError("Geocoding stream failed. Please try again.");
  };
}

// ─────────────────────────────────────────────────────
// Build QA View
// ─────────────────────────────────────────────────────

function buildQAView(data, detectedOffer) {
  const { summary, flagged, sample, stores } = data;

  let summaryText = `${summary.total} stores parsed · ${summary.geocoded} geocoded · ${summary.flagged} flagged · ${summary.sampleSize} in QA sample`;
  if (sessionInFileDuplicates > 0) {
    summaryText += ` · ${sessionInFileDuplicates} in-file duplicate${sessionInFileDuplicates !== 1 ? "s" : ""} dropped`;
  }
  document.getElementById("qa-summary-text").textContent = summaryText;

  // Warn clearly when nearly all stores failed geocoding — almost always a missing Mapbox token.
  const geocodeFailedCount = flagged.filter((s) => s.flags && s.flags.some((f) => f.code === "geocode_failed")).length;
  const qaWarn = document.getElementById("qa-geocode-warn");
  if (qaWarn) {
    if (geocodeFailedCount > 0 && geocodeFailedCount >= summary.total * 0.5) {
      qaWarn.textContent = `⚠️ ${geocodeFailedCount} stores could not be geocoded — likely a missing or rate-limited Mapbox token. Add MAPBOX_ACCESS_TOKEN to your .env (local) or Vercel environment variables, then re-upload.`;
      qaWarn.hidden = false;
    } else {
      qaWarn.hidden = true;
    }
  }

  // Backfill any banner offers that came back empty from a stray file-detected promo.
  if (detectedOffer) {
    sessionBanners.forEach((b) => {
      if (!b.offer) b.offer = detectedOffer;
      if (!b.mappedRetailer) b.mappedRetailer = sessionRetailerLabel || "";
    });
  }

  renderBannersPanel();

  // Update badges
  document.getElementById("badge-flagged").textContent = flagged.length;
  document.getElementById("badge-sample").textContent = sample.length;
  document.getElementById("badge-all").textContent = stores.length;
  document.getElementById("all-count").textContent = `${stores.length} stores`;

  buildFlaggedTable(flagged);
  buildSampleTable(sample);
  buildAllTable(stores);
}

// ── Banners panel ──

function renderBannersPanel() {
  const box = document.getElementById("banners-box");
  const list = document.getElementById("banners-list");
  const help = document.getElementById("banners-help");
  if (!box || !list) return;

  list.innerHTML = "";

  if (!sessionBanners || sessionBanners.length === 0) {
    box.hidden = true;
    return;
  }

  box.hidden = false;
  if (help) {
    if (sessionBanners.length === 1) {
      help.textContent =
        sessionBanners[0].logoUrl
          ? "Map parsed banner to retailer + brand, then review offer."
          : "Map parsed banner to retailer + brand, then upload logo and offer.";
    } else {
      help.textContent =
        `${sessionBanners.length} parsed banners detected. Map each one to a retailer and brand, then set logo + offer.`;
    }
  }

  sessionBanners.forEach((b, i) => {
    const row = document.createElement("div");
    row.className = "banner-row";
    row.innerHTML = `
      <div class="banner-row__head">
        <div class="banner-row__parsedlabel">Parsed banner</div>
        <div class="banner-row__name">${esc(b.displayName || b.sourceName || b.name)}</div>
        <div class="banner-row__count">${b.count} store${b.count !== 1 ? "s" : ""}</div>
      </div>
      <div class="banner-row__logoslot">
        <div class="banner-row__logo" id="banner-logo-preview-${i}">
          ${b.logoUrl
            ? `<img src="${esc(b.logoUrl)}" alt="${esc(b.displayName || b.sourceName || b.name)} logo" />`
            : `<span style="font-size:11px;color:#9aa6b2">No logo</span>`}
        </div>
        <label class="btn btn-outline banner-row__upload">
          ${b.logoUrl ? "Replace" : "Upload"}
          <input type="file" accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml,application/pdf,.pdf" data-banner-idx="${i}" />
        </label>
        <button type="button" class="btn btn-outline banner-row__copy-all" data-banner-copy-idx="${i}" ${b.logoUrl && sessionBanners.length > 1 ? '' : 'hidden'}>
          Apply to all
        </button>
      </div>
      <div class="banner-row__offerwrap">
        <label for="banner-retailer-${i}">Map to retailer</label>
        <input
          id="banner-retailer-${i}"
          class="banner-row__nameinput"
          type="text"
          data-banner-retailer-idx="${i}"
          placeholder="Retailer to save under"
          value="${esc(b.mappedRetailer || sessionRetailerLabel || "")}"
        />
        <label for="banner-name-${i}">Map to brand name</label>
        <input
          id="banner-name-${i}"
          class="banner-row__nameinput"
          type="text"
          data-banner-name-idx="${i}"
          placeholder="Brand name to save in database"
          value="${esc(b.name || b.sourceName || "")}"
        />
        <small class="banner-row__maphint">Stores parsed as "${esc(b.displayName || b.sourceName || b.name)}" will be saved under this brand name.</small>
        <label for="banner-offer-${i}">Offer text</label>
        <textarea
          id="banner-offer-${i}"
          class="banner-row__offer"
          rows="2"
          data-banner-offer-idx="${i}"
          placeholder="e.g. Free any-size coffee for first responders"
        >${esc(b.offer || "")}</textarea>
      </div>
    `;
    list.appendChild(row);
  });

  list.querySelectorAll('input[type="file"][data-banner-idx]').forEach((input) => {
    input.addEventListener("change", async () => {
      const idx = parseInt(input.dataset.bannerIdx);
      let file = input.files && input.files[0];
      if (!file) return;
      const preview = document.getElementById(`banner-logo-preview-${idx}`);
      if (preview) preview.innerHTML = `<span class="banner-row__busy">Uploading…</span>`;

      try {
        file = await convertPdfToImageFile(file);
        const fd = new FormData();
        fd.append("logo", file);
        const res = await fetch("/api/banner-logo", { method: "POST", body: fd });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Upload failed");
        sessionBanners[idx].logoUrl = data.logoUrl;
        if (preview) {
          preview.innerHTML = `<img src="${esc(data.logoUrl)}" alt="${esc(sessionBanners[idx].name)} logo" />`;
        }
        const lbl = input.parentElement;
        if (lbl) lbl.firstChild.textContent = "Replace";
        if (sessionBanners.length > 1) {
          const copyBtn = list.querySelector(`[data-banner-copy-idx="${idx}"]`);
          if (copyBtn) copyBtn.hidden = false;
        }
      } catch (err) {
        if (preview) {
          preview.innerHTML = `<span style="font-size:11px;color:#c0392b">Upload failed</span>`;
        }
        alert(err.message || "Failed to upload logo");
      } finally {
        input.value = "";
      }
    });
  });

  list.querySelectorAll('input[data-banner-name-idx]').forEach((inp) => {
    inp.addEventListener("input", () => {
      const idx = parseInt(inp.dataset.bannerNameIdx);
      if (!sessionBanners[idx]) return;
      const mapped = inp.value.trim();
      sessionBanners[idx].name = mapped || sessionBanners[idx].sourceName || sessionBanners[idx].name;
    });
  });

  list.querySelectorAll('input[data-banner-retailer-idx]').forEach((inp) => {
    inp.addEventListener("input", () => {
      const idx = parseInt(inp.dataset.bannerRetailerIdx);
      if (!sessionBanners[idx]) return;
      sessionBanners[idx].mappedRetailer = inp.value.trim();
    });
  });

  // Mirror per-banner offer edits into sessionBanners as the user types.
  list.querySelectorAll('textarea[data-banner-offer-idx]').forEach((ta) => {
    ta.addEventListener("input", () => {
      const idx = parseInt(ta.dataset.bannerOfferIdx);
      if (sessionBanners[idx]) sessionBanners[idx].offer = ta.value;
    });
  });

  // "Apply to all" — copy this banner's logo to every other banner slot.
  list.querySelectorAll('[data-banner-copy-idx]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = parseInt(btn.dataset.bannerCopyIdx);
      const logoUrl = sessionBanners[idx]?.logoUrl;
      if (!logoUrl) return;
      applyLogoToAllBanners(logoUrl, list);
    });
  });

  // Global "Auto-fill all with one logo" — upload once, stamp every banner.
  const fillAllInput = document.getElementById("banners-fill-all-input");
  const fillAllText = document.getElementById("banners-fill-all-text");
  if (fillAllInput) {
    fillAllInput.onchange = async () => {
      let file = fillAllInput.files?.[0];
      if (!file) return;
      if (fillAllText) fillAllText.textContent = "Uploading…";
      try {
        file = await convertPdfToImageFile(file);
        const fd = new FormData();
        fd.append("logo", file);
        const res = await fetch("/api/banner-logo", { method: "POST", body: fd });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Upload failed");
        applyLogoToAllBanners(data.logoUrl, list);
        if (fillAllText) fillAllText.textContent = "Auto-fill all ✓";
      } catch (err) {
        alert(err.message || "Failed to upload logo");
        if (fillAllText) fillAllText.textContent = "Auto-fill all with one logo";
      } finally {
        fillAllInput.value = "";
      }
    };
  }

  // Bulk brand-name bar — only show when there are multiple banners.
  const bulkBar = document.getElementById("banners-bulk-bar");
  const bulkInput = document.getElementById("banners-bulk-name");
  const bulkApply = document.getElementById("banners-bulk-apply");
  if (bulkBar) bulkBar.hidden = sessionBanners.length < 2;

  if (bulkApply && bulkInput) {
    const applyBulkName = () => {
      const name = bulkInput.value.trim();
      if (!name) return;
      sessionBanners.forEach((b, i) => {
        b.name = name;
        const inp = list.querySelector(`input[data-banner-name-idx="${i}"]`);
        if (inp) inp.value = name;
      });
      bulkApply.textContent = "Applied ✓";
      setTimeout(() => { bulkApply.textContent = "Apply to all"; }, 1800);
    };
    bulkApply.onclick = applyBulkName;
    bulkInput.onkeydown = (e) => { if (e.key === "Enter") applyBulkName(); };
  }
}

function applyLogoToAllBanners(logoUrl, list) {
  sessionBanners.forEach((b, i) => {
    b.logoUrl = logoUrl;
    const preview = document.getElementById(`banner-logo-preview-${i}`);
    if (preview) preview.innerHTML = `<img src="${esc(logoUrl)}" alt="${esc(b.name)} logo" />`;
    const uploadLbl = list.querySelector(`input[data-banner-idx="${i}"]`)?.parentElement;
    if (uploadLbl?.firstChild) uploadLbl.firstChild.textContent = "Replace";
    const copyBtn = list.querySelector(`[data-banner-copy-idx="${i}"]`);
    if (copyBtn) copyBtn.hidden = false;
  });
}

// ── Flagged table ──

function buildFlaggedTable(flagged) {
  const tbody = document.getElementById("flagged-tbody");
  const table = document.getElementById("flagged-table");
  const empty = document.getElementById("flagged-empty");

  tbody.innerHTML = "";

  if (flagged.length === 0) {
    empty.hidden = false;
    table.hidden = true;
    return;
  }

  empty.hidden = true;
  table.hidden = false;

  flagged.forEach((store, i) => {
    const idx = allStores.indexOf(store);
    const flags = store.flags || [];
    const flagChips = flags.map((f) => `<span class="flag-chip ${f.code}">${f.message}</span>`).join(" ");
    const coords = store.lat ? `${store.lat.toFixed(4)}, ${store.lon.toFixed(4)}` : "—";

    const tr = document.createElement("tr");
    tr.classList.add("flagged-row");
    tr.dataset.storeIdx = idx;

    tr.innerHTML = `
      <td><input type="checkbox" class="store-cb" data-idx="${idx}" checked /></td>
      <td>${esc(store.subBrand || store.brand || "—")}</td>
      <td>${esc(store.name)}</td>
      <td>
        <input class="address-input" data-idx="${idx}" value="${esc(store.address || "")}" placeholder="Enter full address…" />
      </td>
      <td>${flagChips}</td>
      <td style="font-size:12px;color:#5a6a7a">${coords}</td>
      <td>
        <button class="btn btn-outline" style="padding:5px 10px;font-size:12px" onclick="removeStore(${idx},this)">Remove</button>
      </td>
    `;

    tbody.appendChild(tr);
  });
}

// ── Sample table ──

function buildSampleTable(sample) {
  const tbody = document.getElementById("sample-tbody");
  tbody.innerHTML = "";

  sample.forEach((store, i) => {
    const conf = store.geocodeConfidence || 0;
    const confClass = conf >= 0.7 ? "conf-high" : conf >= 0.4 ? "conf-medium" : "conf-low";
    const confPct = `${(conf * 100).toFixed(0)}%`;

    const mapsUrl = store.lat
      ? `https://www.google.com/maps?q=${store.lat},${store.lon}`
      : `https://www.google.com/maps/search/${encodeURIComponent(store.address)}`;

    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td style="font-size:18px">
        <a href="${mapsUrl}" target="_blank" title="Open in Google Maps" style="text-decoration:none">🗺️</a>
      </td>
      <td>${esc(store.name)}</td>
      <td style="font-size:12px">${esc(store.address || "—")}</td>
      <td style="font-size:12px;color:#5a6a7a">${esc(store.geocodedAddress || "—")}</td>
      <td>
        <div class="conf-bar">
          <span class="conf-dot ${confClass}"></span>
          ${confPct}
        </div>
      </td>
      <td>${store.state || "—"}</td>
    `;
    tbody.appendChild(tr);
  });
}

// ── All stores table ──

function buildAllTable(stores) {
  const tbody = document.getElementById("all-tbody");
  tbody.innerHTML = "";

  stores.forEach((store, i) => {
    const conf = store.geocodeConfidence || 0;
    const confClass = conf >= 0.7 ? "conf-high" : conf >= 0.4 ? "conf-medium" : "conf-low";
    const hasFlagss = store.flags && store.flags.length > 0;
    const status = !store.lat
      ? `<span class="flag-chip geocode_failed">No coords</span>`
      : hasFlagss
      ? `<span class="flag-chip low_confidence">Flagged</span>`
      : `<span style="color:#5dc000;font-weight:600">✓ OK</span>`;

    const tr = document.createElement("tr");
    tr.dataset.idx = i;
    tr.innerHTML = `
      <td><input type="checkbox" class="store-cb" data-idx="${i}" checked /></td>
      <td>${esc(store.subBrand || store.brand || "—")}</td>
      <td>${esc(store.name)}</td>
      <td style="font-size:12px">${esc(store.address || "—")}</td>
      <td>${store.state || "—"}</td>
      <td>
        <div class="conf-bar">
          <span class="conf-dot ${confClass}"></span>
          ${(conf * 100).toFixed(0)}%
        </div>
      </td>
      <td>${status}</td>
    `;
    tbody.appendChild(tr);
  });
}

// ─────────────────────────────────────────────────────
// Remove a store from the batch
// ─────────────────────────────────────────────────────

window.removeStore = function (idx, btn) {
  if (removedIndices.has(idx)) {
    removedIndices.delete(idx);
    btn.textContent = "Remove";
    btn.closest("tr").classList.remove("removed-row");
  } else {
    removedIndices.add(idx);
    btn.textContent = "Undo";
    btn.closest("tr").classList.add("removed-row");
  }
};

// ─────────────────────────────────────────────────────
// Tabs
// ─────────────────────────────────────────────────────

document.querySelectorAll(".tab").forEach((tab) => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach((t) => t.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
    tab.classList.add("active");
    document.getElementById(`tab-${tab.dataset.tab}`).classList.add("active");
  });
});

// ─────────────────────────────────────────────────────
// All-stores search filter
// ─────────────────────────────────────────────────────

document.getElementById("all-search").addEventListener("input", (e) => {
  const q = e.target.value.toLowerCase();
  document.querySelectorAll("#all-tbody tr").forEach((tr) => {
    const text = tr.textContent.toLowerCase();
    tr.style.display = text.includes(q) ? "" : "none";
  });
});

// ─────────────────────────────────────────────────────
// Select-all checkbox
// ─────────────────────────────────────────────────────

document.getElementById("select-all-cb").addEventListener("change", (e) => {
  document.querySelectorAll("#all-tbody .store-cb").forEach((cb) => {
    cb.checked = e.target.checked;
  });
});

// ─────────────────────────────────────────────────────
// Deselect all flagged
// ─────────────────────────────────────────────────────

document.getElementById("btn-deselect-flagged").addEventListener("click", () => {
  flaggedStores.forEach((store) => {
    const idx = allStores.indexOf(store);
    removedIndices.add(idx);
    // Uncheck in all-table
    const cb = document.querySelector(`#all-tbody .store-cb[data-idx="${idx}"]`);
    if (cb) cb.checked = false;
    // Mark row removed in flagged table
    const flaggedCb = document.querySelector(`#flagged-tbody .store-cb[data-idx="${idx}"]`);
    if (flaggedCb) {
      flaggedCb.checked = false;
      const tr = flaggedCb.closest("tr");
      tr.classList.add("removed-row");
      const btn = tr.querySelector("button");
      if (btn) btn.textContent = "Undo";
    }
  });
});

// ─────────────────────────────────────────────────────
// Confirm & save
// ─────────────────────────────────────────────────────

function normalizeAddress(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[\.,]/g, "")
    .replace(/(\d{5})-\d{4}\b/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

async function confirmStores() {
  // Collect stores from all-table checkboxes
  const checkedStores = [];
  document.querySelectorAll("#all-tbody .store-cb:checked").forEach((cb) => {
    const idx = parseInt(cb.dataset.idx);
    if (!removedIndices.has(idx) && allStores[idx]) {
      checkedStores.push(allStores[idx]);
    }
  });

  // Apply any address edits from flagged table
  document.querySelectorAll("#flagged-tbody .address-input").forEach((input) => {
    const idx = parseInt(input.dataset.idx);
    const store = allStores[idx];
    if (store) store.address = input.value.trim();
  });

  if (checkedStores.length === 0) {
    alert("No stores selected. Please keep at least one store checked.");
    return;
  }

  const defaultRetailerLabel =
    sessionRetailerLabel ||
    brandInputEl.value.trim();

  // If no banners were detected (legacy single-banner case), synthesize one whose
  // name matches the retailer so the RPC has a valid target for every store.
  let banners =
    sessionBanners && sessionBanners.length > 0
      ? sessionBanners.map((b) => ({
          name: (b.name || b.sourceName || "").trim(),
          sourceName: b.sourceName || b.name,
          mappedRetailer: (b.mappedRetailer || defaultRetailerLabel || "").trim(),
          displayName: b.displayName || b.name,
          logoUrl: b.logoUrl || null,
          offer: (b.offer || "").trim(),
        }))
      : [
          {
            name: defaultRetailerLabel,
            sourceName: defaultRetailerLabel,
            mappedRetailer: defaultRetailerLabel,
            displayName: defaultRetailerLabel,
            logoUrl: checkedStores.find((s) => s.logoUrl)?.logoUrl || null,
            offer: "",
          },
        ];

  for (const b of banners) {
    if (!b.mappedRetailer) {
      alert(`Please map retailer for parsed banner "${b.displayName || b.sourceName || b.name}".`);
      return;
    }
    if (!b.name) {
      alert(`Please map brand name for parsed banner "${b.displayName || b.sourceName || b.name}".`);
      return;
    }
  }

  // Stamp each store with its banner's logo + offer for legacy/local-file consumers.
  const bannerBySourceName = new Map(
    banners.map((b) => [((b.sourceName || b.name) || "").toLowerCase(), b])
  );
  const bannerByName = new Map(
    banners.map((b) => [((b.name || "") || "").toLowerCase(), b])
  );
  checkedStores.forEach((s) => {
    const k = (s.subBrand || s.brand || defaultRetailerLabel || "").toLowerCase();
    const matched = bannerBySourceName.get(k) || bannerByName.get(k);
    if (!s.__sourceBanner) {
      s.__sourceBanner = (s.subBrand || s.brand || "").trim();
    }
    if (matched) {
      if (matched.name) {
        s.subBrand = matched.name;
        s.brand = matched.name;
      }
      if (matched.mappedRetailer) {
        s.retailer = matched.mappedRetailer;
      }
      if (matched.logoUrl) s.logoUrl = matched.logoUrl;
      if (matched.offer) s.offer = matched.offer;
    }
  });

  const groupedByRetailer = new Map();
  const bannersByRetailer = new Map();
  checkedStores.forEach((s) => {
    const sourceKey = (s.__sourceBanner || s.subBrand || s.brand || "").toLowerCase();
    const matchedBanner = bannerBySourceName.get(sourceKey) || bannerByName.get(sourceKey);
    const mappedRetailer = (
      (matchedBanner && matchedBanner.mappedRetailer) ||
      s.retailer ||
      defaultRetailerLabel
    ).trim();
    const mappedBrand = (
      (matchedBanner && matchedBanner.name) ||
      s.subBrand ||
      s.brand ||
      "Unknown"
    ).trim();

    if (!groupedByRetailer.has(mappedRetailer)) groupedByRetailer.set(mappedRetailer, []);
    groupedByRetailer.get(mappedRetailer).push({
      ...s,
      retailer: mappedRetailer,
      subBrand: mappedBrand,
      brand: mappedBrand,
    });

    const key = `${mappedRetailer.toLowerCase()}\u0001${mappedBrand.toLowerCase()}`;
    if (!bannersByRetailer.has(key)) {
      bannersByRetailer.set(key, {
        retailer: mappedRetailer,
        name: mappedBrand,
        displayName: mappedBrand,
        logoUrl: matchedBanner?.logoUrl || s.logoUrl || null,
        offer: (matchedBanner?.offer || s.offer || "").trim(),
      });
    }
  });

  if (groupedByRetailer.size === 0) {
    alert("No mapped retailers found. Please map at least one banner.");
    return;
  }

  // Deduplicate mapped payload before hitting the API: same retailer + brand + normalized address.
  const seenMapped = new Set();
  let droppedMappedDuplicates = 0;
  for (const [retailerKey, rows] of groupedByRetailer.entries()) {
    const kept = [];
    for (const s of rows) {
      const key = [
        String(retailerKey || "").toLowerCase(),
        String(s.subBrand || s.brand || "").toLowerCase(),
        normalizeAddress(s.address || ""),
      ].join("\u0001");
      if (!normalizeAddress(s.address || "") || seenMapped.has(key)) {
        droppedMappedDuplicates += 1;
        continue;
      }
      seenMapped.add(key);
      kept.push(s);
    }
    groupedByRetailer.set(retailerKey, kept);
  }

  const CONFIRM_CHUNK = 200;
  let totalAdded = 0;
  let totalSkipped = 0;
  let lastTotal = 0;

  try {
    let persistedTo = "supabase";
    for (const [retailerLabel, storesForRetailer] of groupedByRetailer.entries()) {
      if (!retailerLabel) {
        throw new Error("Every mapped banner must have a retailer.");
      }
      let batchId = null;
      const retailerBanners = Array.from(bannersByRetailer.values())
        .filter((b) => b.retailer === retailerLabel)
        .map((b) => ({
          name: b.name,
          displayName: b.displayName || b.name,
          logoUrl: b.logoUrl || null,
          offer: (b.offer || "").trim(),
        }));

      for (let i = 0; i < storesForRetailer.length; i += CONFIRM_CHUNK) {
        const chunk = storesForRetailer.slice(i, i + CONFIRM_CHUNK);
        const res = await fetch("/api/stores/confirm", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            stores: chunk,
            retailerLabel,
            banners: retailerBanners,
            brandLabel: retailerLabel,
            batchId,
            source: chunk[0]?.source || null,
          }),
        });

        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || res.statusText || "Server error");
        }
        if (data.persistedTo) persistedTo = data.persistedTo;
        batchId = data.batchId || batchId;
        totalAdded += data.added ?? 0;
        totalSkipped += data.skipped ?? 0;
        lastTotal = data.total ?? lastTotal;
      }
    }

    document.getElementById("done-title").textContent = `${totalAdded} Stores Added!`;
    let sub = `Successfully added ${totalAdded} store${totalAdded !== 1 ? "s" : ""} to the map.`;
    if (totalSkipped > 0) {
      sub += ` ${totalSkipped} duplicate${totalSkipped !== 1 ? "s were" : " was"} skipped (already in the database).`;
    }
    if (droppedMappedDuplicates > 0) {
      sub += ` ${droppedMappedDuplicates} duplicate mapped row${droppedMappedDuplicates !== 1 ? "s were" : " was"} dropped before save.`;
    }
    sub += ` Total stores: ${lastTotal}.`;
    if (persistedTo === "local") {
      sub +=
        " Data was saved on the server only (not Supabase). Add SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to your environment and redeploy.";
    }
    document.getElementById("done-subtitle").textContent = sub;

    goToStep(4);
  } catch (e) {
    alert(e.message || "Failed to save stores. Please try again.");
  }
}

document.getElementById("btn-confirm").addEventListener("click", confirmStores);
document.getElementById("btn-confirm-2").addEventListener("click", confirmStores);

// ─────────────────────────────────────────────────────
// Navigation
// ─────────────────────────────────────────────────────

document.getElementById("btn-back-upload").addEventListener("click", () => goToStep(1));

document.getElementById("btn-ingest-another").addEventListener("click", () => {
  sessionId = null;
  allStores = [];
  flaggedStores = [];
  sampleStores = [];
  removedIndices.clear();

  sessionRetailerLabel = "";
  sessionRetailerKnown = false;
  sessionInFileDuplicates = 0;
  sessionDuplicateNorms = new Set();
  sessionBanners = [];
  const bannersBox = document.getElementById("banners-box");
  if (bannersBox) bannersBox.hidden = true;

  // Reset form
  uploadForm.reset();
  fileInput.value = "";
  if (logoFileEl) logoFileEl.value = "";
  if (logoPreviewWrap) logoPreviewWrap.hidden = true;
  if (logoPreviewImg) logoPreviewImg.removeAttribute("src");
  dropZone.classList.remove("has-file");
  dropZone.hidden = false;
  filePreview.hidden = true;
  uploadError.hidden = true;

  goToStep(1);
});

// ─────────────────────────────────────────────────────
// Historical uploads workspace
// ─────────────────────────────────────────────────────

const historyRefreshBtn = document.getElementById("history-refresh-btn");
const historySearchInput = document.getElementById("history-search");
const historyTableBody = document.getElementById("history-tbody");
const historyEmpty = document.getElementById("history-empty");
const historyError = document.getElementById("history-error");
const historyNotice = document.getElementById("history-notice");
const historyDetail = document.getElementById("history-detail");
const historyDetailTitle = document.getElementById("history-detail-title");
const historyDetailSubtitle = document.getElementById("history-detail-subtitle");
const historyBannersList = document.getElementById("history-banners-list");
const historyStoresBody = document.getElementById("history-stores-tbody");
const historyStoreSearch = document.getElementById("history-store-search");

function showHistoryError(msg) {
  if (!historyError) return;
  if (historyNotice) {
    historyNotice.hidden = true;
    historyNotice.textContent = "";
    historyNotice.classList.add("alert-success");
    historyNotice.classList.remove("alert-info");
  }
  historyError.textContent = msg;
  historyError.hidden = false;
}

function clearHistoryError() {
  if (!historyError) return;
  historyError.hidden = true;
  historyError.textContent = "";
}

function clearHistoryNotice() {
  if (!historyNotice) return;
  historyNotice.hidden = true;
  historyNotice.textContent = "";
  historyNotice.classList.add("alert-success");
  historyNotice.classList.remove("alert-info");
}

/** variant: "success" (default) or "info" for in-progress / neutral messages */
function showHistoryNotice(msg, variant = "success") {
  clearHistoryError();
  clearHistoryNotice();
  if (!historyNotice) return;
  historyNotice.classList.toggle("alert-success", variant === "success");
  historyNotice.classList.toggle("alert-info", variant === "info");
  historyNotice.textContent = msg;
  historyNotice.hidden = false;
}

function fmtDate(iso) {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString();
}

async function loadUploadHistory() {
  clearHistoryError();
  clearHistoryNotice();
  const res = await fetch("/api/uploads/history?limit=80");
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Failed to load history");
  uploadHistory = Array.isArray(data.uploads) ? data.uploads : [];
  renderUploadHistoryList();
}

function renderUploadHistoryList() {
  if (!historyTableBody) return;
  historyTableBody.innerHTML = "";
  const q = (historySearchInput?.value || "").toLowerCase().trim();
  let rows = uploadHistory.filter((u) => {
    if (!q) return true;
    return (
      String(u.retailer || "").toLowerCase().includes(q) ||
      String(u.source || "").toLowerCase().includes(q)
    );
  });
  rows = [...rows];
  if (historySortByGaps) {
    rows.sort((a, b) => {
      const diff = (b.addressGapsTotal || 0) - (a.addressGapsTotal || 0);
      if (diff !== 0) return diff;
      return String(b.uploadedAt || "").localeCompare(String(a.uploadedAt || ""));
    });
  } else {
    rows.sort((a, b) => String(b.uploadedAt || "").localeCompare(String(a.uploadedAt || "")));
  }

  if (historyEmpty) historyEmpty.hidden = rows.length > 0;

  rows.forEach((u) => {
    const tr = document.createElement("tr");
    const gaps = `${u.missingState ?? 0} / ${u.missingZip ?? 0} / ${u.missingCity ?? 0}`;
    tr.innerHTML = `
      <td>${esc(fmtDate(u.uploadedAt))}</td>
      <td>${esc(u.retailer || "Unknown")}</td>
      <td>${esc(u.source || "manual")}</td>
      <td>${u.storeCount || 0} stores</td>
      <td title="Missing state / ZIP / city counts" style="font-variant-numeric:tabular-nums">${esc(gaps)}</td>
      <td class="history-row-actions">
        <button type="button" class="btn btn-outline" data-history-open="${esc(u.batchId)}" style="padding:6px 10px;font-size:12px">Open</button>
        <button type="button" class="btn btn-outline history-btn-delete" data-history-delete="${esc(u.batchId)}" style="padding:6px 10px;font-size:12px">Delete</button>
      </td>
    `;
    historyTableBody.appendChild(tr);
  });
}

function updateHistoryToolbarState() {
  const geoBtn = document.getElementById("history-geocode-gaps-btn");
  if (!geoBtn) return;
  const open = Boolean(currentHistoryBatch && currentHistoryBatch.batchId);
  geoBtn.disabled = !open;
  geoBtn.title = open
    ? "Run Mapbox for rows in this upload that are missing coordinates or city/state/ZIP (uses server MAPBOX_ACCESS_TOKEN)."
    : "Open an upload first, then run geocode gaps for that upload.";
}

async function openHistoryBatch(batchId) {
  clearHistoryError();
  clearHistoryNotice();
  if (historyStoreSearch) historyStoreSearch.value = "";
  const res = await fetch(`/api/uploads/history/${encodeURIComponent(batchId)}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Failed to load upload batch");
  currentHistoryBatch = data;
  renderHistoryDetail();
  const storesWrap = document.querySelector(".history-stores-wrap");
  if (storesWrap) storesWrap.scrollLeft = 0;
}

async function refreshCurrentHistoryBatch() {
  if (!currentHistoryBatch || !currentHistoryBatch.batchId) return;
  await openHistoryBatch(currentHistoryBatch.batchId);
}

function renderHistoryDetail() {
  if (!historyDetail || !currentHistoryBatch) return;
  historyDetail.hidden = false;
  if (historyDetailTitle) {
    historyDetailTitle.textContent = `${currentHistoryBatch.retailer || "Unknown"} · ${fmtDate(currentHistoryBatch.uploadedAt)}`;
  }
  if (historyDetailSubtitle) {
    historyDetailSubtitle.textContent =
      `${currentHistoryBatch.storeCount || 0} stores · ${currentHistoryBatch.source || "manual source"}`;
  }
  const retailerInput = document.getElementById("history-retailer-input");
  if (retailerInput) retailerInput.value = currentHistoryBatch.retailer || "";
  renderHistoryBanners();
  renderHistoryStores();
  updateHistoryToolbarState();
}

function buildMapPreviewScale(insetPct) {
  const inset = Number(insetPct) || 0;
  const scale = 1 - inset / 100;
  return Math.max(0.55, Math.min(1, scale));
}

function applyBannerPreviewStyles(container) {
  const fitEl = container.querySelector('[data-logo-fit]');
  const insetEl = container.querySelector('[data-logo-inset]');
  const bgEl = container.querySelector('[data-logo-bg]');
  const pin = container.querySelector(".map-logo-preview__pin");
  if (!pin) return;
  const fit = fitEl ? fitEl.value : "contain";
  const inset = insetEl ? Number(insetEl.value || 0) : 0;
  const bg = bgEl ? bgEl.value : "#ffffff";
  pin.style.setProperty("--preview-fit", fit === "cover" ? "cover" : "contain");
  pin.style.setProperty("--preview-scale", String(buildMapPreviewScale(inset)));
  pin.style.setProperty("--preview-bg", bg || "#ffffff");
}

function renderHistoryBanners() {
  if (!historyBannersList) return;
  historyBannersList.innerHTML = "";
  const banners = Array.isArray(currentHistoryBatch.banners) ? currentHistoryBatch.banners : [];
  if (banners.length === 0) {
    historyBannersList.innerHTML = '<p class="subtext">No banners found for this upload.</p>';
    return;
  }

  // Detect banners that share the same display name — suggest merging them.
  const nameCounts = new Map();
  banners.forEach((b) => {
    const key = (b.displayName || b.name || "").toLowerCase().trim();
    if (key) nameCounts.set(key, (nameCounts.get(key) || 0) + 1);
  });
  const dupeNames = [...nameCounts.entries()].filter(([, n]) => n > 1).map(([k]) => k);
  if (dupeNames.length > 0) {
    const mergeNotice = document.createElement("div");
    mergeNotice.className = "alert alert-info";
    mergeNotice.style.marginBottom = "12px";
    mergeNotice.innerHTML = `<strong>Duplicate banner names detected:</strong> "${esc(dupeNames.join('", "'))}" — these can be merged into one banner.
      <button type="button" class="btn btn-primary" id="history-merge-dupes-btn" style="margin-left:8px;padding:4px 10px;font-size:12px">Merge duplicates</button>`;
    historyBannersList.appendChild(mergeNotice);
  }

  banners.forEach((b, idx) => {
    const row = document.createElement("div");
    row.className = "banner-row history-banner-row";
    row.dataset.brandId = b.brandId || "";
    row.dataset.bannerName = b.name || "";
    row.innerHTML = `
      <div class="banner-row__head">
        <div class="banner-row__parsedlabel">Store name</div>
        <input class="banner-row__nameinput" data-banner-display type="text" value="${esc(b.displayName || b.name || "")}" />
        <div class="banner-row__count">${b.storeCount || 0} store${(b.storeCount || 0) === 1 ? "" : "s"}</div>
      </div>
      <div class="banner-row__logoslot">
        <div class="banner-row__logo">
          ${b.logoUrl ? `<img src="${esc(b.logoUrl)}" alt="${esc(b.displayName || b.name || "logo")}" data-logo-preview />` : `<span style="font-size:11px;color:#9aa6b2">No logo</span>`}
        </div>
        <label class="btn btn-outline banner-row__upload">
          Upload
          <input type="file" accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml,application/pdf,.pdf" data-banner-file />
        </label>
      </div>
      <div class="banner-row__offerwrap">
        <label>Offer text</label>
        <textarea class="banner-row__offer" rows="2" data-banner-offer>${esc(b.offer || "")}</textarea>
        <div class="map-logo-preview">
          <div class="map-logo-preview__pin">
            <div class="map-pin map-pin--brand" aria-hidden="true">
              <span class="map-pin-brand-ring">
                ${b.logoUrl ? `<img class="map-pin-brand-img" src="${esc(b.logoUrl)}" alt="" data-pin-preview-img />` : `<img class="map-pin-brand-img" alt="" data-pin-preview-img style="display:none" />`}
              </span>
            </div>
          </div>
          <div style="flex:1">
            <div class="logo-preview-controls">
              <label>Fit
                <select data-logo-fit>
                  <option value="contain" selected>Contain</option>
                  <option value="cover">Cover</option>
                </select>
              </label>
              <label>Inset (%)
                <input type="number" min="0" max="45" step="1" value="0" data-logo-inset />
              </label>
              <label class="full">Background
                <input type="color" value="#ffffff" data-logo-bg />
              </label>
            </div>
            <div class="history-store-actions" style="margin-top:8px">
              <button type="button" class="btn btn-outline" data-banner-reprocess style="padding:6px 10px;font-size:12px">Reprocess Logo</button>
              <button type="button" class="btn btn-primary" data-banner-save style="padding:6px 10px;font-size:12px">Save Banner</button>
            </div>
            <div class="history-save-note">Reprocess bakes fit/inset/background into a new logo image.</div>
          </div>
        </div>
      </div>
    `;
    historyBannersList.appendChild(row);

    row.querySelectorAll("[data-logo-fit], [data-logo-inset], [data-logo-bg]").forEach((el) => {
      el.addEventListener("input", () => applyBannerPreviewStyles(row));
      el.addEventListener("change", () => applyBannerPreviewStyles(row));
    });
    applyBannerPreviewStyles(row);
  });
}

function renderHistoryStores() {
  const tbody = document.getElementById("history-stores-tbody");
  if (!tbody) return;
  tbody.innerHTML = "";
  const stores = Array.isArray(currentHistoryBatch.stores) ? currentHistoryBatch.stores : [];
  const q = (historyStoreSearch?.value || "").toLowerCase().trim();
  if (stores.length === 0) {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td colspan="7" class="history-stores-empty-hint">No store rows returned for this upload. Try Refresh or re-open the batch.</td>`;
    tbody.appendChild(tr);
    return;
  }
  const filtered = stores.filter((s) => {
    if (!q) return true;
    const text = `${s.name || ""} ${s.siteLabel || ""} ${s.address || ""} ${s.city || ""} ${s.state || ""} ${s.zip || ""}`.toLowerCase();
    return text.includes(q);
  });
  if (filtered.length === 0) {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td colspan="7" class="history-stores-empty-hint">No stores match this filter. <button type="button" class="btn btn-outline" data-history-clear-store-filter style="padding:4px 10px;font-size:12px">Clear filter</button></td>`;
    tbody.appendChild(tr);
    return;
  }
  filtered.forEach((s) => {
    const tr = document.createElement("tr");
    tr.dataset.storeId = s.id;
    tr.innerHTML = `
      <td><input class="address-input" data-store-name value="${esc(s.name || "")}" /></td>
      <td style="color:#9aa6b2;font-size:12px;white-space:nowrap">${esc(s.siteLabel || "—")}</td>
      <td><input class="address-input" data-store-address value="${esc(s.address || "")}" /></td>
      <td><input class="address-input" data-store-city value="${esc(s.city || "")}" /></td>
      <td><input class="address-input" data-store-state value="${esc(s.state || "")}" /></td>
      <td><input class="address-input" data-store-zip value="${esc(s.zip || "")}" /></td>
      <td class="history-store-row-actions">
        <button type="button" class="btn btn-outline" data-store-save style="padding:6px 10px;font-size:12px">Save</button>
        <button type="button" class="btn btn-outline history-btn-delete" data-store-delete style="padding:6px 10px;font-size:12px">Delete</button>
      </td>
    `;
    tbody.appendChild(tr);
  });
}

async function saveHistoryBanner(row) {
  const batchId = currentHistoryBatch && currentHistoryBatch.batchId;
  if (!batchId) return;
  const brandId = row.dataset.brandId || "";
  const name = row.dataset.bannerName || "";
  const displayName = row.querySelector("[data-banner-display]").value.trim();
  const offer = row.querySelector("[data-banner-offer]").value;
  let logoUrl = null;
  const previewImg = row.querySelector("[data-pin-preview-img]");
  if (previewImg && previewImg.getAttribute("src")) {
    logoUrl = previewImg.getAttribute("src");
  }
  const payload = { brandId, name, displayName, offer };
  if (logoUrl != null) payload.logoUrl = logoUrl;
  const res = await fetch(`/api/uploads/history/${encodeURIComponent(batchId)}/banners`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Failed to save banner");
}

async function uploadOrReprocessBannerLogo(row, mode) {
  const fit = row.querySelector("[data-logo-fit]").value;
  const insetPct = row.querySelector("[data-logo-inset]").value;
  const background = row.querySelector("[data-logo-bg]").value;
  let nextLogoUrl = null;

  if (mode === "upload") {
    const fileInput = row.querySelector("[data-banner-file]");
    let file = fileInput && fileInput.files && fileInput.files[0];
    if (!file) throw new Error("Choose a logo file first");
    file = await convertPdfToImageFile(file);
    const fd = new FormData();
    fd.append("logo", file);
    fd.append("fit", fit);
    fd.append("insetPct", insetPct);
    fd.append("background", background);
    const res = await fetch("/api/banner-logo", { method: "POST", body: fd });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Logo upload failed");
    nextLogoUrl = data.logoUrl;
    fileInput.value = "";
  } else {
    const current = row.querySelector("[data-pin-preview-img]")?.getAttribute("src");
    if (!current) throw new Error("No current logo to reprocess");
    const res = await fetch("/api/banner-logo/reprocess", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ logoUrl: current, fit, insetPct, background }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Logo reprocess failed");
    nextLogoUrl = data.logoUrl;
  }

  if (nextLogoUrl) {
    const pinImg = row.querySelector("[data-pin-preview-img]");
    const cardImg = row.querySelector("[data-logo-preview]");
    if (pinImg) {
      pinImg.src = nextLogoUrl;
      pinImg.style.display = "";
    }
    if (cardImg) cardImg.src = nextLogoUrl;
  }
}

async function saveHistoryStoreRow(tr) {
  const batchId = currentHistoryBatch && currentHistoryBatch.batchId;
  const storeId = tr.dataset.storeId;
  if (!batchId || !storeId) return;
  const payload = {
    name: tr.querySelector("[data-store-name]").value.trim(),
    address: tr.querySelector("[data-store-address]").value.trim(),
    city: tr.querySelector("[data-store-city]").value.trim(),
    state: tr.querySelector("[data-store-state]").value.trim(),
    zip: tr.querySelector("[data-store-zip]").value.trim(),
  };
  const res = await fetch(
    `/api/uploads/history/${encodeURIComponent(batchId)}/stores/${encodeURIComponent(storeId)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Failed to save store");
}

async function deleteHistoryStoreRow(tr) {
  const batchId = currentHistoryBatch && currentHistoryBatch.batchId;
  const storeId = tr.dataset.storeId;
  if (!batchId || !storeId) return;
  const res = await fetch(
    `/api/uploads/history/${encodeURIComponent(batchId)}/stores/${encodeURIComponent(storeId)}`,
    { method: "DELETE" }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Failed to delete store");
  return data;
}

async function saveHistoryRetailer() {
  const batchId = currentHistoryBatch && currentHistoryBatch.batchId;
  const input = document.getElementById("history-retailer-input");
  if (!batchId || !input) return;
  const name = input.value.trim();
  if (!name) throw new Error("Enter a retailer name");
  const res = await fetch(`/api/uploads/history/${encodeURIComponent(batchId)}/retailer`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 409) throw new Error(data.error || "Could not attach this upload to that retailer.");
  if (!res.ok) throw new Error(data.error || "Failed to save retailer");
  if (data.retailer != null && currentHistoryBatch) currentHistoryBatch.retailer = data.retailer;
  if (data.retailerId != null && currentHistoryBatch) currentHistoryBatch.retailerId = data.retailerId;
  await loadUploadHistory();
  await openHistoryBatch(batchId);
}

async function deleteHistoryBatch(batchId) {
  const id = String(batchId || "").trim();
  if (!id) return;
  const meta = uploadHistory.find((u) => u.batchId === id);
  const n = meta && meta.storeCount != null ? meta.storeCount : "all";
  const label = meta && meta.retailer ? `${meta.retailer} (${n} stores)` : `${n} stores`;
  if (
    !confirm(
      `Delete this upload and remove ${label} from the map?\n\nYou can ingest the same file again afterward. This does not delete the retailer or banner settings unless you remove those separately.`
    )
  ) {
    return;
  }
  const res = await fetch(`/api/uploads/history/${encodeURIComponent(id)}`, { method: "DELETE" });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Delete failed");
  if (currentHistoryBatch && currentHistoryBatch.batchId === id) {
    if (historyDetail) historyDetail.hidden = true;
    currentHistoryBatch = null;
    if (historyStoreSearch) historyStoreSearch.value = "";
  }
  await loadUploadHistory();
  updateHistoryToolbarState();
  showHistoryNotice("Upload removed. You can re-ingest the file when ready.");
}

async function runHistoryGeocodeGaps() {
  const batchId = currentHistoryBatch && currentHistoryBatch.batchId;
  if (!batchId) {
    showHistoryError("Open an upload first, then run Geocode gaps for that batch.");
    return;
  }
  if (
    !confirm(
      "Call Mapbox for each store in this upload that is missing coordinates or city/state/ZIP?\n\nThis uses your server MAPBOX_ACCESS_TOKEN and may take a minute on large lists."
    )
  ) {
    return;
  }
  const geoBtn = document.getElementById("history-geocode-gaps-btn");
  const prevLabel = geoBtn ? geoBtn.textContent : "";
  clearHistoryError();
  showHistoryNotice(
    "Geocoding gaps… the server is calling Mapbox for each gap row. Your browser waits until it finishes — large uploads can take several minutes. Keep this tab open.",
    "info"
  );
  if (geoBtn) {
    geoBtn.disabled = true;
    geoBtn.setAttribute("aria-busy", "true");
    geoBtn.textContent = "Geocoding…";
  }
  try {
    const res = await fetch(`/api/uploads/history/${encodeURIComponent(batchId)}/geocode-gaps`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Geocode backfill failed");
    const { updated = 0, skipped = 0, failed = 0, total = 0 } = data;
    await loadUploadHistory();
    await openHistoryBatch(batchId);
    showHistoryNotice(
      `Geocoding finished: ${updated} updated, ${skipped} already complete, ${failed} failed (of ${total} rows in this upload).`
    );
  } finally {
    if (geoBtn) {
      geoBtn.textContent = prevLabel || "Geocode gaps";
      geoBtn.removeAttribute("aria-busy");
    }
    updateHistoryToolbarState();
  }
}

if (historyRefreshBtn) {
  historyRefreshBtn.addEventListener("click", () => {
    loadUploadHistory().catch((err) => showHistoryError(err.message || "Failed to refresh history"));
  });
}

if (historySearchInput) {
  historySearchInput.addEventListener("input", renderUploadHistoryList);
}

if (historyTableBody) {
  historyTableBody.addEventListener("click", (e) => {
    const delBtn = e.target.closest("[data-history-delete]");
    if (delBtn) {
      e.preventDefault();
      const bid = delBtn.getAttribute("data-history-delete");
      deleteHistoryBatch(bid).catch((err) => showHistoryError(err.message || "Failed to delete upload"));
      return;
    }
    const btn = e.target.closest("[data-history-open]");
    if (!btn) return;
    openHistoryBatch(btn.getAttribute("data-history-open")).catch((err) =>
      showHistoryError(err.message || "Failed to open upload")
    );
  });
}

if (historyBannersList) {
  historyBannersList.addEventListener("click", async (e) => {
    // Merge duplicate banners button
    if (e.target.closest("#history-merge-dupes-btn")) {
      const mergeBtn = e.target.closest("#history-merge-dupes-btn");
      const batchId = currentHistoryBatch && currentHistoryBatch.batchId;
      if (!batchId) return;
      mergeBtn.disabled = true;
      mergeBtn.textContent = "Merging…";
      try {
        const res = await fetch(`/api/uploads/history/${encodeURIComponent(batchId)}/banners/merge-duplicates`, { method: "POST" });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || "Merge failed");
        showHistoryNotice(`Merged ${data.merged} duplicate banner${data.merged !== 1 ? "s" : ""}.`);
        await refreshCurrentHistoryBatch();
      } catch (err) {
        showHistoryError(err.message || "Merge failed");
        mergeBtn.disabled = false;
        mergeBtn.textContent = "Merge duplicates";
      }
      return;
    }
    const row = e.target.closest(".history-banner-row");
    if (!row) return;
    const saveBtn = e.target.closest("[data-banner-save]");
    if (saveBtn) {
      saveHistoryBanner(row)
        .then(async () => {
          await loadUploadHistory();
          await refreshCurrentHistoryBatch();
        })
        .catch((err) => showHistoryError(err.message || "Failed to save banner"));
      return;
    }
    const reprocessBtn = e.target.closest("[data-banner-reprocess]");
    if (reprocessBtn) {
      uploadOrReprocessBannerLogo(row, "reprocess")
        .catch((err) => showHistoryError(err.message || "Failed to reprocess logo"));
      return;
    }
  });
  historyBannersList.addEventListener("change", (e) => {
    const fileInput = e.target.closest("[data-banner-file]");
    if (!fileInput) return;
    const row = fileInput.closest(".history-banner-row");
    if (!row || !fileInput.files || !fileInput.files[0]) return;
    uploadOrReprocessBannerLogo(row, "upload")
      .catch((err) => showHistoryError(err.message || "Failed to upload logo"));
  });
}

if (historyDetail) {
  historyDetail.addEventListener("click", (e) => {
    if (e.target.closest("[data-history-clear-store-filter]")) {
      if (historyStoreSearch) historyStoreSearch.value = "";
      renderHistoryStores();
      return;
    }
    const delBtn = e.target.closest("[data-store-delete]");
    if (delBtn && delBtn.closest("#history-stores-tbody")) {
      const tr = delBtn.closest("tr");
      if (!tr || !tr.dataset.storeId) return;
      if (!confirm("Remove this store from the map and database? Use this for bad or duplicate rows.")) return;
      deleteHistoryStoreRow(tr)
        .then(async (data) => {
          clearHistoryError();
          await loadUploadHistory();
          if (data && data.batchRemoved) {
            if (historyDetail) historyDetail.hidden = true;
            currentHistoryBatch = null;
            if (historyStoreSearch) historyStoreSearch.value = "";
            updateHistoryToolbarState();
            showHistoryNotice("Store removed. This was the last row in that upload, so the upload record was removed too.");
          } else {
            await refreshCurrentHistoryBatch();
            showHistoryNotice("Store removed.");
          }
        })
        .catch((err) => showHistoryError(err.message || "Failed to delete store"));
      return;
    }
    const btn = e.target.closest("[data-store-save]");
    if (!btn || !btn.closest("#history-stores-tbody")) return;
    const tr = btn.closest("tr");
    if (!tr || !tr.dataset.storeId) return;
    saveHistoryStoreRow(tr)
      .then(async () => {
        await loadUploadHistory();
        await refreshCurrentHistoryBatch();
      })
      .catch((err) => showHistoryError(err.message || "Failed to save store"));
  });
}

if (historyStoreSearch) {
  historyStoreSearch.addEventListener("input", renderHistoryStores);
}

const historyDetailClose = document.getElementById("history-detail-close");
if (historyDetailClose) {
  historyDetailClose.addEventListener("click", () => {
    if (historyDetail) historyDetail.hidden = true;
    currentHistoryBatch = null;
    clearHistoryError();
    clearHistoryNotice();
    updateHistoryToolbarState();
  });
}

const historySortGapsBtn = document.getElementById("history-sort-gaps-btn");
if (historySortGapsBtn) {
  historySortGapsBtn.addEventListener("click", () => {
    historySortByGaps = !historySortByGaps;
    historySortGapsBtn.classList.toggle("active", historySortByGaps);
    historySortGapsBtn.setAttribute("aria-pressed", historySortByGaps ? "true" : "false");
    renderUploadHistoryList();
  });
}

const historyGeocodeGapsBtn = document.getElementById("history-geocode-gaps-btn");
if (historyGeocodeGapsBtn) {
  historyGeocodeGapsBtn.addEventListener("click", () => {
    runHistoryGeocodeGaps().catch((err) => showHistoryError(err.message || "Geocode gaps failed"));
  });
}

const historyRetailerSaveBtn = document.getElementById("history-retailer-save");
if (historyRetailerSaveBtn) {
  historyRetailerSaveBtn.addEventListener("click", () => {
    saveHistoryRetailer().catch((err) => showHistoryError(err.message || "Failed to save retailer"));
  });
}

// ── History: Bulk rename filtered stores ──
const historyBulkRenameBtn = document.getElementById("history-bulk-rename-btn");
const historyBulkRenameInput = document.getElementById("history-bulk-rename-input");
if (historyBulkRenameBtn && historyBulkRenameInput) {
  historyBulkRenameBtn.addEventListener("click", async () => {
    const newName = historyBulkRenameInput.value.trim();
    if (!newName) { showHistoryError("Type a name in the rename box first."); return; }
    if (!currentHistoryBatch) return;

    const q = (historyStoreSearch?.value || "").toLowerCase().trim();
    const allStoresInBatch = Array.isArray(currentHistoryBatch.stores) ? currentHistoryBatch.stores : [];
    const filtered = allStoresInBatch.filter((s) => {
      if (!q) return true;
      const text = `${s.name || ""} ${s.siteLabel || ""} ${s.address || ""} ${s.city || ""} ${s.state || ""} ${s.zip || ""}`.toLowerCase();
      return text.includes(q);
    });

    if (filtered.length === 0) { showHistoryError("No stores match the current filter."); return; }
    if (!confirm(`Rename ${filtered.length} store${filtered.length !== 1 ? "s" : ""} to "${newName}"?`)) return;

    historyBulkRenameBtn.disabled = true;
    historyBulkRenameBtn.textContent = "Renaming…";
    const batchId = currentHistoryBatch.batchId;
    let done = 0, failed = 0;

    // Rename the stores
    for (const s of filtered) {
      try {
        const res = await fetch(
          `/api/uploads/history/${encodeURIComponent(batchId)}/stores/${encodeURIComponent(s.id)}`,
          { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: newName }) }
        );
        const d = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(d.error || "Save failed");
        s.name = newName;
        done++;
      } catch { failed++; }
    }

    // Also update the brand display_name for any brand where ALL its stores in
    // this batch were just renamed to the same new name — keeps banners section in sync.
    const renamedIds = new Set(filtered.map((s) => s.id));
    const brandTotals = new Map(); // brandId → total count in batch
    const brandRenamed = new Map(); // brandId → renamed count
    for (const s of allStoresInBatch) {
      brandTotals.set(s.brandId, (brandTotals.get(s.brandId) || 0) + 1);
      if (renamedIds.has(s.id)) brandRenamed.set(s.brandId, (brandRenamed.get(s.brandId) || 0) + 1);
    }
    for (const [brandId, renamedCount] of brandRenamed) {
      if (renamedCount === brandTotals.get(brandId)) {
        // All stores for this brand were renamed — update the brand display_name too
        await fetch(`/api/uploads/history/${encodeURIComponent(batchId)}/banners`, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ brandId, displayName: newName, name: newName }),
        }).catch(() => {});
      }
    }

    historyBulkRenameBtn.disabled = false;
    historyBulkRenameBtn.textContent = "Apply to filtered";
    historyBulkRenameInput.value = "";
    await refreshCurrentHistoryBatch();
    if (failed > 0) showHistoryError(`Renamed ${done}, failed ${failed}.`);
    else showHistoryNotice(`Renamed ${done} store${done !== 1 ? "s" : ""} to "${newName}".`);
  });
}

// ── History: Auto-fill all banner/store names with one name ──
document.addEventListener("click", (e) => {
  const btn = e.target.closest("#history-fill-all-name-btn");
  if (!btn) return;
  const input = document.getElementById("history-fill-all-name-input");
  const newName = input ? input.value.trim() : "";
  if (!newName) { showHistoryError("Type a store name first."); return; }
  if (!currentHistoryBatch) return;
  const rows = document.querySelectorAll("#history-banners-list .history-banner-row");
  if (rows.length === 0) { showHistoryError("No banners loaded."); return; }
  btn.disabled = true;
  btn.textContent = "Applying…";
  const saves = [];
  rows.forEach((row) => {
    const inp = row.querySelector("[data-banner-display]");
    if (inp) inp.value = newName;
    saves.push(saveHistoryBanner(row));
  });
  Promise.all(saves)
    .then(() => refreshCurrentHistoryBatch())
    .then(() => {
      if (input) input.value = "";
      showHistoryNotice(`Store name set to "${newName}" for all banners.`);
    })
    .catch((err) => showHistoryError(err.message || "Failed"))
    .finally(() => { btn.disabled = false; btn.textContent = "Apply to all"; });
});

// ── History: Global normalize store names (all batches) ──
const historyNormalizeNamesBtn = document.getElementById("history-normalize-names-btn");
if (historyNormalizeNamesBtn) {
  historyNormalizeNamesBtn.addEventListener("click", async () => {
    if (!confirm("Set EVERY store's name to match its banner name across all uploads?\n\nThis updates Supabase directly and cannot be undone.")) return;
    historyNormalizeNamesBtn.disabled = true;
    historyNormalizeNamesBtn.textContent = "Syncing…";
    try {
      const res = await fetch("/api/admin/normalize-store-names", { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed");
      showHistoryNotice(`Synced ${data.updated} store name${data.updated !== 1 ? "s" : ""} — all stores now use their banner name.`);
      if (currentHistoryBatch) await refreshCurrentHistoryBatch();
    } catch (err) {
      showHistoryError(err.message || "Failed to normalize store names");
    } finally {
      historyNormalizeNamesBtn.disabled = false;
      historyNormalizeNamesBtn.textContent = "Sync all store names to banner";
    }
  });
}

// ── History: Auto-fill all banners with one logo ──
const historyFillAllInput = document.getElementById("history-fill-all-input");
const historyFillAllText = document.getElementById("history-fill-all-text");
if (historyFillAllInput) {
  historyFillAllInput.onchange = async () => {
    let file = historyFillAllInput.files?.[0];
    if (!file) return;
    if (historyFillAllText) historyFillAllText.textContent = "Uploading…";
    try {
      file = await convertPdfToImageFile(file);
      const fd = new FormData();
      fd.append("logo", file);
      const res = await fetch("/api/banner-logo", { method: "POST", body: fd });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Upload failed");
      const logoUrl = data.logoUrl;
      // Apply to all banner rows in history panel and save each
      const rows = document.querySelectorAll("#history-banners-list .history-banner-row");
      const saves = [];
      rows.forEach((row) => {
        const pinImg = row.querySelector("[data-pin-preview-img]");
        const cardImg = row.querySelector("[data-logo-preview]");
        if (pinImg) { pinImg.src = logoUrl; pinImg.style.display = ""; }
        if (cardImg) cardImg.src = logoUrl;
        saves.push(saveHistoryBanner(row));
      });
      await Promise.all(saves);
      if (historyFillAllText) historyFillAllText.textContent = "Auto-fill all ✓";
      showHistoryNotice("Logo applied to all banners and saved.");
    } catch (err) {
      showHistoryError(err.message || "Failed to upload logo");
      if (historyFillAllText) historyFillAllText.textContent = "Auto-fill all with one logo";
    } finally {
      historyFillAllInput.value = "";
    }
  };
}

// ── History: Fix store names — replace blank/Unknown names with banner name ──
const historyFixNamesBtn = document.getElementById("history-fix-names-btn");
if (historyFixNamesBtn) {
  historyFixNamesBtn.addEventListener("click", async () => {
    if (!currentHistoryBatch) return;
    const stores = Array.isArray(currentHistoryBatch.stores) ? currentHistoryBatch.stores : [];
    const BAD_NAME = /^(unknown|n\/a|na|tbd|none|store|location|\d+)?$/i;
    const toFix = stores.filter((s) => BAD_NAME.test((s.name || "").trim()));
    if (toFix.length === 0) {
      showHistoryNotice("All store names look good — nothing to fix.");
      return;
    }
    historyFixNamesBtn.disabled = true;
    historyFixNamesBtn.textContent = "Fixing…";
    let fixed = 0;
    let failed = 0;
    for (const s of toFix) {
      const bannerName = s.bannerName || s.brand || "";
      if (!bannerName) continue;
      try {
        const batchId = currentHistoryBatch.batchId;
        const res = await fetch(
          `/api/uploads/history/${encodeURIComponent(batchId)}/stores/${encodeURIComponent(s.id)}`,
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: bannerName }),
          }
        );
        const d = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(d.error || "Save failed");
        s.name = bannerName;
        fixed++;
      } catch {
        failed++;
      }
    }
    historyFixNamesBtn.disabled = false;
    historyFixNamesBtn.textContent = "Fix store names";
    renderHistoryStores();
    if (failed > 0) {
      showHistoryError(`Fixed ${fixed} name${fixed !== 1 ? "s" : ""}, ${failed} failed.`);
    } else {
      showHistoryNotice(`Fixed ${fixed} store name${fixed !== 1 ? "s" : ""} — now using banner name.`);
    }
  });
}

fetch("/api/data-backend")
  .then(async (r) => {
    if (!r.ok) return null;
    try {
      return await r.json();
    } catch {
      return null;
    }
  })
  .then((data) => {
    if (!data || data.useSupabase) return;
    const w = document.getElementById("backend-warning");
    const detail = document.getElementById("backend-warning-detail");
    if (w) w.hidden = false;
    if (!detail) return;
    let msg =
      "Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY (Project Settings → API → service_role) in your hosting environment and redeploy.";
    if (data.vercel) {
      msg =
        "Your local .env file is not deployed to Vercel. Add the same variables under Vercel → Project → Settings → Environment Variables (Production), then Redeploy. ";
      if (data.hasAnonKeyOnly) {
        msg +=
          "The server sees SUPABASE_ANON_KEY but not the service role: add SUPABASE_SERVICE_ROLE_KEY (the secret key), not only the anon key.";
      } else if (!data.hasSupabaseUrl) {
        msg += "SUPABASE_URL is missing on Vercel.";
      } else if (!data.hasServiceRoleKey) {
        msg += "SUPABASE_SERVICE_ROLE_KEY is missing or empty on Vercel.";
      }
    } else if (data.hasAnonKeyOnly) {
      msg =
        "SUPABASE_ANON_KEY is set but the app needs SUPABASE_SERVICE_ROLE_KEY in .env for server-side writes.";
    } else if (!data.hasSupabaseUrl) {
      msg = "SUPABASE_URL is missing in the environment.";
    } else if (!data.hasServiceRoleKey) {
      msg = "SUPABASE_SERVICE_ROLE_KEY is missing or empty.";
    }
    detail.textContent = " " + msg;
  })
  .catch(() => {});

// ─────────────────────────────────────────────────────
// Utilities
// ─────────────────────────────────────────────────────

function esc(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
